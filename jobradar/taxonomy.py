"""The gates: which titles count, which seniorities are out, which postings a
visa holder should not waste an application on.

This module decides what the whole tool is worth. Everything downstream is
presentation. Two patterns here are load-bearing enough to have their own tests:

- The `lead` seniority pattern. A naive `\\blead\\b` drops "Lead Generation
  Analyst", which is an entry-level marketing analytics role, and you would not
  notice for weeks because the job simply never appears.

- The no-sponsorship pattern. The single most common sentence on any US job
  posting is "Applicants must be authorized to work in the United States."
  That is NOT a disqualifier: someone on OPT is authorized to work. Only the
  longer form disqualifies, the one that adds "without sponsorship" or "now or
  in the future". If a future edit ever simplifies this regex to
  `authorized to work`, the pipeline silently drops most of its input and the
  page just looks empty. Measured against 1,355 real postings from four boards,
  the affirmative and negative pattern sets matched 18 and 15 postings
  respectively with zero overlap.
"""

from __future__ import annotations

import csv
import re
from dataclasses import dataclass
from functools import lru_cache

from . import config

# ---- Titles ---- #

@dataclass(frozen=True)
class TitleMatch:
    tier: str | None       # A | A-partial | B | C | N (negative) | None
    term: str | None
    field: str | None = None    # a seeds/fields.csv id; None for N and no match


@dataclass(frozen=True)
class Field:
    id: str
    label: str
    soc_codes: frozenset[str]
    words: re.Pattern[str]      # recognises the field in a new-grad title


@lru_cache(maxsize=1)
def fields() -> tuple[Field, ...]:
    """The STEM fields the tool covers, in priority order.

    The order decides a new-grad title that names more than one field: the
    specific fields come first, data after them because "analyst" alone is a
    weak word, and engineering last because "engineer" alone is the vaguest.
    A word ending in * is a stem ("bio*" reads "biology"); any other word must
    stand alone, so "bi" does not read "biology" and "it" does not read "items".
    """
    out = []
    with config.FIELDS_CSV.open(newline="", encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            words = "|".join(
                re.escape(w[:-1]) + r"\w*" if w.endswith("*") else re.escape(w) + r"s?(?![a-z0-9])"
                for w in (w.strip() for w in row["words"].split("|")) if w
            )
            out.append(Field(
                id=row["id"].strip(),
                label=row["label"].strip(),
                soc_codes=frozenset(c.strip() for c in row["soc_codes"].split("|") if c.strip()),
                words=re.compile(rf"(?<![a-z0-9])(?:{words})", re.I),
            ))
    return tuple(out)


def field_by_id(field_id: str | None) -> Field | None:
    return next((f for f in fields() if f.id == field_id), None)


def _term_pattern(term: str) -> re.Pattern[str]:
    """A term as whole words, with an optional plural.

    Substring matching was safe while every term was a long analytics phrase.
    With "ai engineer" and "it analyst" in the list it is not: those sit inside
    "email engineer" and "audit analyst". The "-ing" ending keeps what substring
    matching gave for free: "Software Engineering Intern" is a software engineer.
    """
    body = r"\s+".join(re.escape(w) for w in term.split())
    return re.compile(rf"(?<![a-z0-9]){body}(?:s|es|ing)?(?![a-z0-9])")


@lru_cache(maxsize=1)
def _title_terms() -> dict[str, list[tuple[str, str | None, re.Pattern[str]]]]:
    """Tier -> [(term, field, pattern)], longest term first.

    Longest first is what lets "information security analyst" beat "security
    analyst" and "business systems analyst" beat "systems analyst": the more
    specific phrase names the field more reliably.
    """
    buckets: dict[str, list] = {"A": [], "B": [], "C": [], "N": []}
    with config.TITLES_CSV.open(newline="", encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            term = row["term"].strip().lower()
            field_id = (row.get("field") or "").strip() or None
            buckets[row["tier"].strip()].append((term, field_id, _term_pattern(term)))
    for terms in buckets.values():
        terms.sort(key=lambda t: -len(t[0]))
    return buckets


def _field_from_words(title_norm_value: str) -> str | None:
    for f in fields():
        if f.words.search(title_norm_value):
            return f.id
    return None


def title_tier(title_norm_value: str) -> TitleMatch:
    """Classify a normalized title into a tier and a field.

    Negative terms are checked first and win outright. They are now only
    professions outside STEM altogether (sales, recruiting): an infosec or lab
    title used to be negative because the tool was for analytics, and is now a
    title in its own field.
    """
    terms = _title_terms()
    for term, _, pattern in terms["N"]:
        hit = pattern.search(title_norm_value)
        if hit:
            return TitleMatch("N", hit.group(0))

    for term, field_id, pattern in terms["A"]:
        if pattern.search(title_norm_value):
            # Exact, or exact plus a department qualifier after a separator.
            stripped = re.sub(r"[,\-–|/(].*$", "", title_norm_value).strip()
            exact = bool(re.fullmatch(pattern.pattern, stripped)) or title_norm_value == term
            return TitleMatch("A" if exact else "A-partial", term, field_id)

    adjacent = next(((term, field_id) for term, field_id, pattern in terms["B"]
                     if pattern.search(title_norm_value)), None)

    # A new-grad or intern marker only counts when the title also names a
    # field: "Rotational Program" alone could be sales. An adjacent title in
    # it names the field better than any single word: "Risk Analyst Intern"
    # is quant because of "risk analyst", not data because of "analyst".
    for term, _, pattern in terms["C"]:
        if pattern.search(title_norm_value):
            field_id = adjacent[1] if adjacent else _field_from_words(title_norm_value)
            if field_id:
                return TitleMatch("C", term, field_id)

    if adjacent:
        return TitleMatch("B", adjacent[0], adjacent[1])

    return TitleMatch(None, None)


# ---- Seniority ---- #

_SENIORITY = re.compile(
    r"\b(senior|sr\.?|staff|principal|director|head\s+of|vp|vice\s+president|"
    r"chief|distinguished|fellow|manager|mgr|architect|president|executive)\b",
    re.I,
)

# "Associate Product Manager" is the entry-level product job, and the word
# "manager" in it is the role's name, not its seniority.
_ENTRY_MANAGER = re.compile(
    r"\b(?:associate|junior|jr\.?|rotational|entry[- ]level)\s+(?:product|program)\s+manager\b|"
    r"\bapm\b", re.I)

# `lead` gets its own pattern because the generic one is wrong. Reject a title
# that LEADS with "lead", or "lead <role noun>". Never reject "lead generation"
# (a marketing function), "leadership", or "team lead" buried in a longer title.
_LEAD = re.compile(
    r"^lead\b(?!\s+generation)|"
    r"\blead\s+(analyst|data|business|scientist|engineer|developer|designer|researcher)\b|"
    # Lead as a trailing noun: "Analytics Lead", "Reporting Lead". These are
    # leadership roles wearing a field's title. Kept separate from the
    # leading-"lead" branch so "Lead Generation Analyst" stays in scope.
    r"\b(analytics|analysis|data|bi|reporting|insights|science|engineering|software|"
    r"research|security|design|product|hardware|ml|ai)\s+lead\b",
    re.I,
)


def seniority_reject(title_norm_value: str) -> str | None:
    """Return the offending term, or None. Title only, never the description:
    "you will work with senior analysts" does not make it a senior role.

    Internships are no longer rejected here. They are what a student on CPT is
    looking for; job_kind labels them instead.
    """
    m = _SENIORITY.search(title_norm_value)
    if m and not (m.group(1).lower() == "manager" and _ENTRY_MANAGER.search(title_norm_value)):
        return m.group(1).lower()
    m = _LEAD.search(title_norm_value)
    if m:
        return "lead"
    return None


# ---- Kind of job ---- #

_INTERNSHIP = re.compile(
    r"\b(intern|interns|internship|internships|summer\s+(?:analyst|associate|engineer|scientist)s?)\b", re.I)
_COOP = re.compile(r"\bco-?op\b", re.I)
_EARLY = re.compile(
    r"\b(new\s+grad\w*|university\s+grad\w*|recent\s+grad\w*|early\s+career|early\s+talent|"
    r"campus|entry[- ]level|rotational|graduate\s+program|apprentice\w*|trainee|"
    r"associate\s+program|analyst\s+program)\b", re.I)

KINDS = ("full-time", "new-grad", "internship", "co-op")


def job_kind(title_norm_value: str) -> str:
    """internship | co-op | new-grad | full-time, from the title alone.

    A co-op is checked before an internship because "Co-op Intern" is a co-op.
    """
    if _COOP.search(title_norm_value):
        return "co-op"
    if _INTERNSHIP.search(title_norm_value):
        return "internship"
    if _EARLY.search(title_norm_value):
        return "new-grad"
    return "full-time"


# ---- Sponsorship language ---- #

# A green card holder can take any job a citizen can, short of a clearance, so
# a posting open to "citizens or permanent residents" excludes exactly the
# people who need sponsorship or are on OPT. Named separately from the citizens-
# only pattern so the page can say which it is. Checked first: "must be a U.S.
# citizen or permanent resident" would otherwise read as citizens only.
_GREEN_CARD = re.compile(
    r"(?:citizen\w*|citizenship)\s*(?:,|or|and|/)\s*(?:lawful\s+)?"
    r"(?:permanent\s+residen\w*|green\s+card)|"
    r"(?:permanent\s+residen\w*|green\s+card(?:\s+holders?)?)\s*(?:,|or|and|/)\s*"
    r"(?:u\.?s\.?\s+)?citizen|"
    r"green\s+card\s+holders?\s+only|"
    r"only\s+(?:u\.?s\.?\s+)?(?:citizens|green\s+card\s+holders|permanent\s+residents)|"
    r"permanent\s+(?:u\.?s\.?\s+)?work\s+authori[sz]ation", re.I)

# Equal-opportunity boilerplate names citizens and permanent residents too ("all
# qualified applicants, including U.S. citizens, permanent residents and
# refugees, are encouraged to apply"), so the green-card pattern also needs a
# word that makes it a requirement.
_REQUIREMENT = re.compile(
    r"\b(?:required|requirement|requires?|only|must|limited to|restricted to|"
    r"will be considered|need to be|have to be)\b", re.I)


class _AllOf:
    """Matches when every pattern does; returns the first one's match."""

    def __init__(self, *patterns: re.Pattern):
        self.patterns = patterns

    def search(self, text: str):
        first = self.patterns[0].search(text)
        if first and all(rx.search(text) for rx in self.patterns[1:]):
            return first
        return None


_CITIZENSHIP = [
    ("citizen_or_green_card", _AllOf(_GREEN_CARD, _REQUIREMENT)),
    ("citizenship", re.compile(
        r"must be a (?:u\.?s\.?|united states) citizen|"
        r"(?:u\.?s\.?|united states) citizenship (?:is )?(?:required|mandatory)|"
        r"citizenship (?:is )?(?:a )?requirement|"
        r"requires? (?:u\.?s\.?|united states|american )?\s*citizenship|"
        r"must (?:be|hold).{0,30}(?:u\.?s\.?|american) citizen|"
        r"u\.?s\.? persons? only|"
        r"restricted to (?:u\.?s\.? )?citizens|"
        r"(?:itar|export control).{0,60}(?:citizen|u\.?s\.? person)", re.I)),
]

# Only a REQUIRED clearance disqualifies. Real Databricks postings say
# "candidates with an active Secret clearance are strongly encouraged to apply",
# which is a preference, and dropping those loses good roles.
# The owner asked for anything needing a clearance to be dropped outright. The old
# group only caught "security clearance ... required" and "must hold ...
# clearance", so it missed the commonest federal phrasing of all: "must be able
# to OBTAIN and maintain" one. A Veterans Affairs role reached the page that way
# and she spent time on it before the requirement surfaced.
#
# Public trust is included. It is a suitability determination rather than a
# clearance in the strict sense, but it is granted on the same basis and the
# practical effect on someone on OPT is identical.
#
# These use a bounded `.` rather than `[^.]`: sentences are split before this
# runs, and `[^.]` stopped at the period inside "U.S." so "Must be eligible to
# obtain and maintain a U.S. security clearance" read as silent.
#
# _CLEARANCE_NOT guards the opposite sentence. "No clearance is required" and
# "does not require a security clearance" are reasons to KEEP a posting, and a
# pattern that reads the word and not the polarity would throw those away.
_CLEARANCE_NOT = re.compile(
    r"(?:no|not|without|never|don'?t|does not|do not|is not|are not|aren'?t|isn'?t)"
    r"[^.]{0,40}\b(?:clearance|public trust)\b|"
    r"\b(?:clearance|public trust)\b[^.]{0,40}(?:is |are )?not (?:required|needed|necessary)|"
    r"\bno\b[^.]{0,20}\bclearance\b", re.I)

# The same label-and-value shape that hid "Visa sponsorship: Not available",
# found the same week on a PingWind posting reading "Required Clearance:
# Secret". Naming the LEVEL is what distinguishes it from "Clearance: None"
# and "Clearance: Not required", which are reasons to keep a posting.
_CLEARANCE_LABEL = re.compile(
    r"\b(?:required[ \t]+)?clearance(?:[ \t]+(?:required|level))?[ \t]*[:\-\u2013][ \t]*"
    r"(?:top[ \t]*secret|ts/sci|\bts\b|\bsci\b|secret|public[ \t]+trust|confidential|interim|\bdod\b)",
    re.I)

_CLEARANCE = [
    ("clearance_label", _CLEARANCE_LABEL),
    ("clearance", re.compile(
        r"(?:active |current )?(?:security|government|federal|dod|doe) clearance.{0,40}"
        r"(?:is )?(?:required|mandatory|must)|"
        r"(?:must|required to|ability to|able to|eligible to) "
        r"(?:be (?:able|eligible) to )?(?:possess|hold|have|obtain|maintain|acquire|get)"
        r".{0,80}\b(?:clearance|public trust)\b|"
        r"\b(?:ts/sci|top secret|secret clearance|public trust)\b.{0,80}"
        r"(?:required|mandatory|eligib\w*|must)|"
        r"(?:required|mandatory|eligib\w*).{0,80}\b(?:ts/sci|top secret|"
        r"secret clearance|public trust|security clearance)\b|"
        r"\bpolygraph\b.{0,60}(?:required|mandatory)|"
        r"\b(?:ts/sci|counterintelligence polygraph|full[- ]scope polygraph)\b",
        re.I)),
]

# Structured postings state this as a LABEL AND A VALUE, with no verb anywhere:
# "Visa sponsorship: Not available". Every pattern below needed a verb, so that
# line read as silent and a Recidiviz role the owner could not be hired for scored 88
# and reached the top of her feed. She caught it by reading the posting; the tool
# should have. Positives like "Visa sponsorship: Available" must not match.
_NO_SPONSOR_LABEL = re.compile(
    r"\b(?:visa|work|employment|immigration)?[ \t]*sponsorship\b(?:[ \t]+available)?"
    r"[ \t]*[:\-\u2013][ \t]*"
    r"(?:not[ \t]+(?:available|offered|provided|possible)|unavailable|none|no\b|n/?a\b)|"
    r"\bsponsorship[ \t]+(?:is[ \t]+)?(?:not[ \t]+(?:available|offered|provided|possible)|unavailable)\b",
    re.I)

_NO_SPONSOR = [
    ("no_sponsorship_label", _NO_SPONSOR_LABEL),
    ("no_sponsorship", re.compile(
        r"(?:will |can )?not (?:be able to |be willing to )?sponsor|"
        r"unable to (?:provide |offer )?sponsor|"
        r"do(?:es)? not (?:provide|offer|support)\s+(?:visa|immigration|work)?\s*sponsor|"
        r"no (?:visa |work |immigration )?sponsorship|"
        r"sponsorship (?:is )?(?:not |un)available|"
        r"not eligible for (?:visa |immigration )?sponsorship|"
        r"does not participate in (?:the )?h-?1b|"
        r"(?:do(?:es)?|can|will)\s*(?:not|n't)\s+(?:support|accept|offer|consider|process)\s+"
        r"(?:h-?1b|visa)\s+(?:transfers?|sponsorship)", re.I)),
    # The careful one. See the module docstring. The "without sponsorship" or
    # "now or in the future" clause is REQUIRED; without it this matches the
    # ordinary "must be authorized to work in the United States" that appears
    # on nearly every US posting and is not a disqualifier for an OPT holder.
    ("authorized_without_sponsorship", re.compile(
        r"(?:authoriz\w+|eligible|permitted|able) to work.{0,80}?"
        r"(?:without (?:the need for |requiring )?(?:visa |employer |company |immigration )?sponsorship|"
        r"now or in the future|"
        r"currently or in the future)", re.I)),
]

# OPT is work authorization the student already holds, so a refusal of OPT is
# a different statement from a refusal of H-1B sponsorship, and worse: it rules
# out a student who needs nothing from the employer today. "\bopt\b" keeps
# "option" and "optimize" out.
_F1 = r"\b(?:f-?1|opt|cpt|stem\s+opt|stem\s+extension)\b"
_REJECTS_OPT = [
    ("rejects_opt", re.compile(
        r"(?:cannot|can't|can ?not|unable to|will not|won't|do(?:es)? not|don't|doesn't|not able to)"
        r"\s+(?:\w+\s+){0,3}?(?:hire|consider|accept|employ|support|work with)\b"
        r"(?:(?!\bbut\b|\bhowever\b).){0,60}?" + _F1 + r"|"
        r"(?:candidates|applicants|individuals|those|students)\s+(?:on|requiring|with|holding|in)\s+.{0,40}?"
        + _F1 + r".{0,60}?(?:not\b|ineligible|won't|will not)|"
        r"not\s+(?:eligible|open)\s+(?:for|to)\s+.{0,30}?" + _F1 + r"|"
        + _F1 + r"[^.]{0,30}\b(?:is|are)\s+not\s+(?:accepted|eligible|considered|supported)", re.I)),
]

# "We do not sponsor visas, but OPT candidates are welcome" is a no to H-1B and
# a yes to someone on OPT today. Read as a flat no, it hid exactly the jobs a
# new graduate on OPT can take.
_OPT_WELCOME = re.compile(
    _F1 + r"[^.]{0,40}\b(?:welcome|accepted|eligible|considered|encouraged)|"
    r"(?:open to|welcome|accept\w*|consider\w*)[^.]{0,30}" + _F1, re.I)

# A visa word in the same sentence, so "we sponsor community hackathons" is not
# read as an offer.
_VISA_WORD = re.compile(
    r"\b(?:visa|h-?1b|immigration|work authori[sz]ation|green card|e-?3|tn\b|"
    r"employment authori[sz]ation|work permit)|sponsor(?:ship)?\s+(?:for\s+)?"
    r"(?:this|the)\s+(?:role|position)", re.I)

# Any negation near the sponsorship words. Checked before a positive is
# accepted: "we do not support H-1B transfers" matched the transfer branch.
_NEGATED = re.compile(
    r"\b(?:not|no|never|unable|cannot|can't|won't|don't|doesn't|isn't|aren't)\b"
    r"\W+(?:\w+\W+){0,5}?(?:sponsor\w*|h-?1b|transfer\w*|cap-?exempt|support\w*|offer\w*)",
    re.I)

_AFFIRMATIVE = [
    ("sponsors", re.compile(
        r"(?:we|will|do) (?:are able to |can )?sponsor(?=.*" + _VISA_WORD.pattern + r")|"
        r"(?:visa |work |h-?1b |immigration )sponsorship (?:is )?(?:available|offered|provided)|"
        r"(?:able|happy|willing) to (?:offer|provide|support).{0,40}sponsorship|"
        r"h-?1b (?:sponsorship|transfer)s?|"
        r"we support (?:visa|work) sponsorship", re.I)),
    # A question mark means somebody is asking, not stating.
    ("cap_exempt", re.compile(r"cap-?exempt(?![^.]*\?)", re.I)),
]


@dataclass(frozen=True)
class TextVerdict:
    # says_yes | says_no | no_sponsor_opt_ok | rejects_opt | requires_citizenship
    # | requires_clearance | silent
    verdict: str
    pattern: str | None
    evidence: str | None    # the matched sentence, verbatim, for the UI
    positive_evidence: str | None = None   # set when signals are mixed


def sponsorship_text_verdict(sentence_list: list[str]) -> TextVerdict:
    """Read a description for what it says about sponsorship.

    Affirmative and negative are both collected. When both appear, negative
    wins but both sentences are kept so the page can show "Mixed signals" and
    let a human decide. Real postings do carry a boilerplate no-sponsorship
    footer under a role-specific yes.
    """
    positive: tuple[str, str] | None = None
    negative: tuple[str, str, str] | None = None
    opt_ok: str | None = None

    for sentence in sentence_list:
        refuses_opt = any(rx.search(sentence) for _, rx in _REJECTS_OPT)
        if opt_ok is None and not refuses_opt and _OPT_WELCOME.search(sentence):
            opt_ok = sentence
        if positive is None and not refuses_opt:
            for name, rx in _AFFIRMATIVE:
                if not rx.search(sentence):
                    continue
                # A sentence that negates the sponsorship words is not an offer.
                if _NEGATED.search(sentence):
                    continue
                positive = (name, sentence)
                break
        if negative is None:
            for verdict, group in (
                ("requires_citizenship", _CITIZENSHIP),
                ("requires_clearance", _CLEARANCE),
                ("rejects_opt", _REJECTS_OPT),
                ("says_no", _NO_SPONSOR),
            ):
                # A sentence saying a clearance is NOT required is a reason to
                # keep the posting, so the polarity is read before the verdict.
                if verdict == "requires_clearance" and _CLEARANCE_NOT.search(sentence):
                    continue
                for name, rx in group:
                    if rx.search(sentence):
                        negative = (verdict, name, sentence)
                        break
                if negative:
                    break

    if negative:
        verdict = negative[0]
        if verdict == "says_no" and opt_ok:
            verdict = "no_sponsor_opt_ok"
        return TextVerdict(verdict, negative[1], negative[2],
                           positive_evidence=(positive[1] if positive else opt_ok))
    if positive:
        return TextVerdict("says_yes", positive[0], positive[1])
    return TextVerdict("silent", None, None)


# ---- Years of experience ---- #

# E-Verify participation, which a STEM OPT employer must have. No bulk list of
# participants is published (only USCIS's search tool), so the posting's own
# words are the evidence. "Not enrolled in E-Verify" is a no, not a yes.
_EVERIFY = re.compile(r"\be-?verify\b", re.I)
_EVERIFY_NOT = re.compile(
    r"\b(?:not|no|never|doesn't|don't|does not|do not)\b\W+(?:\w+\W+){0,4}?e-?verify", re.I)


def mentions_everify(sentence_list: list[str]) -> bool:
    for sentence in sentence_list:
        if _EVERIFY.search(sentence) and not _EVERIFY_NOT.search(sentence):
            return True
    return False



_YEARS = re.compile(r"(\d{1,2})\s*\+?\s*(?:-\s*(\d{1,2})\s*)?(?:years?|yrs?)", re.I)


def min_years_required(text: str) -> int | None:
    """Lowest "N years" mentioned near the word experience.

    The minimum, not the maximum: a posting saying "3+ years of SQL, 5+ years
    preferred" is a three-year role. Matches far from "experience" are ignored,
    which keeps "the last 10 years of transaction data" out of the result.
    """
    best: int | None = None
    low = text.lower()
    for m in _YEARS.finditer(low):
        window = low[max(0, m.start() - 80): m.end() + 80]
        if "experience" not in window:
            continue
        if re.search(r"years? of (education|schooling)", window):
            continue
        value = int(m.group(1))
        if value > 20:
            continue
        best = value if best is None else min(best, value)
    return best


# ---- Skills ---- #


@dataclass(frozen=True)
class Skill:
    canonical: str
    pattern: re.Pattern[str]
    weight: int
    fields: frozenset[str] = frozenset()     # empty: counts in every field


@lru_cache(maxsize=1)
def skills() -> tuple[Skill, ...]:
    out: list[Skill] = []
    with config.SKILLS_CSV.open(newline="", encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            aliases = [a.strip() for a in row["aliases"].split("|") if a.strip()]
            # Word boundaries fail on tokens ending in punctuation like "c++"
            # or containing "/" like "a/b test", so escape and bound manually.
            parts = [rf"(?<![a-z0-9]){re.escape(a)}(?![a-z0-9])" for a in aliases]
            out.append(Skill(
                canonical=row["canonical"].strip(),
                pattern=re.compile("|".join(parts), re.I),
                weight=int(row["weight"]),
                fields=frozenset(f.strip() for f in (row.get("fields") or "").split("|") if f.strip()),
            ))
    return tuple(out)


def match_skills(text: str, field: str | None = None) -> tuple[list[str], int]:
    """Return (matched canonical names, summed weight).

    With a field, only the skills that count in it: a mechanical engineering
    posting that mentions Excel should not score as if it were about Tableau.
    Without one, every skill counts, as before fields existed.
    """
    matched: list[str] = []
    total = 0
    for skill in skills():
        if field and skill.fields and field not in skill.fields:
            continue
        if skill.pattern.search(text):
            matched.append(skill.canonical)
            total += skill.weight
    return matched, total
