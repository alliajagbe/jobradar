/* Outreach for any school: slugs, peer titles, and the drafting prompt.
   Run: node --test tests/ */
const test = require("node:test");
const assert = require("node:assert");
const O = require("../docs/js/outreach.js");

test("a school's LinkedIn slug comes from its page address or the slug itself", () => {
  assert.strictEqual(O.schoolSlug("https://www.linkedin.com/school/example-state-university/"), "example-state-university");
  assert.strictEqual(O.schoolSlug("linkedin.com/school/Example-State/people/?x=1"), "example-state");
  assert.strictEqual(O.schoolSlug("example-state"), "example-state");
  assert.strictEqual(O.schoolSlug("Example State University"), "");
  assert.strictEqual(O.schoolSlug(""), "");
});

test("only web addresses are kept as links", () => {
  assert.strictEqual(O.safeUrl("https://alumni.example.edu/search"), "https://alumni.example.edu/search");
  assert.strictEqual(O.safeUrl("javascript:alert(1)"), "");
  assert.strictEqual(O.safeUrl("alumni.example.edu"), "");
});

test("peers are found by the reader's own fields", () => {
  assert.deepStrictEqual(O.peerTitles(["software"]), ["software engineer"]);
  assert.ok(O.peerTitles(["data", "ml"]).includes("machine learning engineer"));
  assert.ok(O.peerTitles(["data", "ml", "quant"]).length <= 4);
  assert.deepStrictEqual(O.peerTitles([]), []);
});

const me = { sponsorship: "f1", fields: ["software"], degree: "masters", gradDate: "2027-05",
             school: "Example State", pitch: "I built a compiler for a course project." };

test("the prompt carries the person, the hook, the reader, and the rules", () => {
  const p = O.draftPrompt({ person: "Jordan Avery", role: "Staff Engineer", org: "Acme", pool: "alumni",
                            hook: "their talk on build caching", channel: "email", roles: ["Software Engineer I"] },
                          me, { software: "Software engineering" });
  assert.match(p, /Jordan Avery, Staff Engineer at Acme, sent by email/);
  assert.match(p, /a fellow Example State graduate/);
  assert.match(p, /their talk on build caching/);
  assert.match(p, /master's student in Software engineering at Example State, graduating 2027-05/);
  assert.match(p, /I built a compiler/);
  assert.match(p, /Software Engineer I/);
  assert.match(p, /Under 120 words/);
  assert.match(p, /Do not bring up visa sponsorship/);
  assert.match(p, /subject line/);
});

test("without a hook it asks for one instead of writing something generic", () => {
  const p = O.draftPrompt({ org: "Acme", pool: "recruiter", channel: "linkedin" }, me, {});
  assert.match(p, /\[their name\]/);
  assert.match(p, /ask me for one real detail/);
  assert.match(p, /under 300 characters/);
  assert.ok(!/subject line/.test(p));
});

test("a citizen's prompt says nothing about visas; a blank profile leaves brackets", () => {
  assert.ok(!/visa/i.test(O.draftPrompt({ org: "Acme" }, { sponsorship: "citizen" }, {})));
  assert.match(O.draftPrompt({ org: "Acme" }, {}, {}), /About me: \[a line about you\]/);
});
