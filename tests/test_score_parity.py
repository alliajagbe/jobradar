"""score.py and docs/js/score.js must agree.

tests/fixtures/score_cases.json holds cards and the score each should get for a
reader who needs sponsorship and has listed no skills or cities: the profile
under which the browser's score is defined to equal the server's. This test
checks score.py against it; tests/score.test.js checks the JavaScript against
the same file. Regenerate with `python tests/test_score_parity.py --write`
only after changing the scoring on purpose, in both places.
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

FIXTURE = Path(__file__).parent / "fixtures" / "score_cases.json"
NOW = "2026-12-03T12:00:00Z"


def python_score(card: dict, monkeypatch=None) -> int:
    from jobradar import score, taxonomy

    weights = {s.canonical: s.weight for s in taxonomy.skills()}
    matched = list(card.get("matched_skills") or [])
    location = SimpleNamespace(
        is_us=card.get("is_us", True), confidence=card.get("location_confidence", "high"),
        is_remote=card.get("is_remote", False), is_hybrid=card.get("is_hybrid", False),
        preferred=False, locations=card.get("locations") or [],
    )
    level = card.get("title_level")
    penalty = {"II": -4, "2": -4, "III": -8, "IV": -8, "3": -8, "4": -8}.get(str(level or "").upper(), 0)
    original = (taxonomy.match_skills, taxonomy.min_years_required)
    taxonomy.match_skills = lambda text, field=None: (matched, sum(weights[s] for s in matched))
    taxonomy.min_years_required = lambda text: card.get("min_years")
    try:
        result = score.score_job(
            title_tier=card.get("title_tier"), title_term="x", description_text="",
            location=location, posted_at=card.get("posted_at"),
            sponsorship_signal=(card.get("sponsorship") or {}).get("signal", "unknown"),
            sponsorship_detail="", level_penalty=penalty, level_label=level,
            profile_skills=set(),
            now=datetime.fromisoformat(NOW.replace("Z", "+00:00")).astimezone(timezone.utc),
        )
    finally:
        taxonomy.match_skills, taxonomy.min_years_required = original
    return result.score


CASES = [
    {"title_tier": "A", "matched_skills": ["SQL", "Python", "Tableau", "Excel", "Pandas", "Looker"],
     "is_remote": True, "posted_at": "2026-12-03T08:00:00Z", "sponsorship": {"signal": "strong"}},
    {"title_tier": "A-partial", "matched_skills": ["SQL"], "locations": ["Austin, TX"],
     "posted_at": "2026-12-01T08:00:00Z", "sponsorship": {"signal": "some"}},
    {"title_tier": "B", "matched_skills": [], "is_hybrid": True, "locations": ["Boston, MA"],
     "posted_at": "2026-11-20T00:00:00Z", "sponsorship": {"signal": "unknown"}},
    {"title_tier": "C", "matched_skills": ["Java", "Docker", "Kubernetes"], "location_confidence": "low",
     "posted_at": None, "sponsorship": {"signal": "never_filed"}},
    {"title_tier": "A", "matched_skills": ["CAD", "FEA", "GD&T"], "is_us": False,
     "posted_at": "2026-10-01T00:00:00Z", "sponsorship": {"signal": "says_yes"}},
    {"title_tier": "A", "matched_skills": ["Python", "SQL"], "min_years": 5, "title_level": "II",
     "posted_at": "2026-12-02T12:00:00Z", "sponsorship": {"signal": "strong"}},
    {"title_tier": "B", "matched_skills": ["Excel"], "min_years": 3, "title_level": "III",
     "posted_at": "2026-11-26T12:00:00Z", "sponsorship": {"signal": "explicit_no"}},
    # Totals that land on .5, where Python's round() and Math.round disagree.
    # 18 + 12.5 + 12 + 5 + 9 = 56.5, which Python rounds to 56.
    {"title_tier": "B", "matched_skills": ["Excel", "Tableau", "Power BI"], "locations": ["Denver, CO"],
     "posted_at": "2026-12-02T12:00:00Z", "sponsorship": {"signal": "unknown"}},
    # 28 + 12.5 + 15 + 2 + 9 = 66.5, which Python rounds to 66.
    {"title_tier": "A-partial", "matched_skills": ["Excel", "Tableau", "Power BI"], "is_remote": True,
     "posted_at": "2026-12-02T12:00:00Z", "sponsorship": {"signal": "never_filed"}},
]


# Every real card carries these. The fixture writes them out so neither side
# relies on its own default.
_DEFAULTS = {"is_us": True, "is_remote": False, "is_hybrid": False,
             "location_confidence": "high", "locations": [], "min_years": None,
             "title_level": None}


def _full(card: dict) -> dict:
    return {**_DEFAULTS, **card}


def test_python_matches_the_fixture():
    data = json.loads(FIXTURE.read_text())
    for case in data["cases"]:
        assert python_score(case["card"]) == case["score"], case["card"]


def test_the_fixture_is_current():
    # A case added to CASES without regenerating would go unchecked.
    data = json.loads(FIXTURE.read_text())
    assert [c["card"] for c in data["cases"]] == [_full(c) for c in CASES]


if __name__ == "__main__" and "--write" in sys.argv:
    sys.path.insert(0, str(Path(__file__).parent.parent))
    cases = [{"card": _full(c), "score": python_score(_full(c))} for c in CASES]
    FIXTURE.write_text(json.dumps({"now": NOW, "cases": cases}, indent=1) + "\n")
    print([c["score"] for c in cases])
