/* Outreach for any school: the reader's school, the people who do the job
   they want, and a prompt to draft a first note with any AI assistant.

   Nothing here sends anything or calls a model. The prompt is text the reader
   copies into whichever assistant they use, so the page needs no API key and
   their contacts never leave the browser through it.

   Pure: no DOM, no storage. Loaded as a plain script (window.JobOutreach) and
   as a CommonJS module for the Node tests. */
(function (root) {
  "use strict";

  /* Who already does the job, by field: used to find peers at a company. */
  const PEER_TITLES = {
    ml: ["machine learning engineer", "data scientist"],
    quant: ["quantitative analyst", "quantitative researcher"],
    security_it: ["security engineer", "systems engineer"],
    hardware: ["hardware engineer", "electrical engineer"],
    software: ["software engineer"],
    data: ["data analyst", "business analyst", "data scientist"],
    science: ["scientist", "research associate"],
    product: ["product manager", "product designer"],
    engineering: ["mechanical engineer", "civil engineer", "industrial engineer"],
  };

  function peerTitles(fields) {
    const out = [];
    (fields || []).forEach((f) => (PEER_TITLES[f] || []).forEach((t) => { if (!out.includes(t)) out.push(t); }));
    return out.slice(0, 4);
  }
  const orTerms = (terms) => terms.join(" OR ");

  /* LinkedIn's school slug from a pasted school page address, or from a bare
     slug. "https://www.linkedin.com/school/wake-forest-university/" gives
     "wake-forest-university". */
  function schoolSlug(text) {
    const s = String(text || "").trim();
    const m = s.match(/linkedin\.com\/school\/([^/?#\s]+)/i);
    if (m) return decodeURIComponent(m[1]).toLowerCase();
    return /^[a-z0-9][a-z0-9-]{1,80}$/i.test(s) ? s.toLowerCase() : "";
  }

  /* Only an http(s) address is kept: a "javascript:" link would run when
     clicked. */
  function safeUrl(text) {
    const s = String(text || "").trim();
    return /^https?:\/\/[^\s]+$/i.test(s) ? s : "";
  }

  const POOL_WHO = {
    alumni: (school) => school ? `a fellow ${school} graduate` : "a graduate of my school",
    hiring: () => "the likely hiring manager for a role I am applying to",
    recruiter: () => "a recruiter at the company",
    capexempt: () => "a researcher whose work I have read",
    author: () => "the author of a paper I have read",
    other: () => "someone who does the job I want, at a company I want to work for",
  };

  /* A prompt that drafts one first message. `me` is the reader's profile;
     `fieldLabels` maps field ids to words. Anything unknown is left as a
     [bracket] for the reader, never guessed. */
  function draftPrompt(c, me, fieldLabels) {
    me = me || {};
    const school = (me.school || "").trim();
    const name = (c.person || "").trim() || "[their name]";
    const org = (c.org || "").trim() || "[the company]";
    const channel = c.channel === "linkedin" ? "a LinkedIn message (under 300 characters if it is a connection note)"
      : c.channel === "email" ? "email" : "email or LinkedIn";
    const fields = (me.fields || []).map((f) => (fieldLabels && fieldLabels[f]) || f).join(" and ");
    const degree = { bachelors: "bachelor's", masters: "master's", phd: "PhD", other: "" }[me.degree] || "";
    const grad = me.gradDate ? "graduating " + me.gradDate : "";
    const about = [
      [degree && degree + " student", fields && "in " + fields, school && "at " + school].filter(Boolean).join(" "),
      grad,
    ].filter(Boolean).join(", ");
    const lines = [
      `Help me write a short first message to ${name}${c.role ? ", " + c.role : ""} at ${org}, sent by ${channel}.`,
      "",
      `Who they are to me: ${(POOL_WHO[c.pool] || POOL_WHO.other)(school)}.`,
      c.hook ? `What I can mention: ${c.hook}` :
        "What I can mention: nothing specific yet. Before writing, ask me for one real detail about them or their work; do not write a generic note.",
      `About me: ${about || "[a line about you]"}.${me.pitch ? " " + me.pitch.trim() : ""}`,
    ];
    if (c.roles && c.roles.length) lines.push(`Roles there I am interested in: ${c.roles.slice(0, 3).join("; ")}.`);
    lines.push(
      "",
      "Rules:",
      "- Under 120 words, plain text, in my voice. No flattery and no summary of my resume.",
      "- Open with the specific thing above, so it is clear why I am writing to them and not anyone else.",
      "- One ask: a 15-minute conversation about their work or their team. Not a job, not a referral.",
      "- Do not invent anything about me or them. Where something is missing, leave a [bracket] for me to fill.",
    );
    if (me.sponsorship && me.sponsorship !== "citizen") {
      lines.push("- Do not bring up visa sponsorship in this first message. That comes later, once we are talking.");
    }
    if (c.channel !== "linkedin") lines.push("- If it is an email, start with a subject line of at most 8 words.");
    lines.push("", "Give me the message only, then one sentence on what you would change if they do not reply in a week.");
    return lines.join("\n");
  }

  const api = { PEER_TITLES, peerTitles, orTerms, schoolSlug, safeUrl, draftPrompt };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.JobOutreach = api;
})(typeof window !== "undefined" ? window : globalThis);
