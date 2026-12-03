/* docs/js/profile.js: which jobs each reader sees. Run: node --test tests/ */
const test = require("node:test");
const assert = require("node:assert");
const P = require("../docs/js/profile.js");

const job = (requirements, kind = "full-time") => ({ requirements, kind });
const citizen = { sponsorship: "citizen" }, f1 = { sponsorship: "f1" }, visa = { sponsorship: "other_visa" };

test("a citizen sees every job, requirements and all", () => {
  for (const r of ["requires_citizenship", "requires_clearance", "says_no", "rejects_opt"]) {
    assert.strictEqual(P.hiddenReason(job([r]), citizen), null, r);
  }
});

test("someone on F-1 does not see jobs they cannot take", () => {
  assert.strictEqual(P.hiddenReason(job(["requires_citizenship"]), f1), "US citizens only");
  assert.strictEqual(P.hiddenReason(job(["requires_clearance"]), f1), "Security clearance required");
  assert.strictEqual(P.hiddenReason(job(["rejects_opt"]), f1), "Doesn't accept OPT/CPT");
  assert.strictEqual(P.hiddenReason(job(["says_no"]), f1), "Won't sponsor a visa");
});

test("'no H-1B, OPT welcome' is shown to F-1 and hidden from other visas", () => {
  assert.strictEqual(P.hiddenReason(job(["no_sponsor_opt_ok"]), f1), null);
  assert.ok(P.hiddenReason(job(["no_sponsor_opt_ok"]), visa));
});

test("refusing OPT does not matter to someone on another visa", () => {
  assert.strictEqual(P.hiddenReason(job(["rejects_opt"]), visa), null);
});

test("a job with no requirements is never hidden", () => {
  for (const p of [citizen, f1, visa, null]) assert.strictEqual(P.hiddenReason(job([]), p), null);
});

test("with no answer yet, the page errs on the side of a visa holder", () => {
  assert.ok(P.hiddenReason(job(["requires_citizenship"]), {}));
});

test("job kinds follow the profile, and a card without one is full-time", () => {
  const p = { kinds: ["internship"] };
  assert.ok(P.wantsKind(job([], "internship"), p));
  assert.ok(!P.wantsKind(job([], "full-time"), p));
  assert.ok(!P.wantsKind({}, p));
  assert.ok(P.wantsKind(job([], "co-op"), {}));
});

test("load survives junk and save normalizes", () => {
  const store = { v: null, getItem() { return this.v; }, setItem(k, v) { this.v = v; } };
  store.v = "{not json";
  assert.deepStrictEqual(P.load(store), P.defaults());
  const saved = P.save(store, { sponsorship: "citizen", f1Stage: "opt", fields: ["data", ""], kinds: "x" });
  assert.strictEqual(saved.f1Stage, null);            // only F-1 has a stage
  assert.deepStrictEqual(saved.fields, ["data"]);
  assert.deepStrictEqual(saved.kinds, P.defaults().kinds);
  assert.strictEqual(P.save(store, { sponsorship: "martian" }).sponsorship, null);
  assert.deepStrictEqual(P.load(store).sponsorship, null);
});

test("onboarding is complete once sponsorship and a field are chosen", () => {
  assert.ok(!P.isComplete(P.defaults()));
  assert.ok(!P.isComplete({ sponsorship: "f1", fields: [] }));
  assert.ok(P.isComplete({ sponsorship: "f1", fields: ["software"] }));
});

test("the summary reads as a sentence", () => {
  assert.strictEqual(
    P.summary({ sponsorship: "f1", fields: ["software"], cities: ["Austin"], remoteOk: true },
              { software: "Software engineering" }),
    "F-1 · Software engineering · Austin, or remote");
});
