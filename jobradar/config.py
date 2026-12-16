"""Paths and every tunable constant, in one place.

Constants live here rather than next to their use so that retuning the pipeline
is one file to read. Anything with a number in it that a future edit might want
to change belongs here, and anything here that is load-bearing carries a comment
naming the symptom you would see if it were wrong.

There is deliberately no environment-variable layer. This project has no secrets
and no deploy targets; it runs from a checkout on a laptop and from a GitHub
Actions runner, and both should behave identically.
"""

from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

SEEDS_DIR = ROOT / "seeds"
PROFILE_DIR = ROOT / "profile"
DATA_DIR = ROOT / "data"
DOCS_DIR = ROOT / "docs"
DOCS_DATA_DIR = DOCS_DIR / "data"

# Contact lists go beside the resumes rather than into the repository: they name
# real people, and this repo is public. Not month-foldered like the resumes,
# because a contact list is worked through over weeks rather than filed.
CONTACTS_DIR = Path.home() / "Desktop" / "jobs"

BOARDS_CSV = SEEDS_DIR / "boards.csv"
TITLES_CSV = SEEDS_DIR / "titles.csv"
FIELDS_CSV = SEEDS_DIR / "fields.csv"
SKILLS_CSV = SEEDS_DIR / "skills.csv"
ALIASES_CSV = SEEDS_DIR / "aliases.csv"
PROFILE_YAML = PROFILE_DIR / "profile.yaml"

# The job store, one JSONL file per source. A single file reached 127MB once the
# search widened to every STEM field, and GitHub refuses any file over 100MB, so
# every scheduled refresh failed at the push.
JOBS_DIR = DATA_DIR / "jobs"
# The single file the store used to be. Read once as a migration, then removed.
JOBS_JSONL = DATA_DIR / "jobs.jsonl"
# A refresh refuses to write a shard larger than this, so an oversized store fails
# in its own step and names the file, not forty minutes later at the push.
STORE_MAX_BYTES = 80 * 1024 * 1024
# Records the page can never show again are pruned. A filtered posting the board
# no longer lists, and a closed one older than anything publish shows.
PRUNE_DROPPED_DAYS = 30
PRUNE_CLOSED_DAYS = 60
PROBES_CSV = DATA_DIR / "probes.csv"
CC_TOKENS_CSV = DATA_DIR / "cc_tokens.csv"
SPONSORS_CSV_GZ = DATA_DIR / "sponsors.csv.gz"
LCA_DIR = DATA_DIR / "lca"

PUBLISH_JOBS_JSON = DOCS_DATA_DIR / "jobs.json"
PUBLISH_META_JSON = DOCS_DATA_DIR / "meta.json"
# One file per field, so a reader downloads only the fields they chose.
PUBLISH_FIELDS_DIR = DOCS_DATA_DIR / "jobs"
# An open posting older than this is left out of the page files (it stays in
# the job store in data/jobs/). Early applications are the point; a month-old
# posting has usually been seen by everyone, and keeping it multiplies the
# download.
PUBLISH_MAX_AGE_DAYS = 30
# What docs/data/jobs.json carries until the page asks the reader for fields:
# the field the published page has always shown.
LEGACY_FIELD = "data"

# ---- HTTP ---- #

USER_AGENT = "jobradar/0.1 (personal job search)"

# Several Workday tenants 403 a bare library User-Agent. They serve the same
# public JSON to a browser-shaped one.
WORKDAY_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

HTTP_TIMEOUT = 30.0
HTTP_ATTEMPTS = 4

# Minimum seconds between requests to one host. The four simple APIs are CDN
# fronted and tolerant. Workday is a per-tenant enterprise deployment with a
# real WAF in front of it, and it is the one that actually blocks.
HOST_MIN_INTERVAL = {"default": 0.4, "myworkdayjobs.com": 1.5}

# Consecutive failures on a single host before the rest of that host's boards
# are skipped for the run. Without this a rate-limited host produces one error
# line per board and a 300-board run spends its time sleeping in backoff.
CIRCUIT_BREAKER_FAILURES = 5

RETRY_AFTER_CAP = 120.0  # Above this, give up on the board rather than stall the run.
FETCH_WORKERS = 4

# ---- Pipeline ---- #

SNIPPET_CHARS = 400

# Workday is a paginated *search*, not a full board listing, so a job missing
# from a run means "did not match this run's search terms", not "closed". These
# age out instead. See refresh.close_missing.
WORKDAY_STALE_DAYS = 21
WORKDAY_MAX_PAGES = 10  # 20 results per page is Workday's hard cap; see sources/workday.py

# Search terms sent to Workday tenants, which need a query rather than serving
# a whole board. Each is a separate paginated crawl of every tenant, so keep the
# list short and broad: the title gate does the fine sorting afterwards. Kept
# per field so a field's terms can be read off at a glance.
WORKDAY_SEARCH_TERMS = {
    "data": ["data analyst", "business analyst", "data scientist", "analytics"],
    "ml": ["machine learning"],
    "quant": ["quantitative"],
    "software": ["software engineer", "developer"],
    "security_it": ["security analyst", "network engineer"],
    "hardware": ["electrical engineer", "hardware engineer"],
    "engineering": ["mechanical engineer", "manufacturing engineer"],
    "science": ["scientist", "research associate"],
    "product": ["associate product manager", "ux designer"],
    "": ["new grad", "intern"],
}


def workday_search_terms() -> list[str]:
    seen: list[str] = []
    for terms in WORKDAY_SEARCH_TERMS.values():
        seen += [t for t in terms if t not in seen]
    return seen

# ---- Scoring ---- #

# Component ceilings. They sum to 100 before penalties.
MAX_TITLE = 35
MAX_SKILLS = 25
MAX_LOCATION = 15
MAX_SPONSORSHIP = 15
MAX_RECENCY = 10

# Weighted skill hits needed to earn full skill points. A genuine Data Analyst
# posting naming SQL + Python + Excel + Tableau + dashboards + ETL scores
# 3+3+3+3+2+2 = 16, about 22 of 25 points. Drop this to 12 and everything
# saturates at 25; raise it to 30 and nothing clears 15. Retune with
# `jobradar score --histogram`.
SKILL_SATURATION = 18.0

# ---- Sponsorship ---- #

# An employer needs this many certified LCAs in the window AND this many in an
# analyst SOC to read as "strong". Drop CERTIFIED to 5 and every body-shop
# staffing agency in the country reads as a strong sponsor.
SPONSOR_STRONG_CERTIFIED = 25
SPONSOR_STRONG_ANALYST_SOC = 3
# The same threshold, judged on filings in the job's own field's occupations.
SPONSOR_STRONG_FIELD_SOC = SPONSOR_STRONG_ANALYST_SOC

# SOC codes that count as analyst work. Widen this and the top-sponsor list
# fills with software engineers, so LCA-driven board discovery starts pointing
# at companies that never post analyst roles.
ANALYST_SOC_CODES = frozenset({
    "15-2051",  # Data Scientists
    "15-2041",  # Statisticians
    "13-1111",  # Management Analysts
    "13-2051",  # Financial and Investment Analysts
    "15-1211",  # Computer Systems Analysts
    "15-2031",  # Operations Research Analysts
    "13-1161",  # Market Research Analysts
    "15-1243",  # Database Architects
})

# ---- Employer matching ---- #

FUZZY_ACCEPT = 88
# Refuse a match when the top two candidates are this close. "ACME SOLUTIONS"
# scoring 94 against ACME SOLUTIONS LLC and 93 against ACME SOLUTIONS GROUP
# means we do not know which, and a confident wrong sponsorship number is worse
# than an honest "no record".
FUZZY_AMBIGUITY_MARGIN = 3
# Short normalized names fuzzy-match nearly everything.
FUZZY_MIN_NAME_LEN = 5

# ---- Publishing ---- #

# Where the page's Refresh link sends you. Overridden by publish.py when the
# repo slug is known from the Actions environment.
# The local helper. A constant rather than an env var, matching this module.
HELPER_PORT = 8777

# The repository this copy publishes from. Actions sets GITHUB_REPOSITORY; set it
# yourself when running a fork locally. Everything that names the repo or the
# Pages site derives from this one value.
GITHUB_REPO = os.environ.get("GITHUB_REPOSITORY") or "alliajagbe/jobradar"
PAGES_ORIGIN = f"https://{GITHUB_REPO.split('/')[0].lower()}.github.io"
ACTIONS_URL = f"https://github.com/{GITHUB_REPO}/actions/workflows/refresh.yml"
