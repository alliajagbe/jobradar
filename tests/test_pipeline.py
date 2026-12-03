"""One posting through refresh._build, and the per-field sponsorship signal.

The gates have their own tests in test_taxonomy.py. These check what the
pipeline does with their answers: since the tool serves US citizens as well as
visa holders, a requirement is a label on the job and never a reason to drop
it, and a sponsor is judged on filings in the job's own field.
"""

from __future__ import annotations

import pytest

from jobradar import normalize, refresh, sponsorship, taxonomy
from jobradar.sources.base import Board, RawPosting
from jobradar.sponsorship import EmployerStats


class _Source:
    needs_hydration = False


def _build(title, text="We use Python and SQL."):
    board = Board(company="Acme", source="greenhouse", token="acme")
    posting = RawPosting(
        source="greenhouse", external_id="1", url="https://example.com/1", title=title,
        location_raw="Raleigh, NC", locations=("Raleigh, NC",),
        posted_at="2026-12-01T00:00:00Z", description_text=text,
    )
    title_n = normalize.title_norm(title)
    return refresh._build(
        board, _Source(), posting, title_n, taxonomy.title_tier(title_n),
        preferred=set(), profile_skills=set(), employers={}, matcher=None,
        company_match_cache={},
    )


@pytest.mark.parametrize("text,requirement", [
    ("Must be a U.S. citizen.", "requires_citizenship"),
    ("An active security clearance is required.", "requires_clearance"),
    ("We are unable to sponsor visas.", "says_no"),
    ("We cannot hire candidates on F-1 OPT.", "rejects_opt"),
])
def test_a_requirement_is_a_label_not_a_drop(text, requirement):
    record = _build("Software Engineer", text)
    assert record["status"] == "open" and record["drop_reason"] is None
    assert record["requirements"] == [requirement]


def test_no_requirement_means_an_empty_list():
    assert _build("Software Engineer")["requirements"] == []


def test_the_record_carries_field_and_kind():
    record = _build("Mechanical Engineering Intern")
    assert (record["field"], record["kind"]) == ("engineering", "internship")


def test_an_internship_is_kept():
    assert _build("Data Analyst Intern")["status"] == "open"


def test_seniority_still_drops():
    assert _build("Senior Software Engineer")["drop_reason"] == "seniority:senior"


def _stats(**kw):
    base = dict(norm_name="ACME", display_name="Acme", certified=100,
                analyst_certified=0, denied=0, last_decision="2026-06-30")
    base.update(kw)
    return EmployerStats(**base)


def _resolve(stats, field_id):
    f = taxonomy.field_by_id(field_id)
    verdict = taxonomy.sponsorship_text_verdict([])
    return sponsorship.resolve(text_verdict=verdict, stats=stats, match_method="exact",
                               match_score=100, is_us=True, field_socs=f.soc_codes,
                               field_label=f.label)


def test_a_sponsor_is_strong_in_the_field_it_files_in():
    stats = _stats(socs=(("15-1252", 80), ("15-2051", 1)))
    assert _resolve(stats, "software").signal == "strong"
    # The same employer has barely filed for data roles.
    assert _resolve(stats, "data").signal == "some"


def test_an_old_table_without_soc_counts_falls_back_to_analyst_filings():
    stats = _stats(analyst_certified=10)
    assert _resolve(stats, "data").signal == "strong"


def test_an_old_table_says_unknown_for_other_fields_not_zero():
    # "0 in this field" on a big software sponsor would be false.
    r = _resolve(_stats(analyst_certified=0), "software")
    assert r.field_certified is None
    assert r.signal == "strong" and "in software" not in r.detail.lower()


def test_the_signal_carries_the_new_facts():
    stats = _stats(socs=(("15-1252", 80),), entry_certified=40, withdrawn=3, e3_certified=2)
    d = _resolve(stats, "software").as_dict()
    assert (d["field_certified"], d["entry_certified"], d["withdrawn"], d["e3_certified"]) == (80, 40, 3, 2)


# ---- publish: one file per field, a month at most ---- #

import json
from datetime import datetime, timedelta, timezone

from jobradar import config, publish


def _card(i, field, days_ago=1, status="open"):
    posted = (datetime.now(timezone.utc) - timedelta(days=days_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {"id": f"j{i}", "dedupe_key": f"k{i}", "company": "Acme", "source": "greenhouse",
            "url": "u", "title": "t", "locations": [], "location_primary": "", "is_remote": False,
            "is_us": True, "posted_at": posted, "score": 60, "status": status,
            "field": field, "first_seen": posted[:10], "last_seen": posted[:10]}


@pytest.fixture
def out(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DOCS_DATA_DIR", tmp_path)
    monkeypatch.setattr(config, "PUBLISH_JOBS_JSON", tmp_path / "jobs.json")
    monkeypatch.setattr(config, "PUBLISH_META_JSON", tmp_path / "meta.json")
    monkeypatch.setattr(config, "PUBLISH_FIELDS_DIR", tmp_path / "jobs")
    # The sponsor index is not under test, and building it from the real
    # employer table costs two seconds a publish.
    monkeypatch.setattr(config, "SPONSORS_CSV_GZ", tmp_path / "absent.csv.gz")
    sponsorship.employer_table.cache_clear()
    yield tmp_path
    sponsorship.employer_table.cache_clear()


def _read(path):
    return json.loads(path.read_text())


def test_each_field_gets_its_own_file(out):
    publish.publish([_card(1, "software"), _card(2, "data"), _card(3, None)])
    assert [c["id"] for c in _read(out / "jobs" / "software.json")] == ["j1"]
    # A card from before fields existed is an analytics card.
    assert {c["id"] for c in _read(out / "jobs" / "data.json")} == {"j2", "j3"}


def test_the_legacy_file_keeps_only_what_the_page_always_showed(out):
    publish.publish([_card(1, "software"), _card(2, "data")])
    assert [c["id"] for c in _read(out / "jobs.json")] == ["j2"]


def test_postings_older_than_a_month_are_left_out(out):
    publish.publish([_card(1, "data", days_ago=2), _card(2, "data", days_ago=45)])
    assert [c["id"] for c in _read(out / "jobs.json")] == ["j1"]


def test_meta_lists_the_fields_and_their_counts(out):
    publish.publish([_card(1, "software"), _card(2, "software")])
    fields = {f["id"]: f["open"] for f in _read(out / "meta.json")["fields"]}
    assert fields["software"] == 2 and fields["hardware"] == 0


def test_a_field_with_no_jobs_left_loses_its_file(out):
    publish.publish([_card(1, "hardware")])
    publish.publish([_card(2, "data")])
    assert not (out / "jobs" / "hardware.json").exists()


def test_signal_carries_green_card_history_and_likely_cap_exemption():
    uni = _resolve(_stats(naics="611310", perm_certified=12), "science").as_dict()
    assert (uni["perm_certified"], uni["cap_exempt"]) == (12, "university")
    # A research company is not presumed exempt: most are for-profit.
    lab = _resolve(_stats(naics="541715"), "science").as_dict()
    assert lab["cap_exempt"] is None
    assert _resolve(None, "science").as_dict()["perm_certified"] is None


def test_old_table_rows_without_the_new_columns_still_merge():
    from jobradar.sponsorship import merge_stats
    m = merge_stats("ACME", "Acme", [_stats(perm_certified=3, naics="611310"), _stats(certified=500)])
    assert (m.perm_certified, m.naics) == (3, "")
