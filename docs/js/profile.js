/* The reader's profile, and what it means for which jobs they see.

   Everything here stays in the reader's browser. The server publishes the
   same neutral data for everybody, with each job's requirements as labels;
   this file decides, from the reader's own answer to "do you need visa
   sponsorship?", which of those labels make a job not worth their time.
   Nothing is ever silently removed: every hidden job is counted, with the
   reason, and one click shows it.

   Pure apart from load/save, which take the storage to use. Loaded as a plain
   script (window.JobProfile) and as a CommonJS module for the Node tests. */
(function (root) {
  "use strict";

  const KEY = "jobradar.profile.v1";

  const SPONSORSHIP = [
    ["citizen", "No, I'm a US citizen or green card holder"],
    ["f1", "Yes, I'm an international student (F-1, OPT or STEM OPT)"],
    ["other_visa", "Yes, another visa (H-1B transfer, TN, E-3, H-1B1)"],
  ];
  const F1_STAGES = [
    ["student", "Still studying (CPT or pre-completion OPT)"],
    ["opt", "On OPT, or applying for it"],
    ["stem_opt", "On the STEM OPT extension"],
  ];
  const KINDS = [
    ["full-time", "Full-time"],
    ["new-grad", "New-grad programs"],
    ["internship", "Internships"],
    ["co-op", "Co-ops"],
  ];
  const DEGREES = [["bachelors", "Bachelor's"], ["masters", "Master's"], ["phd", "PhD"], ["other", "Other"]];

  /* What each requirement means, in the words the page uses. */
  const REQUIREMENT_LABELS = {
    requires_citizenship: "US citizens only",
    requires_clearance: "Security clearance required",
    rejects_opt: "Doesn't accept OPT/CPT",
    says_no: "Won't sponsor a visa",
    no_sponsor_opt_ok: "No H-1B later · OPT welcome",
  };

  /* Requirements that rule a job out, by the reader's situation. A US citizen
     meets all of them except a clearance they may not hold, and that is theirs
     to judge, so nothing is hidden. Someone on F-1 cannot meet a citizenship
     or clearance requirement, and a refusal of OPT or of any sponsorship
     usually means "now or in the future", which includes them. "No H-1B, OPT
     welcome" is a job they can take today, so it stays, labelled. Someone on
     another visa needs the sponsorship itself, so OPT being welcome does not
     help them. */
  const HIDES = {
    citizen: [],
    f1: ["requires_citizenship", "requires_clearance", "rejects_opt", "says_no"],
    other_visa: ["requires_citizenship", "requires_clearance", "says_no", "no_sponsor_opt_ok"],
  };

  function defaults() {
    return {
      version: 1,
      sponsorship: null,
      f1Stage: null,
      fields: [],
      degree: null,
      gradDate: "",
      cities: [],
      remoteOk: true,
      kinds: KINDS.map(([k]) => k),
      skills: [],
      // Outreach, set on the Outreach tab rather than in onboarding: only the
      // people who get that far need it.
      school: "",
      schoolSlug: "",
      schoolDirectory: "",
      pitch: "",
    };
  }

  function normalize(p) {
    const d = defaults();
    if (!p || typeof p !== "object") return d;
    const out = Object.assign(defaults(), p);
    for (const k of ["fields", "cities", "kinds", "skills"]) {
      out[k] = Array.isArray(out[k]) ? out[k].map(String).filter(Boolean) : d[k];
    }
    if (!HIDES[out.sponsorship]) out.sponsorship = null;
    if (out.sponsorship !== "f1") out.f1Stage = null;
    out.remoteOk = out.remoteOk !== false;
    for (const k of ["school", "schoolSlug", "schoolDirectory", "pitch"]) {
      out[k] = typeof out[k] === "string" ? out[k].slice(0, 400) : "";
    }
    return out;
  }

  function load(storage) {
    try { return normalize(JSON.parse(storage.getItem(KEY) || "null")); }
    catch { return defaults(); }
  }

  function save(storage, p) {
    const clean = normalize(p);
    storage.setItem(KEY, JSON.stringify(clean));
    return clean;
  }

  /* Onboarding is done once the two answers the feed depends on are given. */
  function isComplete(p) {
    return !!(p && p.sponsorship && p.fields && p.fields.length);
  }

  /* Why this job is hidden from this reader, or null. */
  function hiddenReason(card, p) {
    const hides = HIDES[(p && p.sponsorship) || "f1"] || [];
    const hit = (card.requirements || []).find((r) => hides.includes(r));
    return hit ? REQUIREMENT_LABELS[hit] || hit : null;
  }

  /* The requirement labels to show on a visible card. */
  function requirementLabels(card) {
    return (card.requirements || []).map((r) => REQUIREMENT_LABELS[r] || r);
  }

  function wantsKind(card, p) {
    const kinds = (p && p.kinds && p.kinds.length) ? p.kinds : KINDS.map(([k]) => k);
    return kinds.includes(card.kind || "full-time");
  }

  /* One line describing the profile, for the rail. */
  function summary(p, fieldLabels) {
    if (!isComplete(p)) return "Not set up yet";
    const who = { citizen: "No sponsorship needed", f1: "F-1", other_visa: "Needs sponsorship" }[p.sponsorship];
    const fields = p.fields.map((f) => (fieldLabels && fieldLabels[f]) || f);
    const where = p.cities.length ? p.cities.join(", ") + (p.remoteOk ? ", or remote" : "")
                                  : p.remoteOk ? "anywhere in the US" : "on-site, anywhere in the US";
    return [who, fields.join(", "), where].join(" · ");
  }

  const api = {
    KEY, SPONSORSHIP, F1_STAGES, KINDS, DEGREES, REQUIREMENT_LABELS, HIDES,
    defaults, normalize, load, save, isComplete, hiddenReason, requirementLabels,
    wantsKind, summary,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.JobProfile = api;
})(typeof window !== "undefined" ? window : globalThis);
