"""Writing what the page reads.

The store keeps everything. The page gets a trimmed copy, because the browser
downloads it on every visit and full descriptions would make that several
megabytes for content the reader is going to click through to anyway.

Grouping happens here rather than in the browser: several postings can share a
dedupe_key (the same role on two boards, or a repost under a new ATS id), and
the page should show one card with the alternate links attached rather than
three near-identical rows.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

from . import config, taxonomy


def group(jobs: list[dict]) -> list[dict]:
    """Collapse postings sharing a dedupe_key into one card."""
    buckets: dict[str, list[dict]] = {}
    for job in jobs:
        buckets.setdefault(job["dedupe_key"], []).append(job)

    cards: list[dict] = []
    for key, members in buckets.items():
        # Prefer an open posting, then the highest score, as the card's face.
        members.sort(key=lambda j: (j.get("status") == "open", j.get("score", 0)), reverse=True)
        primary = members[0]
        others = [
            {"source": m["source"], "url": m["url"], "company": m["company"]}
            for m in members[1:]
        ]
        # No `explain`: the page scores each card against its reader's own
        # profile (docs/js/score.js) and writes its own explanation. Shipping
        # the server's copy as well cost a third of every card.
        card = {k: primary.get(k) for k in (
            "id", "dedupe_key", "company", "source", "url", "title", "locations",
            "location_primary", "is_remote", "is_hybrid", "is_us",
            "location_confidence", "posted_at", "snippet", "score",
            "matched_skills", "missing_skills", "min_years", "title_tier",
            "title_level", "sponsorship", "status", "drop_reason", "field", "kind",
            "requirements", "everify",
        )}
        card["first_seen"] = min(m.get("first_seen", "") for m in members)
        card["last_seen"] = max(m.get("last_seen", "") for m in members)
        card["also_at"] = others
        cards.append(card)

    # Newest first. A job posted today is worth more to the owner than a better
    # scoring one from two weeks ago, which everybody else has already seen.
    # Score breaks ties. A missing posted_at sorts last, not first.
    cards.sort(key=lambda c: (c.get("posted_at") or "", c.get("score", 0)),
               reverse=True)
    return cards


# Fields a filtered or closed card does not need. It is shown behind a toggle,
# as one line explaining why it was filtered, so it needs a title, a company and
# a reason. Carrying its full score breakdown and description costs the same as
# an open card for something almost nobody opens.
_SLIM_AWAY = ("explain", "snippet", "matched_skills", "missing_skills",
              "min_years", "also_at", "location_confidence", "posted_at_source")


def _write(path, cards) -> None:
    path.write_text(json.dumps(cards, ensure_ascii=False, separators=(",", ":")),
                    encoding="utf-8")


def _recent(card: dict, cutoff: str) -> bool:
    """Posted (or, with no posting date, first seen) on or after the cutoff."""
    when = (card.get("posted_at") or card.get("first_seen") or "")[:10]
    return not when or when >= cutoff


def publish(jobs: list[dict], report=None) -> tuple[int, int]:
    """Write the page's data files. Returns (cards, open cards).

    Split into two files on purpose. Filtered and closed cards outnumber open
    ones roughly five to one and are hidden behind a toggle, so shipping them in
    the initial payload means a phone downloads several megabytes to render a
    list it was never going to show. They go in filtered.json, which the page
    fetches only when somebody ticks the box.
    """
    config.DOCS_DATA_DIR.mkdir(parents=True, exist_ok=True)
    cutoff = (datetime.now(timezone.utc) - timedelta(days=config.PUBLISH_MAX_AGE_DAYS)
              ).strftime("%Y-%m-%d")
    cards = [c for c in group(jobs) if _recent(c, cutoff)]
    open_cards = [c for c in cards if c["status"] == "open"]
    other = [
        {k: v for k, v in c.items() if k not in _SLIM_AWAY}
        for c in cards if c["status"] != "open"
    ]

    # Per field. A card from before fields existed has none and is an
    # analytics card, because that is all the tool collected then.
    by_field: dict[str, list[dict]] = {}
    for card in open_cards:
        by_field.setdefault(card.get("field") or config.LEGACY_FIELD, []).append(card)
    config.PUBLISH_FIELDS_DIR.mkdir(parents=True, exist_ok=True)
    for stale in config.PUBLISH_FIELDS_DIR.glob("*.json"):
        if stale.stem not in by_field:
            stale.unlink()
    for field_id, members in by_field.items():
        _write(config.PUBLISH_FIELDS_DIR / f"{field_id}.json", members)

    legacy = config.LEGACY_FIELD
    _write(config.PUBLISH_JOBS_JSON, by_field.get(legacy, []))
    _write(config.DOCS_DATA_DIR / "filtered.json",
           [c for c in other if (c.get("field") or legacy) == legacy])

    # The sponsorship lookup the Outreach tab's search needs. It is the one
    # part of finding a contact that cannot run in a browser: the join wants
    # the whole DOL employer table and the institution-merge rules, so it is
    # precomputed here and the page fetches it lazily on first search.
    #
    # Written even when the LCA table is missing, as an empty index, so the
    # page gets a well-formed file saying "no filing data" rather than a 404
    # it has to interpret.
    try:
        from . import contacts as contacts_mod, sponsorship

        index = contacts_mod.build_sponsor_index(sponsorship.employer_table())
    except Exception as exc:                      # noqa: BLE001
        # A publish must not fail because the optional sponsorship data is
        # unreadable. Every job card already renders without it.
        index = {"meta": {"error": str(exc)[:200], "employers": 0}, "employers": {}}
    (config.DOCS_DATA_DIR / "sponsors.json").write_text(
        json.dumps(index, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )

    # The skill lexicon, for the page's skill picker and its scoring. The
    # aliases stay on the server: cards already carry the canonical names.
    _write(config.DOCS_DATA_DIR / "skills.json", [
        {"name": s.canonical, "weight": s.weight, "fields": sorted(s.fields)}
        for s in taxonomy.skills()
    ])

    actions_url = config.ACTIONS_URL
    meta = {
        "updated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "total": len(cards),
        "open": len(open_cards),
        "dropped": sum(1 for c in cards if c["status"] == "dropped"),
        "closed": sum(1 for c in cards if c["status"] == "closed"),
        "actions_url": actions_url,
        "sources": sorted({c["source"] for c in cards}),
        "has_sponsorship_data": config.SPONSORS_CSV_GZ.exists(),
        "max_age_days": config.PUBLISH_MAX_AGE_DAYS,
        "skill_saturation": config.SKILL_SATURATION,
        "fields": [
            {"id": f.id, "label": f.label, "open": len(by_field.get(f.id, []))}
            for f in taxonomy.fields()
        ],
    }
    if report is not None:
        meta["run"] = {
            "boards_ok": report.boards_ok,
            "boards_failed": report.boards_failed,
            "postings_seen": report.postings_seen,
            "new": report.new,
            "closed": report.closed,
            "dropped_by_reason": report.dropped,
            "errors": report.errors[:20],
        }
    config.PUBLISH_META_JSON.write_text(
        json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8"
    )
    return len(cards), len(open_cards)
