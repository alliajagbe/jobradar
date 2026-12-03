/* The visa date arithmetic, at the edge of every window. Run: node --test tests/ */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), path = require("path");
const V = require("../docs/js/visa.js");

const RULES = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "docs", "data", "visa_rules.json"), "utf8"));

test("every rule names an official source and the day it was checked", () => {
  const official = /^https:\/\/(www\.)?(uscis\.gov|studyinthestates\.dhs\.gov|ice\.gov|dol\.gov|federalregister\.gov|ecfr\.gov)\//;
  for (const [k, r] of Object.entries(RULES.rules)) {
    assert.match(r.source, official, k);
    assert.match(r.reviewed, /^\d{4}-\d{2}-\d{2}$/, k);
    assert.ok(r.text && r.text.length > 20, k);
  }
  for (const s of RULES.h1b_seasons) assert.match(s.source, official);
});

test("OPT window: opens 90 days before the program end, closes 60 after", () => {
  const end = "2027-05-15";
  assert.strictEqual(V.optWindow(RULES, end, "", "2027-02-13").state, "upcoming");
  const open = V.optWindow(RULES, end, "", "2027-02-14");
  assert.strictEqual(open.opens, "2027-02-14");
  assert.strictEqual(open.state, "open");
  assert.strictEqual(V.optWindow(RULES, end, "", "2027-07-14").state, "open");
  assert.strictEqual(V.optWindow(RULES, end, "", "2027-07-14").days, 0, "last day");
  assert.strictEqual(V.optWindow(RULES, end, "", "2027-07-15").state, "closed");
});

test("OPT window: the 30 days after the DSO recommendation can close it sooner", () => {
  const w = V.optWindow(RULES, "2027-05-15", "2027-03-01", "2027-03-31");
  assert.strictEqual(w.closes, "2027-03-31");
  assert.strictEqual(w.state, "open");
  assert.strictEqual(V.optWindow(RULES, "2027-05-15", "2027-03-01", "2027-04-01").state, "closed");
  // A late recommendation does not stretch the 60-day limit.
  assert.strictEqual(V.optWindow(RULES, "2027-05-15", "2027-07-01", "2027-07-01").closes, "2027-07-14");
});

test("STEM OPT: window opens 90 days before the EAD ends; the extension is 24 months", () => {
  const w = V.stemWindow(RULES, "2028-06-30", "", "2028-04-01");
  assert.strictEqual(w.opens, "2028-04-01");
  assert.strictEqual(w.state, "open");
  assert.strictEqual(V.stemWindow(RULES, "2028-06-30", "", "2028-03-31").state, "upcoming");
  assert.strictEqual(V.stemWindow(RULES, "2028-06-30", "", "2028-07-01").state, "closed");
  assert.strictEqual(w.stemStart, "2028-07-01");
  assert.strictEqual(w.stemEnd, "2030-06-30");
  assert.strictEqual(V.stemWindow(RULES, "2028-06-30", "2028-04-10", "2028-04-10").closes, "2028-06-09");
});

test("unemployment: days without a logged job, from the OPT start", () => {
  // 10 days in, no job: 10 days used.
  let u = V.unemployment(RULES, "2027-06-01", "2028-05-31", [], false, "2027-06-10");
  assert.deepStrictEqual([u.used, u.limit, u.left], [10, 90, 80]);
  assert.strictEqual(u.runsOutOn, "2027-08-29");
  // A job from day 6, ongoing: 5 days used, employed today.
  u = V.unemployment(RULES, "2027-06-01", "2028-05-31", [{ start: "2027-06-06" }], false, "2027-06-10");
  assert.deepStrictEqual([u.used, u.employedToday], [5, true]);
  // A gap between two jobs counts.
  u = V.unemployment(RULES, "2027-06-01", "2028-05-31",
    [{ start: "2027-06-01", end: "2027-06-30" }, { start: "2027-07-11" }], false, "2027-08-01");
  assert.strictEqual(u.used, 10);
});

test("unemployment: the 91st day is over the OPT limit; STEM allows 150 in total", () => {
  let u = V.unemployment(RULES, "2027-06-01", "2028-05-31", [], false, "2027-08-29");
  assert.deepStrictEqual([u.used, u.over, u.left], [90, false, 0]);
  u = V.unemployment(RULES, "2027-06-01", "2028-05-31", [], false, "2027-08-30");
  assert.strictEqual(u.over, true);
  u = V.unemployment(RULES, "2027-06-01", "2030-05-31", [], true, "2027-08-30");
  assert.deepStrictEqual([u.used, u.limit, u.over], [91, 150, false]);
});

test("unemployment: nothing counts before OPT starts, or after it ends", () => {
  assert.strictEqual(V.unemployment(RULES, "2027-06-01", "", [], false, "2027-05-01").used, 0);
  assert.strictEqual(V.unemployment(RULES, "2027-06-01", "2027-06-05", [], false, "2027-12-01").used, 5);
});

test("unemployment: no last allowed day when the days outlast the OPT period", () => {
  const u = V.unemployment(RULES, "2027-06-01", "2027-07-01", [], false, "2027-06-10");
  assert.deepStrictEqual([u.runsOutOn, u.lastsToEnd], [null, true]);
});

test("H-1B season: the next March registration, published dates when known", () => {
  const known = V.h1bSeason(RULES, "2026-01-15");
  assert.deepStrictEqual([known.fiscalYear, known.estimated, known.registrationOpens], [2027, false, "2026-03-04"]);
  assert.strictEqual(known.start, "2026-10-01");
  assert.strictEqual(known.capGapUntil, "2027-04-01");
  const later = V.h1bSeason(RULES, "2026-12-03");
  assert.deepStrictEqual([later.fiscalYear, later.estimated, later.start], [2028, true, "2027-10-01"]);
  assert.strictEqual(V.h1bSeason(RULES, "2026-03-31").fiscalYear, 2027);
  assert.strictEqual(V.h1bSeason(RULES, "2026-04-01").fiscalYear, 2028);
});

test("cap-gap bridges only authorization still valid when the petition is filed", () => {
  const s = V.h1bSeason(RULES, "2027-01-10");
  assert.strictEqual(V.capGap(s, "2027-07-31"), "capgap");
  assert.strictEqual(V.capGap(s, "2027-04-01"), "capgap");
  assert.strictEqual(V.capGap(s, "2027-03-31"), "ends_before_filing");
  assert.strictEqual(V.capGap(s, "2027-10-01"), "lasts");
  assert.strictEqual(V.graceEnd(RULES, "2027-07-31"), "2027-09-29");
});

test("calendar export is a valid all-day iCalendar", () => {
  const out = V.ics([{ date: "2027-02-14", title: "OPT window opens", note: "File Form I-765; ask your DSO, first" }], "20261203T000000Z");
  assert.match(out, /^BEGIN:VCALENDAR\r\n/);
  assert.match(out, /DTSTART;VALUE=DATE:20270214\r\nDTEND;VALUE=DATE:20270215/);
  assert.match(out, /DESCRIPTION:File Form I-765\\; ask your DSO\\, first/);
  assert.match(out, /END:VCALENDAR\r\n$/);
});

test("months add without spilling into the next month", () => {
  assert.strictEqual(V.addMonths("2028-01-31", 1), "2028-02-29");
  assert.strictEqual(V.addMonths("2028-08-31", 24), "2030-08-31");
});
