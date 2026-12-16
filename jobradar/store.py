"""Job records on disk, as JSONL in git.

There is no database. The runner that produces this data is ephemeral, so state
has to be committed, and a SQLite binary recommitted on every run would bloat
the repo while giving no readable history. One JSON object per line, sorted by
id, diffs cleanly: `git log -p data/jobs/` shows exactly which postings
appeared and disappeared on any given day, for free.

The store is one file per source (data/jobs/greenhouse.jsonl and so on), not one
file. A single file reached 127MB once the search covered every STEM field, and
GitHub refuses any file over 100MB: every scheduled refresh failed at the push.

The merge rules are the whole point of this module:

- `first_seen` is preserved across runs. A company recycling a requisition every
  thirty days must not keep resurfacing as new.
- A posting is rescored only when its description hash changed, so an unchanged
  board costs nothing beyond the fetch.
- Records are kept while the page can still show them, then pruned: a filtered
  posting once its board stops listing it, a closed one once it is older than
  anything publish shows. Tracking lives in each reader's browser now, so the
  store no longer has to keep applied jobs readable forever.
"""

from __future__ import annotations

import json
import re
from datetime import date, timedelta
from pathlib import Path
from typing import Iterable

from . import config

# Never stored. The page scores each card against its reader's own profile, and
# publish has never shipped the server's breakdown; it was a third of every row.
_NEVER_STORED = ("explain",)
# Not stored for a filtered or closed record: exactly what publish strips from
# those cards anyway. A filtered record gets them back from the fresh fetch on
# every run, because merge() takes the fresh record whole.
_NOT_OPEN_AWAY = ("snippet", "matched_skills", "missing_skills", "min_years",
                  "posted_at_source")

_SAFE = re.compile(r"[^a-z0-9_-]")


def _read(path: Path, jobs: dict[str, dict]) -> None:
    with path.open(encoding="utf-8") as fh:
        for line_no, line in enumerate(fh, 1):
            line = line.strip()
            if not line:
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError as exc:
                raise ValueError(f"{path}:{line_no}: {exc}") from exc
            jobs[record["id"]] = record


def load(path: Path | None = None) -> dict[str, dict]:
    """Read the store into a dict keyed by id. A missing store is an empty run.

    `path` is a directory of shards. The old single data/jobs.jsonl is read too
    when it is still there, so the first run after the split migrates it.
    """
    root = path or config.JOBS_DIR
    jobs: dict[str, dict] = {}
    legacy = root.parent / "jobs.jsonl"
    if legacy.is_file():
        _read(legacy, jobs)
    if root.is_dir():
        for shard in sorted(root.glob("*.jsonl")):
            _read(shard, jobs)
    return jobs


def slim(record: dict) -> dict:
    """The record as stored: without what nothing downstream reads."""
    away = _NEVER_STORED + (() if record.get("status") == "open" else _NOT_OPEN_AWAY)
    return {k: v for k, v in record.items() if k not in away}


def prune(jobs: dict[str, dict], *, today: str | None = None) -> int:
    """Drop records the page can never show again. Returns how many."""
    now = date.fromisoformat(today) if today else date.today()
    dropped_cut = (now - timedelta(days=config.PRUNE_DROPPED_DAYS)).isoformat()
    closed_cut = (now - timedelta(days=config.PRUNE_CLOSED_DAYS)).isoformat()
    gone = [
        job_id for job_id, r in jobs.items()
        if (r.get("status") == "dropped" and (r.get("last_seen") or "") < dropped_cut)
        or (r.get("status") == "closed" and (r.get("closed_at") or "") < closed_cut)
    ]
    for job_id in gone:
        del jobs[job_id]
    return len(gone)


def save(jobs: Iterable[dict], path: Path | None = None) -> int:
    """Write one sorted JSONL file per source, and remove the old single file.

    Sorting is not cosmetic. An unsorted file reorders itself on every run and
    every commit looks like the whole dataset changed, which destroys the
    reason for using JSONL in the first place.
    """
    root = path or config.JOBS_DIR
    root.mkdir(parents=True, exist_ok=True)
    shards: dict[str, list[dict]] = {}
    for record in jobs:
        name = _SAFE.sub("", str(record.get("source") or "other").lower()) or "other"
        shards.setdefault(name, []).append(slim(record))

    # Every shard is built and checked before any is written, so a refusal
    # leaves the store as it was rather than half updated.
    bodies: dict[Path, bytes] = {}
    for name, records in shards.items():
        records.sort(key=lambda r: r["id"])
        body = "".join(json.dumps(r, ensure_ascii=False, sort_keys=True) + "\n"
                       for r in records).encode("utf-8")
        target = root / f"{name}.jsonl"
        bodies[target] = body
        if len(body) > config.STORE_MAX_BYTES:
            raise ValueError(
                f"{target} would be {len(body) / 1e6:.0f}MB, over the "
                f"{config.STORE_MAX_BYTES / 1e6:.0f}MB limit. GitHub refuses files over "
                f"100MB, so this commit could never be pushed. Prune harder or split "
                f"the store further (jobradar/store.py)."
            )
    written = []
    for target, body in bodies.items():
        tmp = target.with_suffix(".jsonl.tmp")
        tmp.write_bytes(body)
        tmp.replace(target)
        written.append(target)
    for stale in root.glob("*.jsonl"):
        if stale not in written:
            stale.unlink()
    legacy = root.parent / "jobs.jsonl"
    if legacy.is_file():
        legacy.unlink()
    return sum(len(r) for r in shards.values())


def sizes(path: Path | None = None) -> list[tuple[str, int]]:
    """(file name, bytes) for each shard, for the refresh log."""
    root = path or config.JOBS_DIR
    return [(p.name, p.stat().st_size) for p in sorted(root.glob("*.jsonl"))]


def merge(existing: dict, fresh: dict, *, today: str | None = None) -> dict:
    """Fold a freshly fetched record into the one already on file."""
    today = today or date.today().isoformat()
    merged = dict(fresh)
    merged["first_seen"] = existing.get("first_seen", today)
    merged["last_seen"] = today
    # A job that reappears after being closed is open again.
    merged["closed_at"] = None
    return merged


def new_record(fresh: dict, *, today: str | None = None) -> dict:
    today = today or date.today().isoformat()
    record = dict(fresh)
    record["first_seen"] = today
    record["last_seen"] = today
    record["closed_at"] = None
    return record
