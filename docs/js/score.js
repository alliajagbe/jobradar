/* The 0-100 fit score, computed in the reader's browser against their profile.

   jobradar/score.py is the reference. The server still scores every posting
   (for the stored record and for the CLI), but the page shows this score,
   because only the page knows its reader: their skills, their cities, and
   whether sponsorship matters to them at all.

   With a profile that has no skills or cities and needs sponsorship, this
   gives exactly the Python score. tests/fixtures/score_cases.json pins that:
   test_score_parity.py checks score.py against it and score.test.js checks
   this file against the same numbers.

   Pure: no DOM, no storage. Loaded as a plain script (window.JobScore) and as
   a CommonJS module for the Node tests. */
(function (root) {
  "use strict";

  const MAX = { title: 35, skills: 25, location: 15, sponsorship: 15, recency: 10 };
  const SATURATION = 18;

  const TITLE_POINTS = { "A": MAX.title, "A-partial": 28, "C": 30, "B": 18 };
  const TITLE_LABEL = { "A": "tier A exact", "A-partial": "tier A", "C": "new grad programme",
                        "B": "adjacent" };
  const SPONSOR_POINTS = { strong: 15, says_yes: 15, some: 10, unknown: 5, never_filed: 2 };
  const RECENCY = [[0, 10], [1, 9], [2, 7.5], [3, 6], [7, 4], [14, 2], [30, 1]];

  /* Python's round(): halves go to the even neighbour. Math.round sends them
     up, which disagrees with score.py on every total ending in .5. */
  function roundHalfEven(x) {
    const r = Math.round(x);
    return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
  }
  const one = (x) => Math.round(x * 10) / 10;

  function needsSponsorship(profile) {
    return !profile || profile.sponsorship !== "citizen";
  }

  function ageDays(postedAt, now) {
    if (!postedAt) return null;
    const t = Date.parse(postedAt);
    if (Number.isNaN(t)) return null;
    return Math.max(0, Math.floor((now - t) / 86400000));
  }

  function inCities(card, cities) {
    const places = (card.locations || []).map((l) => String(l).toLowerCase());
    return cities.some((c) => places.some((p) => p.includes(c)));
  }

  /* card: a published card. profile: see profile.js. weights: skill name ->
     weight, from data/skills.json. now: a millisecond timestamp. */
  function scoreCard(card, profile, weights, now) {
    profile = profile || {};
    weights = weights || {};
    now = now == null ? Date.now() : now;
    const rows = [];
    const add = (label, points, max, detail) => rows.push({ label, points: one(points), max, detail, raw: points });

    // Title
    const tier = card.title_tier || "";
    const tlabel = TITLE_LABEL[tier] || "no match";
    add("Title", TITLE_POINTS[tier] || 0, MAX.title, tlabel);

    // Skills. Without the reader's skills this is the server's measure, how
    // much the posting asks for. With them, how much of that they cover.
    const matched = card.matched_skills || [];
    const weightOf = (s) => weights[s] || 0;
    const demand = matched.reduce((t, s) => t + weightOf(s), 0);
    const mine = new Set((profile.skills || []).map((s) => s.toLowerCase()));
    let missing = [];
    if (mine.size) {
      const have = matched.filter((s) => mine.has(s.toLowerCase()));
      const covered = have.reduce((t, s) => t + weightOf(s), 0);
      missing = matched.filter((s) => !mine.has(s.toLowerCase()))
        .sort((a, b) => weightOf(b) - weightOf(a));
      const pts = demand ? MAX.skills * Math.min(1, covered / Math.min(demand, SATURATION)) : 0;
      add("Skills", pts, MAX.skills, demand
        ? "you have " + have.length + " of " + matched.length + (have.length ? ": " + have.slice(0, 6).join(", ") : "")
        : "none recognised in the posting");
    } else {
      const pts = MAX.skills * Math.min(1, demand / SATURATION);
      add("Skills", pts, MAX.skills, matched.length
        ? matched.slice(0, 8).join(", ") + (matched.length > 8 ? " +" + (matched.length - 8) + " more" : "")
        : "none matched");
    }

    // Location
    const cities = (profile.cities || []).map((c) => c.toLowerCase().trim()).filter(Boolean);
    const remoteOk = profile.remoteOk !== false;
    const where = (card.locations || [])[0] || "US";
    let lp, ld;
    if (!card.is_us) { lp = 0; ld = "not US"; }
    else if (card.location_confidence === "low") { lp = 6; ld = "US, location unclear"; }
    else if (card.is_remote) { lp = remoteOk ? 15 : 6; ld = remoteOk ? "Remote (US)" : "Remote, and you prefer on-site"; }
    else if (cities.length && inCities(card, cities)) { lp = 15; ld = where; }
    else if (card.is_hybrid) { lp = cities.length ? 8 : 12; ld = "hybrid, US"; }
    else { lp = cities.length ? 8 : 12; ld = where; }
    add("Location", lp, MAX.location, ld);

    // Sponsorship, only for a reader who needs it.
    const sponsored = needsSponsorship(profile);
    if (sponsored) {
      const sp = card.sponsorship || {};
      add("Sponsorship", SPONSOR_POINTS[sp.signal] ?? 5, MAX.sponsorship, sp.detail || "");
    }

    // Recency
    const age = ageDays(card.posted_at, now);
    if (age === null) add("Recency", 3, MAX.recency, "posting date unknown");
    else {
      const hit = RECENCY.find(([d]) => age <= d);
      add("Recency", hit ? hit[1] : 0, MAX.recency,
          age <= 0 ? "posted today" : age === 1 ? "posted yesterday" : "posted " + age + " days ago");
    }

    // Penalties
    let penalty = 0;
    const why = [];
    const yrs = card.min_years;
    if (yrs === 5) { penalty -= 12; why.push("asks for 5 years"); }
    else if (yrs === 3 || yrs === 4) { penalty -= 6; why.push("asks for " + yrs + " years"); }
    const level = String(card.title_level || "").toUpperCase();
    if (level === "II" || level === "2") { penalty -= 4; why.push("level " + level); }
    else if (["III", "IV", "3", "4"].includes(level)) { penalty -= 8; why.push("level " + level); }
    if (penalty) add("Penalties", penalty, 0, why.join("; "));

    // Without the sponsorship component the ceiling is 85, so scale back to
    // 100: a citizen's 85 is as good a fit as a visa holder's 100.
    let total = rows.reduce((t, r) => t + r.raw, 0);
    if (!sponsored) total = total * 100 / (100 - MAX.sponsorship);
    rows.forEach((r) => { delete r.raw; });
    return { score: Math.max(0, Math.min(100, roundHalfEven(total))), explain: rows, missing };
  }

  const api = { scoreCard, roundHalfEven, needsSponsorship, MAX, SATURATION };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.JobScore = api;
})(typeof window !== "undefined" ? window : globalThis);
