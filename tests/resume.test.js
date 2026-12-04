/* The browser port of the resume pipeline: reading the assistant's reply,
   the house rules, the gap check and the prompts. Layout is measured in a real
   browser; these feed check() the metrics a render would give.
   Run: node --test tests/ */
const test = require("node:test");
const assert = require("node:assert");
const R = require("../docs/js/resume.js");

const SOURCE = `Jordan Ellison
jordan.ellison@example.com | 555 010 0199
Data Analyst, Acme Corp, 2024 to 2026
- Built a churn model that cut cancellations 12% across 40K accounts
- Automated weekly reporting, saving 6 hours a week
Skills: SQL, Python, Tableau, dbt, Excel
Project: Transit delays; modelled 2M trips`;

const reply = (over = {}) => "Here you go:\n```json\n" + JSON.stringify(Object.assign({
  identity: { name: "Jordan Ellison", phone: "555 010 0199", email: "jordan.ellison@example.com", links: [] },
  summary: "Data analyst who builds churn models and automates reporting.",
  education: [{ degree: "BS Statistics", school: "Example State", location: "OH", grade: "3.8/4.0", dates: "2024", honors: "" }],
  skills: ["Languages", "Analytics", "Visualization", "Modeling", "Tools"].map((n, i) => ({ name: n, items: [["SQL", "Python"], ["dbt"], ["Tableau"], ["Excel"], ["SQL"]][i] })),
  experience: [{ employer: "Acme Corp", title: "Data Analyst", location: "Remote", dates: "2024 to 2026",
                 bullets: ["Engineered a churn model that cut cancellations 12% across 40K accounts.",
                           "Automated weekly reporting, saving 6 hours a week."] }],
  projects: [{ name: "Transit delays", role: "Analyst", dates: "2025", bullet: "Modelled 2M trips to find delay hot spots." }],
  notes: ["The posting asks for Looker; your resume does not show it."],
}, over)) + "\n```\nGood luck!";

const doc = (over) => R.toDoc(R.extractJson(reply(over)));
const hard = (d, metrics) => R.check(d, metrics || null, SOURCE).filter((f) => f.severity === "hard").map((f) => f.rule);

test("the assistant's reply is read, fences and chatter and all", () => {
  const d = doc();
  assert.strictEqual(d.identity.name, "Jordan Ellison");
  assert.deepStrictEqual(d.experience[0].bullets.map((b) => b.id), ["exp.1.b1", "exp.1.b2"]);
  assert.strictEqual(d.projects[0].bullets[0].id, "proj.1.b1");
  assert.deepStrictEqual(d.notes, ["The posting asks for Looker; your resume does not show it."]);
  assert.strictEqual(R.toDoc(R.extractJson("not json")), null);
  assert.strictEqual(R.toLetter(R.extractJson(reply())), null, "a resume is not a letter");
});

test("a faithful, clean resume has no hard findings", () => {
  const metrics = { slots: { summary: { lines: 3, last_frac: 0.8 }, "exp.1.b1": { lines: 2, last_frac: 0.6 } }, lefts: [10, 20], fits: true, bottom: 900 };
  assert.deepStrictEqual(hard(doc(), metrics), []);
});

test("the layout rules: three-line summary, two-line bullets, one page", () => {
  const metrics = { slots: { summary: { lines: 4, last_frac: 0.5 }, "exp.1.b1": { lines: 3, last_frac: 0.2 } }, lefts: [1, 2, 3], fits: false, bottom: 1100 };
  const rules = hard(doc(), metrics);
  for (const r of ["summary_three_lines", "bullet_max_two_lines", "indent_levels", "one_page"]) assert.ok(rules.includes(r), r);
  assert.ok(R.check(doc(), metrics, SOURCE).some((f) => f.rule === "stub_line"));
});

test("the text rules: dashes, 'headed', sponsorship talk, repeated verbs", () => {
  const d = doc({
    summary: "Analyst seeking an opportunity — open to visa sponsorship.",
    experience: [{ employer: "Acme Corp", title: "Data Analyst", dates: "2024", bullets: [
      "Headed a churn model that cut cancellations 12%.", "Headed weekly reporting, saving 6 hours a week."] }],
  });
  const rules = hard(d);
  for (const r of ["no_em_dash", "no_sponsorship_language", "no_headed", "no_repeated_verb"]) assert.ok(rules.includes(r), r);
});

test("nothing invented: numbers and skills must be on the reader's resume", () => {
  const d = doc({
    experience: [{ employer: "Acme Corp", title: "Data Analyst", dates: "2024", bullets: ["Engineered a churn model that cut cancellations 35%."] }],
  });
  d.skills[0].items.push("Looker");
  const f = R.check(d, null, SOURCE);
  assert.ok(f.some((x) => x.rule === "no_invented_metric" && /35%/.test(x.message)));
  assert.ok(f.some((x) => x.rule === "skill_not_on_resume" && /Looker/.test(x.message)));
  // Numbers the resume has are fine, written either way.
  assert.ok(!R.check(doc(), null, SOURCE).some((x) => x.rule === "no_invented_metric"));
});

test("the house shape: five one-word skill groups, one bullet per project", () => {
  const d = doc({ skills: [{ name: "Data Tools", items: ["SQL"] }], projects: [{ name: "P", bullets: ["Modelled 2M trips.", "Built more."] }] });
  const f = R.check(d, null, SOURCE);
  assert.ok(f.some((x) => x.rule === "five_skill_groups"));
  assert.ok(f.some((x) => x.rule === "single_word_group"));
  assert.ok(f.some((x) => x.rule === "one_bullet_per_project" && x.severity === "hard"));
});

test("a cover letter: four warm paragraphs, nothing invented, nothing left in brackets", () => {
  const letter = R.toLetter(R.extractJson(JSON.stringify({ paragraphs: [
    "I am applying for the Data Analyst role at Acme.",
    "Your 2025 report on rider growth of 18% caught my eye.",
    "I cut cancellations 12% and saved 6 hours a week at my last job, and grew revenue 50%.",
    "Your value of [their values] matters to me."] })));
  const rules = R.checkLetter(letter, SOURCE, "Acme's riders grew 18% in 2025.").map((f) => f.rule + ":" + f.message);
  assert.ok(rules.some((r) => r.startsWith("no_invented_metric") && /50%/.test(r)));
  assert.ok(!rules.some((r) => /18%|12%/.test(r)), "figures from the resume or the posting are fine");
  assert.ok(rules.some((r) => r.startsWith("fill_in")));
  assert.strictEqual(letter.salutation, "Dear Hiring Team,");
});

test("the gap check: what the posting asks for, against the resume", () => {
  const jd = "We use SQL and Looker daily. Looker dashboards. Experience with Looker and Python. Snowflake Snowflake Snowflake.";
  const g = R.gap(SOURCE, jd, ["SQL", "Python", "Looker", "Spark"], "Acme");
  assert.deepStrictEqual(g.have.map((x) => x[0]).sort(), ["Python", "SQL"]);
  assert.deepStrictEqual(g.missing.map((x) => x[0]), ["Looker", "Snowflake"]);
});

test("the prompts carry the house rules, the resume and the job, and nobody's personal details", () => {
  const job = { title: "Data Analyst", company: "Acme" };
  const p = R.tailorPrompt({ resume: SOURCE, jd: "We use SQL.", job, g: R.gap(SOURCE, "SQL SQL Looker Looker Looker", ["SQL", "Looker"], "Acme") });
  for (const want of [/exactly 3 lines/, /exactly five groups, each named with one word/, /at most 2 lines/, /same verb/,
                      /No em or en dashes/, /Never 'headed'/, /never add/i, /Reply with JSON only/, /Jordan Ellison/, /We use SQL/,
                      /Do not add them; list them in notes: Looker/]) {
    assert.match(p, want);
  }
  const c = R.coverPrompt({ resume: SOURCE, jd: "We use SQL.", job });
  for (const want of [/four paragraphs, about 400 words/, /Specific company research/, /Do not repeat the resume's metrics/,
                      /stated values/, /strip every word doing no work/i, /No em or en dashes/]) {
    assert.match(c, want);
  }
  // The maintainer's own rules (never_add, spellings, fit_drops) live in a private
  // file and never reach a reader's prompt.
  assert.ok(!/never_add|spellings|fit_drops/.test(p + c));
});

test("the page is the house template: slots to measure, one unbroken contact line", () => {
  const html = R.buildResume(doc(), { font_stack: "'CMU Serif', serif", body_pt: 9.2, name_pt: 18, section_pt: 10.4, margin_in: 0.45,
    leading: 1.06, indent_in: 0.16, section_gap_em: 0.85, entry_gap_em: 0.26, bullet_gap_em: 0.07, font_files: { "400normal": "cmunrm.ttf" } },
    "body{}", "https://example.github.io/jobradar/resume/", "JordanEllisonAcmeDataAnalystResume");
  assert.match(html, /<title>JordanEllisonAcmeDataAnalystResume<\/title>/);
  assert.match(html, /data-slot="summary" data-max-lines="3"/);
  assert.match(html, /data-slot="exp\.1\.b2" data-max-lines="2"/);
  assert.match(html, /<div class="contact" data-slot="contact" data-max-lines="1">555 010 0199 \| jordan\.ellison@example\.com<\/div>/);
  assert.match(html, /url\(https:\/\/example\.github\.io\/jobradar\/resume\/fonts\/cmunrm\.ttf\)/);
  assert.match(html, /<strong>3\.8<\/strong>\/4\.0/);
  assert.ok(!/<script/i.test(R.buildResume(doc({ summary: "<script>alert(1)</script>" }), { font_files: {} }, "", "", "")),
            "the assistant's text is escaped, never run");
  assert.strictEqual(R.fileStem("Jordan Ellison", { company: "Acme Corp", title: "Data Analyst II" }, "Resume"), "JordanEllisonAcmeCorpDataAnalystIIResume");
});
