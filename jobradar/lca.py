"""Department of Labor LCA disclosure data, compacted to an employer table.

The source file is a 252 MB xlsx that expands to roughly 2 GB of XML. Three
rules make that tractable:

1. Stream it. `load_workbook(read_only=True)` plus `iter_rows(values_only=True)`
   never materializes the sheet. pandas would need several gigabytes and offers
   nothing we want here.

2. Index columns by HEADER NAME, never by position. DOL reorders and renames
   columns between fiscal years, and a positional reader silently files worksite
   states under employer name, producing a sponsorship table that looks fine and
   is entirely wrong.

3. Take ONE FILE PER FISCAL YEAR. The quarterly files are cumulative
   year-to-date, so ingesting Q1, Q2 and Q3 separately triples every count and
   makes every employer look three times the sponsor it is. The verification
   step at the end prints the decision-date range so this is checkable rather
   than assumed.

Known risk: openpyxl loads the whole of `sharedStrings.xml` into memory even in
read-only mode. On a file with this many distinct employer and worksite strings
that can be several hundred megabytes resident. A GitHub Actions runner has 7 GB
and absorbs it. If that ever stops being true, the fallback is a hand-rolled
reader over `zipfile` + `xml.etree.ElementTree.iterparse` with shared strings
resolved from a disk-backed offset index, which is constant memory and about
eighty lines.
"""

from __future__ import annotations

import csv
import gzip
import re
from collections import Counter, defaultdict
from dataclasses import dataclass, field

import httpx

from . import config
from .normalize import employer_norm

PERFORMANCE_PAGE = "https://www.dol.gov/agencies/eta/foreign-labor/performance"

def soc_base(value: object) -> str:
    """Reduce a DOL SOC code to its six-digit base.

    DOL reports the DETAILED occupation code, so Data Scientists arrive as
    "15-2051.00" and Business Intelligence Analysts as "15-2051.01". Comparing
    those against a set of bare "15-2051" codes matches nothing, which is silent:
    every employer ends up with an analyst count of zero, the "sponsors often"
    tier never fires because it requires three analyst filings, and the whole
    sponsorship signal quietly degrades to "has sponsored" for everyone.
    """
    text = str(value or "").strip()
    return text.split(".")[0].strip().upper()


WANTED = {
    "EMPLOYER_NAME", "CASE_STATUS", "VISA_CLASS", "SOC_CODE",
    "WORKSITE_STATE", "WAGE_RATE_OF_PAY_FROM", "DECISION_DATE", "PW_WAGE_LEVEL",
    "NAICS_CODE",
}

# PERM (green card labor certification) disclosure columns, from DOL's record
# layout for FY2026. The employer's FEIN is withheld from the public file, so
# PERM joins on the employer name, through the same normalizer as the LCAs.
PERM_WANTED = {"EMP_BUSINESS_NAME", "CASE_STATUS", "EMP_NAICS", "DECISION_DATE"}

# The LCA file covers three visa classes. Only H-1B is the one most students
# will need; E-3 (Australians) and H-1B1 (Chileans, Singaporeans) are counted
# separately because to the right person they matter more, and folding them
# into H-1B made an E-3-heavy employer look like an H-1B sponsor.
_E3 = "E-3"
_H1B1 = "H-1B1"


def visa_class(value: object) -> str:
    """H-1B, H-1B1 or E-3. A missing column means an old file, which was H-1B."""
    text = str(value or "").upper().replace(" ", "")
    if text.startswith("E-3") or text.startswith("E3"):
        return _E3
    if text.startswith("H-1B1") or text.startswith("H1B1"):
        return _H1B1
    return "H-1B"


def case_outcome(value: object) -> str:
    """certified | withdrawn | denied | other.

    "Certified - Withdrawn" starts with CERTIFIED, and was counted as
    certified. It means the employer pulled the filing after it was approved:
    no worker came of it, so it is withdrawn, not a sponsorship.
    """
    text = str(value or "").upper()
    if "WITHDRAWN" in text:
        return "withdrawn"
    if text.startswith("CERTIFIED"):
        return "certified"
    if text.startswith("DENIED"):
        return "denied"
    return "other"


def is_entry_wage(value: object) -> bool:
    """Prevailing wage Level I or II: what an employer files for a new graduate."""
    text = str(value or "").strip().upper()
    return text in {"I", "II", "LEVEL I", "LEVEL II", "1", "2"}


def find_lca_files(kind: str = "LCA") -> list[tuple[str, str]]:
    """Scrape the performance page for LCA (or PERM) disclosure links.

    Scraped rather than hardcoded because DOL moves these between /media/ and
    /sites/dolgov/files/ETA/oflc/pdfs/ without warning, and a hardcoded URL
    turns into a silent 404 that looks like "no sponsorship data this quarter".
    """
    response = httpx.get(PERFORMANCE_PAGE, timeout=60, follow_redirects=True)
    response.raise_for_status()
    found: dict[str, str] = {}
    for href in re.findall(r'href="([^"]*' + kind + r'_Disclosure_Data[^"]*\.xlsx)"', response.text):
        url = href if href.startswith("http") else "https://www.dol.gov" + href
        url = url.replace("dol.gov//", "dol.gov/")
        name = url.rsplit("/", 1)[-1]
        found[name] = url
    return sorted(found.items())


def latest_per_year(files: list[tuple[str, str]], years: int = 2) -> list[tuple[str, str]]:
    """One file per fiscal year, the highest quarter available. See rule 3."""
    best: dict[int, tuple[int, str, str]] = {}
    for name, url in files:
        m = re.search(r"FY(\d{4})(?:_Q(\d))?", name)
        if not m:
            continue
        year, quarter = int(m.group(1)), int(m.group(2) or 4)
        if year not in best or quarter > best[year][0]:
            best[year] = (quarter, name, url)
    chosen = sorted(best.items(), reverse=True)[:years]
    return [(name, url) for _, (_, name, url) in chosen]


def download(url: str, name: str, *, progress=None) -> "object":
    """Resumable ranged download. A truncated xlsx fails deep inside openpyxl
    with an unhelpful zip error, so the file is only renamed into place once its
    length matches what the server promised."""
    config.LCA_DIR.mkdir(parents=True, exist_ok=True)
    final = config.LCA_DIR / name
    if final.exists():
        if progress:
            progress(f"  {name}: already downloaded")
        return final
    part = final.with_suffix(".part")
    have = part.stat().st_size if part.exists() else 0
    headers = {"Range": f"bytes={have}-"} if have else {}

    with httpx.stream("GET", url, headers=headers, timeout=120, follow_redirects=True) as r:
        if r.status_code not in (200, 206):
            raise RuntimeError(f"{url} -> {r.status_code}")
        total = int(r.headers.get("Content-Length", 0)) + (have if r.status_code == 206 else 0)
        mode = "ab" if r.status_code == 206 and have else "wb"
        written = have if mode == "ab" else 0
        mark = 0
        with part.open(mode) as fh:
            for chunk in r.iter_bytes(1 << 20):
                fh.write(chunk)
                written += len(chunk)
                if progress and written - mark >= 20 << 20:
                    mark = written
                    pct = f" ({100*written//total}%)" if total else ""
                    progress(f"  {name}: {written >> 20} MB{pct}")
    part.replace(final)
    if progress:
        progress(f"  {name}: done, {final.stat().st_size >> 20} MB")
    return final


@dataclass
class Agg:
    display_name: str = ""
    certified: int = 0
    denied: int = 0
    analyst_certified: int = 0
    last_decision: str = ""
    states: set = field(default_factory=set)
    withdrawn: int = 0
    entry_certified: int = 0        # H-1B certified at wage Level I or II
    e3_certified: int = 0
    h1b1_certified: int = 0
    socs: Counter = field(default_factory=Counter)     # H-1B certified by SOC
    naics: Counter = field(default_factory=Counter)    # filings by NAICS code
    perm_certified: int = 0     # green card labor certifications
    perm_denied: int = 0


def ingest(paths: list, *, progress=None, row_limit: int | None = None,
           totals: dict[str, Agg] | None = None, perm: bool = False) -> dict[str, Agg]:
    """Fold LCA files, or PERM files with perm=True, into `totals`."""
    from openpyxl import load_workbook

    totals = defaultdict(Agg) if totals is None else totals
    wanted, name_col = (PERM_WANTED, "EMP_BUSINESS_NAME") if perm else (WANTED, "EMPLOYER_NAME")
    fold = _fold_perm if perm else _fold
    for path in paths:
        if progress:
            progress(f"  reading {path.name}")
        book = load_workbook(path, read_only=True, data_only=True)
        sheet = book[book.sheetnames[0]]
        rows = sheet.iter_rows(values_only=True)
        header = next(rows)
        index = {str(name).strip().upper(): i for i, name in enumerate(header) if name}
        missing = wanted - set(index)
        if name_col in missing or "CASE_STATUS" in missing:
            raise RuntimeError(f"{path.name}: missing required columns {sorted(missing)}")
        if progress and missing:
            progress(f"    note: columns absent in this file: {sorted(missing)}")

        for count, row in enumerate(rows, 1):
            try:
                fold(totals, row, index)
            except (IndexError, TypeError, ValueError):
                continue        # one malformed row must not end a 700k-row file
            if progress and count % 100_000 == 0:
                progress(f"    {count:,} rows, {len(totals):,} employers")
            if row_limit and count >= row_limit:
                break
        book.close()
    return totals


def _fold(totals: dict[str, Agg], row, index: dict[str, int]) -> None:
    def cell(name):
        i = index.get(name)
        return row[i] if i is not None and i < len(row) else None

    raw_name = cell("EMPLOYER_NAME")
    if not raw_name:
        return
    key = employer_norm(str(raw_name))
    if not key:
        return

    agg = totals[key]
    if not agg.display_name:
        agg.display_name = str(raw_name).strip()

    outcome = case_outcome(cell("CASE_STATUS"))
    visa = visa_class(cell("VISA_CLASS"))
    if outcome == "certified":
        if visa == _E3:
            agg.e3_certified += 1
        elif visa == _H1B1:
            agg.h1b1_certified += 1
        else:
            agg.certified += 1
            soc = soc_base(cell("SOC_CODE"))
            if soc:
                agg.socs[soc] += 1
            if soc in config.ANALYST_SOC_CODES:
                agg.analyst_certified += 1
            if is_entry_wage(cell("PW_WAGE_LEVEL")):
                agg.entry_certified += 1
    elif outcome == "withdrawn":
        agg.withdrawn += 1
    elif outcome == "denied":
        agg.denied += 1

    decided = cell("DECISION_DATE")
    if decided:
        text = str(decided)[:10]
        if text > agg.last_decision:
            agg.last_decision = text

    state = cell("WORKSITE_STATE")
    if state:
        agg.states.add(str(state).strip().upper())

    code = naics_code(cell("NAICS_CODE"))
    if code:
        agg.naics[code] += 1


def naics_code(value: object) -> str:
    """The digits of a NAICS code; Excel may hand it over as 611310.0."""
    text = str(value or "").strip()
    if text.endswith(".0"):
        text = text[:-2]
    return text if text.isdigit() else ""


def _fold_perm(totals: dict[str, Agg], row, index: dict[str, int]) -> None:
    """One PERM case. "Certified-Expired" was certified: the employer did
    sponsor, the worker just did not file the next step within 180 days."""
    def cell(name):
        i = index.get(name)
        return row[i] if i is not None and i < len(row) else None

    raw_name = cell("EMP_BUSINESS_NAME")
    if not raw_name:
        return
    key = employer_norm(str(raw_name))
    if not key:
        return
    agg = totals[key]
    if not agg.display_name:
        agg.display_name = str(raw_name).strip()
    outcome = case_outcome(cell("CASE_STATUS"))
    if outcome == "certified":
        agg.perm_certified += 1
    elif outcome == "denied":
        agg.perm_denied += 1
    code = naics_code(cell("EMP_NAICS"))
    if code:
        agg.naics[code] += 1


def format_socs(counts) -> str:
    """"15-1252:40;15-2051:12", most filed first. Read back by parse_socs."""
    return ";".join(f"{soc}:{n}" for soc, n in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0])))


def parse_socs(text: str) -> dict[str, int]:
    out: dict[str, int] = {}
    for part in (text or "").split(";"):
        soc, _, n = part.partition(":")
        if soc and n.isdigit():
            out[soc] = out.get(soc, 0) + int(n)
    return out


def write_table(totals: dict[str, Agg], *, top: int = 100_000) -> int:
    """Write the compacted table the pipeline reads.

    Capped at the top employers by certified count: the long tail is single
    filings from firms nobody is applying to, and shipping 600k rows into the
    repository for them is not worth the diff noise.
    """
    ranked = sorted(totals.items(), key=lambda kv: -(kv[1].certified + kv[1].perm_certified))[:top]
    config.SPONSORS_CSV_GZ.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(config.SPONSORS_CSV_GZ, "wt", encoding="utf-8", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow(["norm_name", "display_name", "certified", "analyst_certified",
                         "denied", "last_decision", "states", "withdrawn",
                         "entry_certified", "e3_certified", "h1b1_certified", "socs",
                         "naics", "perm_certified", "perm_denied"])
        for key, agg in ranked:
            writer.writerow([key, agg.display_name, agg.certified, agg.analyst_certified,
                             agg.denied, agg.last_decision, ",".join(sorted(agg.states)),
                             agg.withdrawn, agg.entry_certified, agg.e3_certified,
                             agg.h1b1_certified, format_socs(agg.socs),
                             agg.naics.most_common(1)[0][0] if agg.naics else "",
                             agg.perm_certified, agg.perm_denied])
    return len(ranked)


def verify(totals: dict[str, Agg], *, progress=print) -> None:
    """Print what a human needs to see to believe the ingest.

    If a six-person LLC tops this list, the aggregation is wrong. The expected
    names are the large IT services firms and the big tech employers.
    """
    ranked = sorted(totals.items(), key=lambda kv: -kv[1].certified)[:20]
    dates = [a.last_decision for a in totals.values() if a.last_decision]
    progress(f"  employers: {len(totals):,}")
    if dates:
        progress(f"  decision dates: {min(dates)} to {max(dates)}")
    progress("  top employers by certified filings:")
    for key, agg in ranked:
        progress(f"    {agg.certified:7,}  {agg.analyst_certified:6,} analyst  {agg.display_name[:48]}")
