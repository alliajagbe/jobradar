"""DOL data handling."""

from __future__ import annotations

import pytest

from jobradar import config
from jobradar.lca import latest_per_year, soc_base


@pytest.mark.parametrize("raw,base", [
    # DOL reports the DETAILED occupation code. Comparing these against bare
    # six-digit codes matches nothing, and the failure is silent: every analyst
    # count lands at zero and the "sponsors often" tier never fires.
    ("15-2051.00", "15-2051"),   # Data Scientists
    ("15-2051.01", "15-2051"),   # Business Intelligence Analysts
    ("15-1211.00", "15-1211"),   # Computer Systems Analysts
    ("13-1111.00", "13-1111"),   # Management Analysts
    ("15-2051", "15-2051"),      # already bare
    (" 15-2041.00 ", "15-2041"),
    (None, ""),
])
def test_soc_base(raw, base):
    assert soc_base(raw) == base


@pytest.mark.parametrize("raw", ["15-2051.00", "15-2051.01", "15-1211.00", "13-1111.00"])
def test_detailed_codes_reach_the_analyst_set(raw):
    assert soc_base(raw) in config.ANALYST_SOC_CODES


def test_one_file_per_fiscal_year():
    """DOL quarterly files are cumulative year to date. Ingesting Q1, Q2 and Q3
    separately triples every count and makes every employer look three times the
    sponsor it is."""
    files = [
        ("LCA_Disclosure_Data_FY2026_Q1.xlsx", "u1"),
        ("LCA_Disclosure_Data_FY2026_Q2.xlsx", "u2"),
        ("LCA_Disclosure_Data_FY2026_Q3.xlsx", "u3"),
        ("LCA_Disclosure_Data_FY2025_Q4.xlsx", "u4"),
        ("LCA_Disclosure_Data_FY2024_Q4.xlsx", "u5"),
    ]
    chosen = latest_per_year(files, years=2)
    assert [n for n, _ in chosen] == [
        "LCA_Disclosure_Data_FY2026_Q3.xlsx",   # highest quarter of FY2026
        "LCA_Disclosure_Data_FY2025_Q4.xlsx",
    ]


def test_employer_table_renormalizes_at_load(tmp_path, monkeypatch):
    """The table is keyed by re-normalizing display_name at load, not by the
    norm_name written at ingest. Matching only works when both sides run the
    same normalizer, and the file may have been built weeks and several edits
    ago. Re-keying also merges corporate variants, which is intended."""
    import csv as _csv
    import gzip as _gzip

    from jobradar import config as cfg, sponsorship

    path = tmp_path / "sponsors.csv.gz"
    with _gzip.open(path, "wt", newline="", encoding="utf-8") as fh:
        w = _csv.writer(fh)
        w.writerow(["norm_name", "display_name", "certified", "analyst_certified",
                    "denied", "last_decision", "states"])
        # Two spellings of one employer, written under a stale normalization.
        w.writerow(["ANTHROPIC PBC", "Anthropic PBC", 300, 60, 1, "2026-06-01", "CA"])
        w.writerow(["ANTHROPIC INC", "Anthropic, Inc.", 4, 4, 0, "2026-07-01", "CA"])
    monkeypatch.setattr(cfg, "SPONSORS_CSV_GZ", path)
    sponsorship.employer_table.cache_clear()
    table = sponsorship.employer_table()
    sponsorship.employer_table.cache_clear()

    assert "ANTHROPIC" in table
    assert table["ANTHROPIC"].certified == 304     # merged, not overwritten
    assert table["ANTHROPIC"].analyst_certified == 64
    assert table["ANTHROPIC"].last_decision == "2026-07-01"


# ---- _fold: what one DOL row adds to an employer ---- #

from collections import defaultdict as _dd

from jobradar.lca import Agg, _fold, case_outcome, parse_socs, visa_class, write_table

_COLS = ["EMPLOYER_NAME", "CASE_STATUS", "VISA_CLASS", "SOC_CODE", "PW_WAGE_LEVEL",
         "DECISION_DATE", "WORKSITE_STATE"]
_INDEX = {c: i for i, c in enumerate(_COLS)}


def _fold_rows(*rows):
    totals = _dd(Agg)
    for r in rows:
        _fold(totals, r, _INDEX)
    return totals


def _row(status="Certified", visa="H-1B", soc="15-2051.00", level="I",
         name="Acme Analytics Inc", date="2026-03-01"):
    return (name, status, visa, soc, level, date, "NC")


@pytest.mark.parametrize("raw,outcome", [
    ("Certified", "certified"),
    ("Certified - Withdrawn", "withdrawn"),
    ("Withdrawn", "withdrawn"),
    ("Denied", "denied"),
    (None, "other"),
])
def test_case_outcome(raw, outcome):
    assert case_outcome(raw) == outcome


@pytest.mark.parametrize("raw,cls", [
    ("H-1B", "H-1B"), ("H-1B1 Chile", "H-1B1"), ("H-1B1 Singapore", "H-1B1"),
    ("E-3 Australian", "E-3"), (None, "H-1B"),
])
def test_visa_class(raw, cls):
    assert visa_class(raw) == cls


def test_certified_withdrawn_is_not_a_sponsorship():
    agg = next(iter(_fold_rows(_row(), _row(status="Certified - Withdrawn")).values()))
    assert (agg.certified, agg.withdrawn) == (1, 1)


def test_e3_and_h1b1_are_counted_apart_from_h1b():
    agg = next(iter(_fold_rows(
        _row(), _row(visa="E-3 Australian"), _row(visa="H-1B1 Singapore"),
    ).values()))
    assert (agg.certified, agg.e3_certified, agg.h1b1_certified) == (1, 1, 1)
    assert agg.analyst_certified == 1       # E-3 does not reach the H-1B counts


def test_entry_level_wage_and_soc_counts():
    agg = next(iter(_fold_rows(
        _row(level="I"), _row(level="II", soc="15-1252.00"), _row(level="IV"),
    ).values()))
    assert agg.entry_certified == 2
    assert dict(agg.socs) == {"15-2051": 2, "15-1252": 1}


def test_new_columns_survive_the_table(tmp_path, monkeypatch):
    from jobradar import config as cfg, sponsorship

    monkeypatch.setattr(cfg, "SPONSORS_CSV_GZ", tmp_path / "s.csv.gz")
    write_table(_fold_rows(
        _row(), _row(level="III", soc="15-1252.00"), _row(status="Certified - Withdrawn"),
        _row(visa="E-3 Australian"),
    ))
    sponsorship.employer_table.cache_clear()
    stats = next(iter(sponsorship.employer_table().values()))
    sponsorship.employer_table.cache_clear()
    assert (stats.certified, stats.withdrawn, stats.entry_certified, stats.e3_certified) == (2, 1, 1, 1)
    assert stats.soc_certified({"15-1252"}) == 1


def test_parse_socs_ignores_junk():
    assert parse_socs("15-2051:3;bad;15-1252:x;15-1252:2") == {"15-2051": 3, "15-1252": 2}


# ---- PERM (green card) history and industry codes ----
from jobradar.lca import _fold_perm, naics_code

_PERM_COLS = ["EMP_BUSINESS_NAME", "CASE_STATUS", "EMP_NAICS", "DECISION_DATE"]
_PERM_INDEX = {c: i for i, c in enumerate(_PERM_COLS)}


@pytest.mark.parametrize("raw,code", [
    (611310, "611310"), ("611310.0", "611310"), (" 541511 ", "541511"), (None, ""), ("n/a", ""),
])
def test_naics_code(raw, code):
    assert naics_code(raw) == code


def test_perm_cases_fold_into_the_same_employer(tmp_path, monkeypatch):
    from jobradar import config as cfg, sponsorship

    totals = _fold_rows(_row(name="Duke University"))
    for status in ("Certified", "Certified-Expired", "Denied", "Withdrawn"):
        _fold_perm(totals, ("DUKE UNIVERSITY", status, "611310", "2026-02-01"), _PERM_INDEX)
    assert len(totals) == 1
    agg = next(iter(totals.values()))
    assert (agg.certified, agg.perm_certified, agg.perm_denied) == (1, 2, 1)

    monkeypatch.setattr(cfg, "SPONSORS_CSV_GZ", tmp_path / "s.csv.gz")
    write_table(totals)
    sponsorship.employer_table.cache_clear()
    stats = next(iter(sponsorship.employer_table().values()))
    sponsorship.employer_table.cache_clear()
    assert (stats.perm_certified, stats.naics) == (2, "611310")
    assert sponsorship.cap_exempt_kind(stats) == "university"


def test_a_perm_only_employer_is_kept():
    totals = _dd(Agg)
    _fold_perm(totals, ("Small Lab LLC", "Certified", "541715", "2026-02-01"), _PERM_INDEX)
    agg = next(iter(totals.values()))
    assert (agg.certified, agg.perm_certified, agg.naics.most_common(1)[0][0]) == (0, 1, "541715")
