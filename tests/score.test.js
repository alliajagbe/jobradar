/* docs/js/score.js against score.py's numbers, and the parts of browser
   scoring that only exist in the browser: the reader's skills and cities, and
   leaving sponsorship out for a reader who does not need it.
   Run: node --test tests/ */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), path = require("path");
const { scoreCard, roundHalfEven } = require("../docs/js/score.js");

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/score_cases.json")));
const NOW = Date.parse(fixture.now);
// The weights publish.py writes to data/skills.json, read from the seed.
const weights = {};
for (const line of fs.readFileSync(path.join(__dirname, "../seeds/skills.csv"), "utf8").split("\n").slice(1)) {
  const m = line.match(/^("[^"]*"|[^,]*),("[^"]*"|[^,]*),(\d+)/);
  if (m) weights[m[1].replace(/"/g, "")] = +m[3];
}
const PYTHON_PROFILE = { sponsorship: "f1", skills: [], cities: [] };

test("matches score.py on every fixture case", () => {
  fixture.cases.forEach(({ card, score }) => {
    assert.strictEqual(scoreCard(card, PYTHON_PROFILE, weights, NOW).score, score, JSON.stringify(card));
  });
});

test("rounds halves to even, as Python does", () => {
  assert.deepStrictEqual([0.5, 1.5, 2.5, 56.5, 66.5, 57.4, -0.5].map(roundHalfEven), [0, 2, 2, 56, 66, 57, -0]);
});

const card = {
  title_tier: "A", matched_skills: ["SQL", "Python", "Tableau"], locations: ["Raleigh, NC"],
  is_us: true, posted_at: fixture.now, sponsorship: { signal: "never_filed", detail: "" },
};

test("a citizen's score leaves sponsorship out and still reaches 100", () => {
  const r = scoreCard({ ...card, sponsorship: { signal: "strong" }, matched_skills: ["SQL", "Python", "Tableau", "Excel", "Looker", "Power BI"] },
                      { sponsorship: "citizen", cities: ["raleigh"] }, weights, NOW);
  assert.ok(!r.explain.some((row) => row.label === "Sponsorship"));
  assert.strictEqual(r.score, 100);
});

test("a weak sponsor costs a visa holder points and a citizen none", () => {
  const f1 = scoreCard(card, { sponsorship: "f1" }, weights, NOW).score;
  const citizen = scoreCard(card, { sponsorship: "citizen" }, weights, NOW).score;
  assert.ok(citizen > f1, citizen + " vs " + f1);
});

test("the reader's skills decide the skill points, and the rest are gaps", () => {
  const all = scoreCard(card, { sponsorship: "f1", skills: ["SQL", "Python", "Tableau"] }, weights, NOW);
  const some = scoreCard(card, { sponsorship: "f1", skills: ["sql"] }, weights, NOW);
  const skill = (r) => r.explain.find((row) => row.label === "Skills").points;
  assert.ok(skill(all) > skill(some));
  assert.deepStrictEqual(some.missing.sort(), ["Python", "Tableau"]);
  assert.match(some.explain.find((row) => row.label === "Skills").detail, /you have 1 of 3/);
});

test("a job in one of the reader's cities beats one elsewhere", () => {
  const p = { sponsorship: "f1", cities: ["Raleigh"] };
  const here = scoreCard(card, p, weights, NOW).score;
  const there = scoreCard({ ...card, locations: ["Austin, TX"] }, p, weights, NOW).score;
  assert.ok(here > there);
});

test("remote counts less for a reader who wants on-site work", () => {
  const remote = { ...card, is_remote: true };
  assert.ok(scoreCard(remote, { remoteOk: true }, weights, NOW).score
          > scoreCard(remote, { remoteOk: false }, weights, NOW).score);
});
