"""Resume rules, each with a case that passes and a case that fails.

The negative cases are transcribed from things that actually happened. The
shipped 14 September resume fails three of these, and the first real tailored
variant tripped the number check three times on a regex bug.
"""

from __future__ import annotations

import copy

import pytest

from jobradar.resume.model import Bullet
from jobradar.resume.rules import _SPONSOR, check, fabrication_check


def _doc(**over):
    base = {
        "identity": {"name": "A", "phone": "1", "email": "a@b.c", "links": []},
        "summary": "Master's graduate with a Bachelor of Technology in Data Science.",
        "education": [{"id": "edu.x", "degree": "Bachelor of Technology in Data Science",
                       "school": "S", "location": "L", "grade": "1", "dates": "d",
                       "honors": ""}],
        "skills": [{"id": f"skl.{i}", "name": f"G{i}", "items": ["SQL"]} for i in range(5)],
        "experience": [{"id": "exp.a", "employer": "E", "title": "T", "location": "L",
                        "dates": "d", "bullets": [
                            {"id": "exp.a.b1", "text": "Engineered a pipeline saving 25 hours."}]}],
        "projects": [{"id": "proj.a", "name": "P", "role": "R", "dates": "d",
                      "bullet": {"id": "proj.a.b1", "text": "Trained a model with 91% accuracy."}}],
    }
    base.update(over)
    return base


# A person's own rules arrive from their master.yaml; these stand in for them.
HOUSE = {"never_add": ("Spark", "Apache Airflow", "Airflow"),
         "spellings": {"agro-ecological": "agroecological"}}


def _hard(doc, rule):
    return [f for f in check(doc, **HOUSE) if f.rule == rule and f.severity == "hard"]


def test_clean_document_has_no_hard_failures():
    assert not [f for f in check(_doc()) if f.severity == "hard"]


def test_btech_must_not_be_shortened():
    """The shipped resume reads "BTech in Data Science"."""
    doc = _doc()
    doc["education"][0]["degree"] = "BTech in Data Science"
    doc["summary"] = "Master's graduate."
    assert _hard(doc, "btech_never_shortened")


@pytest.mark.parametrize("text", ["A dash — here", "A range 2020–2021"])
def test_em_and_en_dashes_are_rejected(text):
    doc = _doc()
    doc["experience"][0]["bullets"][0]["text"] = text
    assert _hard(doc, "no_em_dash")


def test_repeated_opening_verb_is_rejected():
    """The shipped resume opens two bullets "Designed" and two "Built"."""
    doc = _doc()
    doc["projects"][0]["bullet"]["text"] = "Engineered another thing entirely."
    found = _hard(doc, "no_repeated_verb")
    assert found and "engineered" in found[0].message


def test_five_skill_groups_exactly():
    doc = _doc()
    doc["skills"] = doc["skills"][:4]
    assert _hard(doc, "five_skill_groups")


def test_never_add_list_is_enforced():
    doc = _doc()
    doc["skills"][0]["items"] = ["SQL", "Apache Airflow"]
    assert _hard(doc, "never_add")


def test_dbt_and_airbyte_are_allowed():
    """Only the person's own list refuses a tool."""
    doc = _doc()
    doc["skills"][0]["items"] = ["SQL", "dbt", "Airbyte"]
    assert not _hard(doc, "never_add")


def test_headed_is_rejected():
    doc = _doc()
    doc["experience"][0]["bullets"][0]["text"] = "Headed a data pipeline."
    assert _hard(doc, "no_headed")


def test_sponsorship_language_is_rejected_in_the_summary():
    doc = _doc(summary="Bachelor of Technology graduate seeking an opportunity, open to visa sponsorship.")
    assert _hard(doc, "no_sponsorship_language")


@pytest.mark.parametrize("bad,rule", [
    ("Built an agro-ecological model.", "spelling"),
    ("Built a data based recommendation.", "spelling"),
    ("Built Python based workflows.", "spelling"),
])
def test_spellings(bad, rule):
    doc = _doc()
    doc["experience"][0]["bullets"][0]["text"] = bad
    assert _hard(doc, rule)


def _sourced(text, metrics):
    src = Bullet(id="exp.a.b1", text="x", verb_class="", metrics=tuple(metrics), tools=())
    doc = _doc()
    doc["experience"][0]["bullets"][0] = {"id": "exp.a.b1", "text": text, "source": src}
    return doc


def test_a_number_not_in_the_source_bullet_is_rejected():
    doc = _sourced("Engineered a pipeline generating $500 monthly.", ["$20K"])
    assert [f for f in fabrication_check(doc) if f.rule == "no_invented_metric"]


def test_numbers_present_in_the_source_pass():
    doc = _sourced("Engineered a pipeline generating $20K monthly.", ["$20K"])
    assert not fabrication_check(doc)


@pytest.mark.parametrize("token", ["22K+", "75K+", "2000+", "$3.6M", "0.97", "12%"])
def test_magnitude_and_plus_survive_tokenisation(token):
    """A regex that stopped at K reported a fabricated "22K" against a source
    whose ledger said "22K+". Three false positives on the first real variant."""
    doc = _sourced(f"Engineered a pipeline over {token} records.", [token])
    assert not fabrication_check(doc)


def test_education_is_one_shared_grid():
    """Each education row used to be its own grid, so the columns sized to
    their own content and the schools and grades wandered between rows. The
    whole section is one grid now; these class names are what makes the
    columns share widths."""
    from jobradar.resume.html import build
    from jobradar.resume.model import default_document, load_master
    html = build(default_document(load_master()))
    assert html.count('class="edu-table"') == 1
    # Cells must be direct children of that one grid, not wrapped per row.
    assert '<div class="entry edu">' not in html
    assert html.count('class="deg"') == html.count('class="gpa"') == 2


def test_certifications_render_with_their_dates():
    from jobradar.resume.html import build
    from jobradar.resume.model import default_document, load_master
    doc = default_document(load_master())
    assert doc["certifications"], "master carries no certifications"
    html = build(doc)
    for cert in doc["certifications"]:
        assert cert["name"] in html
        assert cert["dates"] in html
    # One flex row per certification, not one grid for the section. A grid put
    # every name in one column and every date in another, and extraction then
    # returned four names followed by four dates instead of pairing them.
    assert 'class="cert-table"' not in html
    assert html.count('entry-head cert') == len(doc["certifications"])


def test_portfolio_link_is_present():
    from jobradar.resume.html import build
    from jobradar.resume.model import default_document, load_master
    assert "alliajagbe.github.io" in build(default_document(load_master()))


def test_spacing_forms_a_hierarchy():
    """Section gap > entry gap > bullet gap. The gap between sections is the
    document's main structural signal, so it has to be the largest space on the
    page; bullets inside one role are a single block and sit tightest."""
    from jobradar.resume.html import tokens
    t = tokens()
    assert t["section_gap_em"] > t["entry_gap_em"] > t["bullet_gap_em"]
    assert t["section_gap_em"] >= 2.5 * t["entry_gap_em"]


def test_entry_gap_token_actually_changes_the_layout():
    """It once did not. `.entry { margin-bottom }` collapsed against a
    hard-coded `.entry + .entry { margin-top }`, so the token was inert and a
    sweep over it reported identical heights at every value."""
    from jobradar.resume.html import build
    from jobradar.resume.model import default_document, load_master
    doc = default_document(load_master())
    tight = build(doc, overrides={"entry_gap_em": 0.10})
    loose = build(doc, overrides={"entry_gap_em": 0.60})
    assert "--entry-gap:0.1em" in tight
    assert "--entry-gap:0.6em" in loose


def test_page_budget_is_below_the_raw_page_height():
    """Chromium paginates earlier than the measured document height suggests.
    Found by bisection: a variant measuring 1055px printed on two pages, 1049px
    printed on one. Three resumes were declared to fit and came out two pages
    before this budget existed."""
    from jobradar.resume.measure import PAGE_BUDGET, PAGE_PX, PRINT_SLACK
    assert PAGE_BUDGET == PAGE_PX - PRINT_SLACK
    assert PAGE_BUDGET <= 1049, "budget must sit under the observed crossover"


def test_cover_letter_shares_the_resume_theme():
    """Not a second theme. A candidate who turns up with two documents in two
    typefaces looks like two people."""
    from jobradar.resume.cover import build
    from jobradar.resume.html import tokens
    from jobradar.resume.model import load_master
    master = load_master()
    html = build(master.identity, {"company": "X", "role": "Y",
                                   "paragraphs": ["one", "two"]})
    t = tokens()
    assert "CMU Serif" in html
    assert f"--body:{t['body_pt']}pt" in html
    assert f"--margin:{t['margin_in']}in" in html
    # The signature must NOT reuse .name, which is the centred 18pt document
    # header and rendered as a second giant title halfway down the page.
    assert 'class="signature"' in html
    assert html.count('class="name"') == 1


def test_cover_letter_carries_the_same_contact_line():
    from jobradar.resume.cover import build
    from jobradar.resume.model import load_master
    master = load_master()
    html = build(master.identity, {"company": "X", "role": "Y", "paragraphs": ["a"]})
    assert master.identity["email"] in html
    for link in master.identity["links"]:
        assert link["label"] in html


# --- the Ads & Sponsorships false positive ------------------------------------
# The rule keeps the owner's immigration status out of her own documents. A bare
# \bsponsor\w* also matched the ordinary commercial word and blocked a letter
# for a team literally named "Ads & Sponsorships", where every use of the word
# was the business unit. Both directions are pinned, because loosening this rule is
# exactly the kind of change that quietly stops catching the real thing.

@pytest.mark.parametrize("text", [
    "I would require sponsorship to work in the United States",
    "I need visa sponsorship",
    "sponsorship now or in the future",
    "Are you able to sponsor me?",
    "my work authorization is current",
    "I am currently on OPT",
    "eligible for H-1B",
    "my visa status",
    "sponsorship is required for this role",
    "seeking a role in analytics",
])
def test_immigration_language_is_still_caught(text):
    assert _SPONSOR.search(text), f"{text!r} must be refused"


@pytest.mark.parametrize("text", [
    "the Ads & Sponsorships team",
    "in-game advertising and sponsorships inventory",
    "reporting for all custom sponsorship inventory across our titles",
    "brand sponsorships and partnerships",
    "Advertising & Sponsorships Insights & Innovations",
])
def test_commercial_sponsorship_is_not_immigration_language(text):
    assert not _SPONSOR.search(text), f"{text!r} is a business unit, not a visa"


# ---- interests ----
#
# Added 16 Oct 2026, because the alum referring the owner into a bank said that
# team reads one. It is the only section on the page that is pure rapport, which
# makes it the easiest place to put something untrue into her voice, so it is
# selected from a master pool exactly like skills rather than written free-hand.

def test_interests_are_covered_by_the_text_rules():
    """Interests reach the page like everything else, so the never-add list and
    the dash rules have to see them. They were invisible to `check` until
    `_all_text` learned about them."""
    doc = _doc(interests=["Chess", "A dash — here"])
    assert [f for f in check(doc) if f.rule == "no_em_dash" and f.slot == "interests"]

    doc = _doc(interests=["Chess", "Spark"])
    assert _hard(doc, "never_add")


def test_a_document_without_interests_is_still_clean():
    """The section is optional and absent by default: most applications have no
    reason for it, and it costs a heading plus a line of page budget."""
    assert not [f for f in check(_doc()) if f.severity == "hard"]
    assert not [f for f in check(_doc(interests=[])) if f.severity == "hard"]


def test_interests_must_come_from_the_master_pool():
    """The whole point. A variant may select and reorder; inventing an interest
    puts a claim about the owner on the page that she never made."""
    from jobradar.resume.model import Master, _interests

    master = Master(raw={"interests": ["Soccer", "Chess"]})
    assert _interests(master, {"interests": ["Chess", "Soccer"]}) == ["Chess", "Soccer"]
    assert _interests(master, {}) == []

    with pytest.raises(Exception) as exc:
        _interests(master, {"interests": ["Chess", "Competitive freediving"]})
    assert "Competitive freediving" in str(exc.value)


def test_interests_render_as_one_line_in_the_page():
    from jobradar.resume import html as H

    page = H.build(_doc(interests=["Soccer", "Chess"]))
    assert 'data-slot="interests" data-max-lines="1"' in page
    assert "Soccer, Chess" in page
    assert "<h2>Interests</h2>" in page
    # Absent entirely when unselected, rather than an empty heading.
    assert "<h2>Interests</h2>" not in H.build(_doc())


def test_with_no_house_rules_nothing_is_forbidden():
    """The public code forbids no tool by itself: the list is personal."""
    doc = _doc()
    doc["skills"][0]["items"] = ["SQL", "Spark"]
    assert not [f for f in check(doc) if f.rule == "never_add"]


def test_house_rules_come_from_the_master():
    from jobradar.resume.rules import house_rules
    assert house_rules({"never_add": ["Spark"], "spellings": {"a b": "a-b"}}) == \
        {"never_add": ("Spark",), "spellings": {"a b": "a-b"}}
    assert house_rules(None) == {"never_add": (), "spellings": {}}


def test_the_site_typesets_in_the_same_theme():
    """docs/resume/ is the public page's copy of the theme. It must stay the
    pipeline's own, or a resume tailored on the page looks like someone else's."""
    from pathlib import Path
    root = Path(__file__).resolve().parent.parent
    for name in ("resume.css", "tokens.json"):
        assert (root / "docs/resume" / name).read_bytes() == \
            (root / "jobradar/resume/theme" / name).read_bytes(), name
    import json
    tokens = json.loads((root / "docs/resume/tokens.json").read_text())
    for f in tokens["font_files"].values():
        assert (root / "docs/resume/fonts" / f).exists(), f
    assert "SIL Open Font License" in (root / "docs/resume/fonts/OFL.txt").read_text()
    # Nothing personal in the public theme: the droppable roles moved to master.yaml.
    assert not [s for s in tokens["fit_steps"] if s["kind"] in ("drop_bullet", "drop_role")]
