"""The job store: what it keeps, what it prunes, and that no file outgrows GitHub.

A single data/jobs.jsonl reached 127MB once the search covered every STEM field.
GitHub refuses files over 100MB, so every scheduled refresh ran for forty minutes
and then failed at the push. These tests hold the three fixes in place.
"""

import json

import pytest

from jobradar import config, store


def _rec(job_id, status="open", source="greenhouse", **over):
    base = {
        "id": job_id, "source": source, "status": status, "title": "Data Analyst",
        "company": "Acme", "url": f"https://example.com/{job_id}",
        "snippet": "We use SQL.", "explain": {"title": 30}, "matched_skills": ["SQL"],
        "missing_skills": [], "min_years": 2, "posted_at_source": "api",
        "first_seen": "2026-12-01", "last_seen": "2026-12-16", "closed_at": None,
    }
    return {**base, **over}


def test_save_drops_what_nothing_reads(tmp_path):
    root = tmp_path / "jobs"
    store.save([_rec("a"), _rec("b", status="dropped"), _rec("c", status="closed",
                                                              closed_at="2026-12-10")], root)
    back = store.load(root)
    assert all("explain" not in r for r in back.values()), "explain is never stored"
    assert back["a"]["snippet"] == "We use SQL.", "an open record keeps its snippet"
    assert back["a"]["matched_skills"] == ["SQL"]
    for job_id in ("b", "c"):
        for gone in ("snippet", "matched_skills", "missing_skills", "min_years",
                     "posted_at_source"):
            assert gone not in back[job_id], (job_id, gone)
        # What the page and the resume tool still need.
        for kept in ("title", "company", "url", "status", "first_seen"):
            assert kept in back[job_id], (job_id, kept)


def test_prune_keeps_only_what_the_page_can_show():
    jobs = {
        "dropped-today": _rec("dropped-today", status="dropped", last_seen="2026-12-16"),
        "dropped-gone": _rec("dropped-gone", status="dropped", last_seen="2026-11-01"),
        "closed-recent": _rec("closed-recent", status="closed", closed_at="2026-11-20"),
        "closed-old": _rec("closed-old", status="closed", closed_at="2026-09-01"),
        "open-old": _rec("open-old", first_seen="2026-01-01", last_seen="2026-12-16"),
    }
    assert store.prune(jobs, today="2026-12-16") == 2
    assert sorted(jobs) == ["closed-recent", "dropped-today", "open-old"]


def test_one_file_per_source_round_trips(tmp_path):
    root = tmp_path / "jobs"
    records = [_rec("g1"), _rec("l1", source="lever"), _rec("w1", source="workday"),
               _rec("g0")]
    assert store.save(records, root) == 4
    assert sorted(p.name for p in root.glob("*.jsonl")) == [
        "greenhouse.jsonl", "lever.jsonl", "workday.jsonl"]
    lines = (root / "greenhouse.jsonl").read_text().splitlines()
    assert [json.loads(l)["id"] for l in lines] == ["g0", "g1"], "sorted by id"
    assert sorted(store.load(root)) == ["g0", "g1", "l1", "w1"]

    # A source with no records left loses its file rather than keeping stale rows.
    store.save([_rec("g1")], root)
    assert [p.name for p in root.glob("*.jsonl")] == ["greenhouse.jsonl"]


def test_the_old_single_file_is_migrated_once(tmp_path):
    root = tmp_path / "jobs"
    legacy = tmp_path / "jobs.jsonl"
    legacy.write_text(json.dumps(_rec("old", first_seen="2026-10-01")) + "\n")
    jobs = store.load(root)
    assert jobs["old"]["first_seen"] == "2026-10-01", "first_seen survives the move"
    store.save(jobs.values(), root)
    assert not legacy.exists()
    assert store.load(root)["old"]["first_seen"] == "2026-10-01"


def test_an_oversized_shard_fails_before_anything_is_written(tmp_path, monkeypatch):
    root = tmp_path / "jobs"
    store.save([_rec("a")], root)
    before = (root / "greenhouse.jsonl").read_bytes()
    monkeypatch.setattr(config, "STORE_MAX_BYTES", 100)
    with pytest.raises(ValueError, match="100MB"):
        store.save([_rec("a"), _rec("b", source="lever")], root)
    assert (root / "greenhouse.jsonl").read_bytes() == before, "the store is unchanged"
    assert not (root / "lever.jsonl").exists()
