"""Turning DOL filing history plus posting text into one signal.

Five values, not four. Collapsing "this employer filed zero LCAs" into "we could
not find this employer" loses the distinction that matters most for a forty
person startup on Ashby, where the two mean opposite things. The page renders
them as "Never filed" and "No filing record" and always shows how the employer
was matched, so a fuzzy match can be discounted by the person reading it.

The honest caveat, which belongs in the UI and not only here: LCA filings are an
employer-level historical signal. They are not a promise about any given role.
"""

from __future__ import annotations

import csv
import gzip
from dataclasses import dataclass
from functools import lru_cache

from . import config
from .lca import parse_socs
from .normalize import employer_norm

SIGNALS = ("strong", "some", "never_filed", "unknown", "explicit_no")


@dataclass(frozen=True)
class EmployerStats:
    norm_name: str
    display_name: str
    certified: int
    analyst_certified: int
    denied: int
    last_decision: str
    # Columns added for the wider audience. Defaulted so a table written before
    # they existed still loads; those employers read as zero until re-ingested.
    withdrawn: int = 0
    entry_certified: int = 0
    e3_certified: int = 0
    h1b1_certified: int = 0
    socs: tuple = ()        # ((soc, certified), ...) most filed first
    naics: str = ""         # the industry code it files under most
    perm_certified: int = 0
    perm_denied: int = 0

    def soc_certified(self, codes) -> int:
        """H-1B certified filings in any of these six-digit SOC codes."""
        return sum(n for soc, n in self.socs if soc in codes)


def merge_stats(key: str, display_name: str, found: list["EmployerStats"]) -> "EmployerStats":
    """Sum several entities' stats into one. Every count adds; dates take the max."""
    socs: dict[str, int] = {}
    for e in found:
        for soc, n in e.socs:
            socs[soc] = socs.get(soc, 0) + n
    return EmployerStats(
        norm_name=key,
        display_name=display_name,
        certified=sum(e.certified for e in found),
        analyst_certified=sum(e.analyst_certified for e in found),
        denied=sum(e.denied for e in found),
        last_decision=max((e.last_decision or "") for e in found),
        withdrawn=sum(e.withdrawn for e in found),
        entry_certified=sum(e.entry_certified for e in found),
        e3_certified=sum(e.e3_certified for e in found),
        h1b1_certified=sum(e.h1b1_certified for e in found),
        socs=tuple(sorted(socs.items(), key=lambda kv: (-kv[1], kv[0]))),
        naics=max(found, key=lambda e: e.certified + e.perm_certified).naics,
        perm_certified=sum(e.perm_certified for e in found),
        perm_denied=sum(e.perm_denied for e in found),
    )


def combine(employers: dict, names) -> "EmployerStats | None":
    """One employer's stats across every entity it files under.

    A company that files as "X U.S., Inc." and "X U.S. 2, LLC" has one
    sponsorship history, not two. Summing is only correct because the matcher
    has already established these are sibling entities of one employer; it
    refuses when the tied names are different companies.
    """
    found = [employers[n] for n in (names or ()) if n in employers]
    if not found:
        return None
    if len(found) == 1:
        return found[0]
    widest = max(found, key=lambda e: e.certified)
    return merge_stats(widest.norm_name, widest.display_name, found)


@lru_cache(maxsize=1)
def employer_table() -> dict[str, EmployerStats]:
    """Load data/sponsors.csv.gz. Missing is fine: every company then reads as
    `unknown` and the tool still works, it just scores sponsorship at 5.

    Names are re-normalized from `display_name` at LOAD time rather than trusting
    the `norm_name` written at ingest. Employer matching only works when both
    sides run through the same normalizer, and the file is built by a workflow
    that may have run weeks and several edits ago. Re-normalizing here means a
    change to normalize.employer_norm takes effect immediately on both sides
    instead of waiting for the next quarterly ingest, during which the two would
    silently disagree.

    Re-keying merges corporate variants that now collapse to one name, which is
    the intended outcome: "ANTHROPIC PBC" and "ANTHROPIC INC" are one employer.
    """
    if not config.SPONSORS_CSV_GZ.exists():
        return {}
    merged: dict[str, EmployerStats] = {}
    with gzip.open(config.SPONSORS_CSV_GZ, "rt", encoding="utf-8", newline="") as fh:
        for row in csv.DictReader(fh):
            key = employer_norm(row["display_name"]) or row["norm_name"]
            incoming = EmployerStats(
                norm_name=key,
                display_name=row["display_name"],
                certified=int(row["certified"] or 0),
                analyst_certified=int(row["analyst_certified"] or 0),
                denied=int(row["denied"] or 0),
                last_decision=row.get("last_decision") or "",
                withdrawn=int(row.get("withdrawn") or 0),
                entry_certified=int(row.get("entry_certified") or 0),
                e3_certified=int(row.get("e3_certified") or 0),
                h1b1_certified=int(row.get("h1b1_certified") or 0),
                socs=tuple(parse_socs(row.get("socs") or "").items()),
                naics=row.get("naics") or "",
                perm_certified=int(row.get("perm_certified") or 0),
                perm_denied=int(row.get("perm_denied") or 0),
            )
            current = merged.get(key)
            if current is None:
                merged[key] = incoming
                continue
            # Keep the spelling of whichever variant files the most.
            name = (current.display_name
                    if current.certified + current.perm_certified >= incoming.certified + incoming.perm_certified
                    else incoming.display_name)
            merged[key] = merge_stats(key, name, [current, incoming])
    return merged


# Every text verdict that makes a posting a "no" for someone needing sponsorship.
# no_sponsor_opt_ok is one too, for H-1B, but says plainly that OPT is welcome.
REFUSALS = {
    "says_no": "the posting says no sponsorship",
    "no_sponsor_opt_ok": "no visa sponsorship, but open to OPT",
    "rejects_opt": "the posting does not accept OPT or CPT",
    "requires_citizenship": "the posting requires US citizenship",
    "requires_clearance": "the posting requires a security clearance",
}


@dataclass(frozen=True)
class Signal:
    signal: str
    detail: str
    text_verdict: str
    evidence: str | None
    positive_evidence: str | None
    certified: int | None
    analyst_certified: int | None
    match_method: str
    match_score: int | None
    # The wider audience's facts. field_certified is the count the strong tier
    # is judged on: filings in the job's own field, not in analytics.
    field_certified: int | None = None
    entry_certified: int | None = None
    withdrawn: int | None = None
    denied: int | None = None
    e3_certified: int | None = None
    h1b1_certified: int | None = None
    last_decision: str | None = None
    perm_certified: int | None = None
    cap_exempt: str | None = None       # "university" when likely, else None

    def as_dict(self) -> dict:
        return {
            "signal": self.signal, "detail": self.detail,
            "text_verdict": self.text_verdict, "evidence": self.evidence,
            "positive_evidence": self.positive_evidence,
            "certified": self.certified, "analyst_certified": self.analyst_certified,
            "match_method": self.match_method, "match_score": self.match_score,
            "field_certified": self.field_certified,
            "entry_certified": self.entry_certified,
            "withdrawn": self.withdrawn, "denied": self.denied,
            "e3_certified": self.e3_certified, "h1b1_certified": self.h1b1_certified,
            "last_decision": self.last_decision,
            "perm_certified": self.perm_certified, "cap_exempt": self.cap_exempt,
        }


# Colleges, universities and professional schools. Institutions of higher
# education are exempt from the H-1B cap (as are their affiliated nonprofits and
# nonprofit or government research organizations, which no industry code picks
# out reliably). This says "likely": a for-profit school files under 611310
# too, so the page tells the reader to confirm.
CAP_EXEMPT_NAICS = ("6113",)


def cap_exempt_kind(stats: "EmployerStats | None") -> str | None:
    if stats and stats.naics.startswith(CAP_EXEMPT_NAICS):
        return "university"
    return None


def field_certified(stats: EmployerStats | None, soc_codes) -> int | None:
    """H-1B certified filings in a field's occupations.

    None means unknown. A table written before SOC counts existed has no
    socs: for the data field the analyst count stands in, as it always has;
    for any other field the count is unknown, which is not the same as zero.
    "0 in this field" on a big software sponsor would be false.
    """
    if stats is None:
        return None
    if not soc_codes:
        return stats.analyst_certified
    if not stats.socs:
        return stats.analyst_certified if set(soc_codes) & config.ANALYST_SOC_CODES else None
    return stats.soc_certified(soc_codes)


def resolve(
    *,
    text_verdict,
    stats: EmployerStats | None,
    match_method: str,
    match_score: int | None,
    is_us: bool,
    field_socs=None,
    field_label: str | None = None,
) -> Signal:
    """Combine what the posting says with what the employer has filed.

    Posting text outranks filing history in both directions: a company with
    4,000 certified LCAs that says "we cannot sponsor this role" cannot sponsor
    this role.

    An affirmative statement only counts for a US posting. The one real example
    found while building this was Affirm saying "We are able to offer visa
    sponsorship for this role" on a role based in Spain.

    `field_socs` are the SOC codes of the job's field. Without them the strong
    tier is judged on analyst filings, as it was when the tool was analytics
    only.
    """
    verdict = text_verdict.verdict
    in_field = field_certified(stats, field_socs)
    facts = dict(
        field_certified=in_field,
        entry_certified=stats.entry_certified if stats else None,
        withdrawn=stats.withdrawn if stats else None,
        denied=stats.denied if stats else None,
        e3_certified=stats.e3_certified if stats else None,
        h1b1_certified=stats.h1b1_certified if stats else None,
        last_decision=(stats.last_decision or None) if stats else None,
        perm_certified=stats.perm_certified if stats else None,
        cap_exempt=cap_exempt_kind(stats),
    )

    if verdict in REFUSALS:
        detail = REFUSALS[verdict]
        if verdict == "requires_citizenship" and text_verdict.pattern == "citizen_or_green_card":
            detail = "the posting requires US citizenship or a green card"
        return Signal("explicit_no", detail, verdict, text_verdict.evidence,
                      text_verdict.positive_evidence, _c(stats), _a(stats),
                      match_method, match_score, **facts)

    if verdict == "says_yes" and is_us:
        return Signal("says_yes", "the posting offers sponsorship", verdict,
                      text_verdict.evidence, None, _c(stats), _a(stats),
                      match_method, match_score, **facts)

    if stats is None:
        return Signal("unknown", "no filing record found", verdict, None, None,
                      None, None, match_method, match_score, **facts)

    where = f"in {field_label.lower()}" if field_label else "in analyst roles"
    # With the field count unknown, the total alone decides, as it would for
    # anyone reading the filings without occupation codes.
    if stats.certified >= config.SPONSOR_STRONG_CERTIFIED and (
            in_field is None or in_field >= config.SPONSOR_STRONG_FIELD_SOC):
        detail = (f"{stats.certified} certified filings"
                  + (f", {in_field} {where}" if in_field is not None else ""))
        return Signal("strong", detail, verdict, None, None, stats.certified,
                      stats.analyst_certified, match_method, match_score, **facts)

    if stats.certified >= 1:
        detail = f"{stats.certified} certified filing" + ("s" if stats.certified != 1 else "")
        return Signal("some", detail, verdict, None, None, stats.certified,
                      stats.analyst_certified, match_method, match_score, **facts)

    return Signal("never_filed", "no certified filings on record", verdict, None,
                  None, 0, 0, match_method, match_score, **facts)


def _c(stats: EmployerStats | None) -> int | None:
    return stats.certified if stats else None


def _a(stats: EmployerStats | None) -> int | None:
    return stats.analyst_certified if stats else None
