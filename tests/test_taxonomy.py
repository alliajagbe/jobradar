"""Gate tests.

These are the highest-value tests in the project: the gates decide what the tool
shows, and every failure mode here is silent. A title wrongly rejected simply
never appears, and you would not notice for weeks.
"""

from __future__ import annotations

import pytest

from jobradar.normalize import sentences, title_norm
from jobradar.taxonomy import (
    fields, job_kind, min_years_required, seniority_reject, sponsorship_text_verdict,
    title_tier,
)


@pytest.mark.parametrize("title,tier", [
    ("Data Analyst", "A"),
    ("Business Analyst", "A"),
    ("Data Analyst, Growth", "A"),
    ("Analytics Engineer", "A"),
    ("Business Intelligence Analyst", "A"),
    ("Data Scientist, Safeguards", "A"),
    ("Data Scientist, Core Data - PhD", "A"),
    ("New Grad Rotational Analyst Program", "C"),
    ("Early Career Analytics Associate", "A-partial"),
    ("Risk Analyst", "B"),
    ("Financial Analyst", "B"),
    # Their own fields now, not a different profession: see test_title_field.
    ("Security Analyst", "A"),
    ("SOC Analyst", "A"),
    ("QA Analyst", "B"),
    # Not negative any more: a domain is not a different profession. A bare
    # "Credit Analyst" still fails the gate, but on having no analytics term at
    # all, which is a different and more honest reason.
    ("Credit Analyst", None),
    ("Account Executive", "N"),
    ("Software Engineer", "A"),
    ("Registered Nurse", None),
])
def test_title_tier(title, tier):
    assert title_tier(title_norm(title)).tier == tier


@pytest.mark.parametrize("title,term", [
    ("Senior Data Analyst", "senior"),
    ("Sr. Data Analyst", "sr"),
    ("Staff Data Scientist", "staff"),
    ("Principal Analyst", "principal"),
    ("Director of Analytics", "director"),
    ("Head of Data", "head of"),
    ("Engineering Manager", "manager"),
    ("Data Architect", "architect"),
    ("Lead Data Scientist", "lead"),
    ("Analytics Lead", "lead"),
    ("Software Engineering Lead", "lead"),
    ("Product Manager", "manager"),
])
def test_seniority_rejects(title, term):
    assert seniority_reject(title_norm(title)) == term


@pytest.mark.parametrize("title", [
    "Data Analyst",
    "Analyst II",
    "Business Analyst I",
    # The one that a naive \blead\b pattern silently destroys. This is an
    # entry-level marketing analytics role, not a leadership position.
    "Lead Generation Analyst",
    "Demand Generation Analyst",
    "Team Lead Support Specialist",
])
def test_seniority_keeps(title):
    assert seniority_reject(title_norm(title)) is None


@pytest.mark.parametrize("text,expected", [
    # THE most important assertion in this suite. Someone on OPT IS authorized
    # to work. If this ever starts returning says_no, the pipeline drops most
    # of its input and the page just looks empty.
    ("Applicants must be authorized to work in the United States.", "silent"),
    ("All applicants must be legally authorized to work in the US.", "silent"),
    ("Must be authorized to work in the U.S. for any employer.", "silent"),
    # Only the longer form disqualifies.
    ("Candidates must be authorized to work in the United States without "
     "sponsorship now or in the future.", "says_no"),
    ("You must be authorized to work in the U.S. without the need for sponsorship.",
     "says_no"),
    ("We are unable to sponsor or take over sponsorship of an employment visa.",
     "says_no"),
    ("This role is not eligible for visa sponsorship.", "says_no"),
    ("We are able to offer visa sponsorship for this role.", "says_yes"),
    ("H-1B sponsorship is available for exceptional candidates.", "says_yes"),
    ("This position requires U.S. citizenship.", "requires_citizenship"),
    ("Must be a US citizen due to federal contract requirements.", "requires_citizenship"),
    ("An active Secret clearance is required for this role.", "requires_clearance"),
    # A preference, not a bar. Dropping these loses good roles.
    ("Candidates with an active Secret clearance are strongly encouraged to apply.",
     "silent"),
    ("We offer competitive pay and great benefits.", "silent"),
])
def test_sponsorship_verdict(text, expected):
    assert sponsorship_text_verdict(sentences(text)).verdict == expected


def test_mixed_signals_keep_both_sides():
    text = ("We are able to offer visa sponsorship for this role. "
            "Applicants must be authorized to work without sponsorship now or in the future.")
    verdict = sponsorship_text_verdict(sentences(text))
    assert verdict.verdict == "says_no"          # negative wins
    assert verdict.positive_evidence is not None  # but the yes is preserved


@pytest.mark.parametrize("text,years", [
    ("3+ years of experience in analytics, 5+ years preferred", 3),
    ("Minimum 6 years of experience required", 6),
    ("0-2 years of experience", 0),
    # Not a requirement: a description of the data.
    ("We analyze the last 10 years of transaction data", None),
    ("No experience necessary", None),
])
def test_min_years(text, years):
    assert min_years_required(text) == years


@pytest.mark.parametrize("title,field", [
    # These were negative while the tool was for analytics alone: a different
    # profession wearing the word "analyst". They now belong to their own field,
    # and the point of the test is unchanged: none of them may land in "data".
    # A plain substring test put eight infosec roles in the analytics results.
    ("Security Operations Analyst", "security_it"),
    ("Security Operations Analyst - Weekend 4x10 Shift", "security_it"),
    ("Cyber Threat Analyst", "security_it"),
    ("Information Security Analyst II", "security_it"),
    ("QA Automation Analyst", "software"),
    ("Quality Assurance Analyst", "software"),
    ("Laboratory Analyst", "science"),
    ("Clinical Research Analyst", "science"),
    ("Software Engineer", "software"),
    ("Machine Learning Engineer", "ml"),
    ("Quantitative Researcher", "quant"),
    ("Firmware Engineer", "hardware"),
    ("Mechanical Engineer", "engineering"),
    ("Research Scientist", "science"),
    ("Associate Product Manager", "product"),
    ("Data Analyst", "data"),
    # Longest term wins: the specific phrase names the field.
    ("Business Systems Analyst", "data"),
    ("Embedded Software Engineer", "software"),
])
def test_title_field(title, field):
    assert title_tier(title_norm(title)).field == field, title


@pytest.mark.parametrize("title", [
    # Whole words only. As substrings, "ai engineer" and "it analyst" sit inside
    # these and would have pulled them into the feed.
    "Email Engineer",
    "Audit Analyst",
    "Account Executive",
    "Recruiter, Engineering",
    "Registered Nurse",
])
def test_titles_outside_stem_are_not_matched(title):
    assert title_tier(title_norm(title)).tier in (None, "N"), title


def test_plurals_still_match():
    assert title_tier(title_norm("Software Engineers")).field == "software"


@pytest.mark.parametrize("title,field", [
    ("New Grad Rotational Analyst Program", "data"),
    ("Early Career Program - Engineering", "engineering"),
    ("Campus Hire, Technology", "software"),
])
def test_new_grad_titles_take_their_field_from_their_words(title, field):
    m = title_tier(title_norm(title))
    assert (m.tier, m.field) == ("C", field)


def test_new_grad_marker_alone_is_not_enough():
    assert title_tier(title_norm("Rotational Program")).tier is None


@pytest.mark.parametrize("title", [
    "Associate Product Manager", "APM, Consumer", "Rotational Product Manager",
])
def test_entry_level_product_manager_is_not_senior(title):
    assert seniority_reject(title_norm(title)) is None


@pytest.mark.parametrize("title,kind", [
    ("Data Analyst Intern", "internship"),
    ("Software Engineering Internship, Summer 2027", "internship"),
    ("Summer Analyst", "internship"),
    ("Analytics Co-op", "co-op"),
    ("Co-op Intern, Mechanical", "co-op"),
    ("Software Engineer, New Grad", "new-grad"),
    ("Early Career Data Scientist", "new-grad"),
    ("Data Analyst", "full-time"),
    ("Internal Tools Engineer", "full-time"),     # "intern" is a word, not a prefix
])
def test_job_kind(title, kind):
    assert job_kind(title_norm(title)) == kind


@pytest.mark.parametrize("title", ["Data Analyst Intern", "Analytics Co-op"])
def test_internships_are_no_longer_rejected(title):
    # A student on CPT is looking for exactly these.
    assert seniority_reject(title_norm(title)) is None


def test_every_title_field_is_a_known_field():
    import csv
    from jobradar import config
    known = {f.id for f in fields()}
    with config.TITLES_CSV.open(newline="", encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            if row["tier"] in ("A", "B"):
                assert row["field"] in known, row



@pytest.mark.parametrize("title", [
    # A different INDUSTRY is not a different profession. The owner is industry
    # agnostic, so credit, claims, fraud and compliance analytics are analytics
    # jobs and must survive. Over-tightening the negative list is the easy way
    # to silently throw away most of the market.
    "Credit Risk Analyst",
    "Claims Operations Analyst",
    "Fraud Data Analyst",
    "Data Scientist - Fraud",
    "Data Analyst, Go-To-Market Sales Insights",
    "Data Analyst, Clinical Data Effectiveness",
    "Compliance Data Analyst",
])
def test_domain_analytics_roles_survive(title):
    assert title_tier(title_norm(title)).tier not in ("N", None), title


# --- clearance ----------------------------------------------------------------
# The owner asked for anything needing a clearance to be dropped. The old group caught
# "security clearance ... required" and "must hold ... clearance" and missed the
# commonest federal phrasing, "must be able to OBTAIN and maintain" one, which
# put a Veterans Affairs role in front of her.

@pytest.mark.parametrize("sentence", [
    "Must be able to obtain and maintain the required federal public trust clearance for this role.",
    "An active security clearance is required.",
    "Must possess a current Top Secret clearance.",
    "Candidates must hold a TS/SCI clearance with polygraph.",
    "Ability to obtain a security clearance.",
    "Applicants must be eligible for a public trust determination.",
    "A full-scope polygraph is required.",
    "US Government clearance is mandatory for this position.",
])
def test_a_posting_needing_a_clearance_is_refused(sentence):
    assert sponsorship_text_verdict(sentences(sentence)).verdict == "requires_clearance"


@pytest.mark.parametrize("sentence", [
    "No security clearance is required for this role.",
    "This position does not require a security clearance.",
    "Clearance is not required.",
    "Experience with data clearance workflows in retail inventory.",
])
def test_saying_a_clearance_is_not_needed_keeps_the_posting(sentence):
    """The opposite sentence is a reason to KEEP a job. A pattern that reads the
    word and not the polarity throws away exactly the roles the owner can take."""
    assert sponsorship_text_verdict(sentences(sentence)).verdict != "requires_clearance"


def test_the_work_authorization_rule_still_holds_with_clearance_added():
    """Load-bearing. The owner is authorized on OPT, and this sentence must never
    filter a posting out. Broadening a neighbouring pattern is exactly when it
    would silently start to."""
    v = sponsorship_text_verdict(sentences(
        "Applicants must be authorized to work in the United States."))
    assert v.verdict == "silent"


# --- sponsorship stated as a label -------------------------------------------
# The costliest miss in the tool: a role the owner cannot be hired for reaching the
# top of her feed. Structured postings write this with no verb at all, as a
# label and a value, and every pattern required a verb. "Visa sponsorship: Not
# available" read as silent, so a Recidiviz role scored 88, was ranked second
# overall, and had a resume built for it before she read the posting herself.

@pytest.mark.parametrize("sentence", [
    "Visa sponsorship: Not available",
    "Visa sponsorship: None",
    "Sponsorship: No",
    "Sponsorship - Not available",
    "Visa sponsorship: N/A",
    "Sponsorship available: No",
    "Sponsorship is not available for this role",
    "Work sponsorship: not offered",
])
def test_sponsorship_refused_as_a_label_is_still_a_refusal(sentence):
    assert sponsorship_text_verdict(sentences(sentence)).verdict == "says_no", sentence


@pytest.mark.parametrize("sentence", [
    "Visa sponsorship: Available",
    "Sponsorship: Yes",
    "Visa sponsorship is available for this role",
    "Sponsorship available for exceptional candidates",
])
def test_sponsorship_offered_as_a_label_is_not_a_refusal(sentence):
    """The label pattern reads the value, not just the word. Matching on
    "sponsorship" alone would throw away the roles that do sponsor."""
    assert sponsorship_text_verdict(sentences(sentence)).verdict != "says_no", sentence


def test_the_opt_rule_survives_the_label_pattern():
    """Load-bearing, again. The owner is authorized on OPT and this sentence must
    never filter a posting out."""
    assert sponsorship_text_verdict(sentences(
        "Applicants must be authorized to work in the United States."
    )).verdict == "silent"


# --- clearance stated as a label ---------------------------------------------
# The same label-and-value shape that hid "Visa sponsorship: Not available",
# found the same week on a posting reading "Required Clearance: Secret". Both
# patterns needed a verb or a specific word order; neither read a value.

@pytest.mark.parametrize("sentence", [
    "Required Clearance: Secret",
    "Clearance: Top Secret",
    "Clearance Required: TS/SCI",
    "Clearance Level: Public Trust",
    "Clearance: Confidential",
])
def test_clearance_named_as_a_label_is_a_refusal(sentence):
    assert sponsorship_text_verdict(sentences(sentence)).verdict == "requires_clearance", sentence


@pytest.mark.parametrize("sentence", [
    "Clearance: None",
    "Clearance: Not required",
    "No clearance required for this role",
])
def test_a_label_saying_no_clearance_keeps_the_posting(sentence):
    """Naming the LEVEL is what separates these. Matching the word "clearance"
    after a colon would discard roles that explicitly need none."""
    assert sponsorship_text_verdict(sentences(sentence)).verdict != "requires_clearance", sentence


# --- "U.S." broke the clearance match ----------------------------------------
# "Must be eligible to obtain and maintain a U.S. security clearance" read as
# silent for two compounding reasons: the pattern expected "able to obtain",
# not "eligible to obtain", and [^.]{0,60} stopped at the period inside "U.S."
# before it could reach the word clearance. A nuclear-fuel employer's new-grad
# role reached the owner's queue because of it.

@pytest.mark.parametrize("sentence", [
    "Must be eligible to obtain and maintain a U.S. security clearance.",
    "Must be able to obtain and maintain a U.S. security clearance.",
    "Must be eligible to obtain a public trust clearance.",
    "Candidates must be eligible to hold a U.S. Secret clearance.",
])
def test_eligibility_phrasing_and_dotted_abbreviations_are_caught(sentence):
    assert sponsorship_text_verdict(sentences(sentence)).verdict == "requires_clearance", sentence


def test_eligible_to_work_is_not_a_clearance():
    """The adjacent sentence that must still pass. The owner is authorized on OPT."""
    for s in ("Must be eligible to work in the United States.",
              "Applicants must be authorized to work in the United States."):
        assert sponsorship_text_verdict(sentences(s)).verdict == "silent", s


# ---- Visa language for a wider audience (F-1, OPT, green card) ---- #

def _verdict(text):
    return sponsorship_text_verdict(sentences(text))


@pytest.mark.parametrize("sentence", [
    "US Citizen or Green Card holder required.",
    "Green card holders only.",
    "Only U.S. citizens and permanent residents will be considered.",
    "Must have permanent work authorization in the US.",
    "Must be a U.S. citizen or permanent resident.",
])
def test_citizen_or_green_card_is_its_own_requirement(sentence):
    r = _verdict(sentence)
    assert (r.verdict, r.pattern) == ("requires_citizenship", "citizen_or_green_card")


def test_citizens_only_keeps_its_own_name():
    assert _verdict("Must be a U.S. citizen.").pattern == "citizenship"


def test_equal_opportunity_boilerplate_is_not_a_requirement():
    # Names citizens and permanent residents, but as people welcome to apply.
    assert _verdict(
        "All qualified applicants, including U.S. citizens, permanent residents "
        "and refugees, are encouraged to apply."
    ).verdict == "silent"


@pytest.mark.parametrize("sentence", [
    "We cannot hire candidates on F-1 OPT.",
    "Candidates requiring CPT or OPT will not be considered.",
    "We are unable to support STEM OPT extensions.",
])
def test_refusing_opt_is_not_the_same_as_refusing_h1b(sentence):
    assert _verdict(sentence).verdict == "rejects_opt"


@pytest.mark.parametrize("text", [
    "We do not sponsor visas, but OPT candidates are welcome.",
    "We do not sponsor visas. OPT candidates are welcome to apply.",
])
def test_no_h1b_but_opt_welcome_is_not_a_flat_no(text):
    r = _verdict(text)
    assert r.verdict == "no_sponsor_opt_ok"
    assert "OPT" in r.positive_evidence


def test_opt_is_a_word_not_a_prefix():
    assert _verdict("This is not an option for remote candidates.").verdict == "silent"


def test_eligible_without_employer_sponsorship_is_a_refusal():
    assert _verdict(
        "Must be eligible to work in the US without employer sponsorship."
    ).verdict == "says_no"


def test_refusing_h1b_transfers_is_a_refusal_not_an_offer():
    assert _verdict("We do not support H-1B transfers.").verdict == "says_no"


@pytest.mark.parametrize("sentence", [
    "We sponsor community hackathons.",
    "This role is cap-exempt? No.",
    # An application question is asked of every applicant, including at
    # employers that do sponsor, so it is not read either way.
    "Will you now or in the future require sponsorship for employment visa status?",
])
def test_not_offers_of_sponsorship(sentence):
    assert _verdict(sentence).verdict == "silent"


@pytest.mark.parametrize("sentence", [
    "We are able to offer visa sponsorship for this role.",
    "H-1B sponsorship available.",
    "We sponsor H-1B visas for qualified candidates.",
    "As a university we are a cap-exempt employer.",
])
def test_offers_of_sponsorship(sentence):
    assert _verdict(sentence).verdict == "says_yes"


def test_skills_count_only_in_their_fields():
    from jobradar.taxonomy import match_skills
    text = "SolidWorks, ANSYS, GD&T, Excel. Tableau a plus."
    matched, _ = match_skills(text, "engineering")
    assert "Tableau" not in matched and {"CAD", "FEA", "GD&T", "Excel"} <= set(matched)
    # Without a field every skill counts, as it did before fields existed.
    assert "Tableau" in match_skills(text)[0]


@pytest.mark.parametrize("text", ["Our R&D team.", "Go to the careers page.", "Swiftly."])
def test_short_skill_names_are_not_read_from_ordinary_words(text):
    from jobradar.taxonomy import match_skills
    assert match_skills(text)[0] == []


def test_every_skill_field_is_a_known_field():
    from jobradar.taxonomy import skills
    known = {f.id for f in fields()}
    for skill in skills():
        assert skill.fields <= known, skill.canonical


@pytest.mark.parametrize("title,tier,field", [
    # Whole-word matching must still read "-ing": these matched as substrings
    # before, and internship titles are written this way.
    ("Mechanical Engineering Intern", "A-partial", "engineering"),
    ("Software Engineering Intern", "A-partial", "software"),
    # An intern or co-op marker takes its field from the title's words.
    ("Data Science Intern", "C", "data"),
    ("Biology Co-op", "C", "science"),            # not "bi" for business intelligence
    ("Chemistry Lab Intern", "C", "science"),
    ("Summer Analyst, Investment Banking", "C", "quant"),
    # ...or from an adjacent title inside it, which names the field better.
    ("Risk Analyst Intern", "C", "quant"),
])
def test_internship_titles_find_their_field(title, tier, field):
    m = title_tier(title_norm(title))
    assert (m.tier, m.field) == (tier, field)


def test_an_internship_outside_stem_is_not_matched():
    assert title_tier(title_norm("Marketing Intern")).tier is None


@pytest.mark.parametrize("text,yes", [
    ("We participate in E-Verify.", True),
    ("Company X is an E-Verify employer.", True),
    ("This employer participates in Everify and will provide the SSA and DHS with information.", True),
    ("We do not participate in E-Verify.", False),
    ("We are not currently enrolled in E-Verify.", False),
    ("We verify your identity on day one.", False),
    ("", False),
])
def test_mentions_everify(text, yes):
    from jobradar import taxonomy
    from jobradar import normalize
    assert taxonomy.mentions_everify(normalize.sentences(text)) is yes


@pytest.mark.parametrize("raw,where", [
    ("Remote, Ontario", "foreign"),
    ("Remote, British Columbia", "foreign"),
    ("Montréal, Quebec", "foreign"),
    ("Ontario, CA", "us"),
    ("Ontario, Oregon", "us"),
])
def test_canadian_provinces(raw, where):
    from jobradar.normalize import _classify
    assert _classify(raw) == where
