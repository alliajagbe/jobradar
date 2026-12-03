/* Visa dates, worked out from the reader's own dates and data/visa_rules.json.

   Nothing here is a rule: every number comes from the rules file, which
   carries the official page each one came from. This file only does the date
   arithmetic, so it can be tested at the edges of every window.

   Dates are "YYYY-MM-DD" strings, handled as UTC calendar days, so a window
   never shifts by a day with the reader's time zone.

   Pure: no DOM, no storage. Loaded as a plain script (window.JobVisa) and as
   a CommonJS module for the Node tests. */
(function (root) {
  "use strict";

  const DAY = 86400000;
  const KEY = "jobradar.visa.v1";

  function parse(s) {
    if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    const t = Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
    return Number.isNaN(t) ? null : t;
  }
  const fmt = (t) => new Date(t).toISOString().slice(0, 10);
  const addDays = (s, n) => fmt(parse(s) + n * DAY);
  const diffDays = (a, b) => Math.round((parse(b) - parse(a)) / DAY); // b - a
  function addMonths(s, n) {
    const d = new Date(parse(s));
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + n);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
    return fmt(d.getTime());
  }
  const today = (now) => fmt(Math.floor((now == null ? Date.now() : now) / DAY) * DAY);
  const val = (rules, k) => rules.rules[k].value;

  /* Where today falls in a window: before it opens, inside, or after. */
  function windowStatus(opens, closes, on) {
    if (on < opens) return { state: "upcoming", days: diffDays(on, opens) };
    if (on > closes) return { state: "closed", days: diffDays(closes, on) };
    return { state: "open", days: diffDays(on, closes) };
  }

  /* Post-completion OPT: from 90 days before the program end to 60 after, and
     within 30 days of the DSO's recommendation when that is known. */
  function optWindow(rules, programEnd, dsoDate, on) {
    if (!parse(programEnd)) return null;
    const opens = addDays(programEnd, -val(rules, "opt_apply_before_days"));
    let closes = addDays(programEnd, val(rules, "opt_apply_after_days"));
    let dsoLimit = null;
    if (parse(dsoDate)) {
      dsoLimit = addDays(dsoDate, val(rules, "opt_dso_file_within_days"));
      if (dsoLimit < closes) closes = dsoLimit;
    }
    return { opens, closes, dsoLimit, latestStart: addDays(programEnd, val(rules, "opt_apply_after_days")),
             ...windowStatus(opens, closes, on) };
  }

  /* STEM OPT: up to 90 days before the OPT EAD ends, and by the day it ends;
     within 60 days of the DSO's recommendation when known. */
  function stemWindow(rules, eadEnd, dsoDate, on) {
    if (!parse(eadEnd)) return null;
    const opens = addDays(eadEnd, -val(rules, "stem_apply_before_days"));
    let closes = eadEnd;
    let dsoLimit = null;
    if (parse(dsoDate)) {
      dsoLimit = addDays(dsoDate, val(rules, "stem_dso_file_within_days"));
      if (dsoLimit < closes) closes = dsoLimit;
    }
    const stemStart = addDays(eadEnd, 1);
    const stemEnd = addDays(addMonths(stemStart, val(rules, "stem_extension_months")), -1);
    return { opens, closes, dsoLimit, stemStart, stemEnd, ...windowStatus(opens, closes, on) };
  }

  /* Days without a job, counted from the OPT start to today (or to the end of
     the OPT period if that is earlier). A day counts as employed if any job
     the reader logged covers it; a job with no end date is ongoing. */
  function unemployment(rules, optStart, optEnd, jobs, stem, on) {
    if (!parse(optStart)) return null;
    const limit = val(rules, stem ? "unemployment_stem_days" : "unemployment_opt_days");
    const last = parse(optEnd) && optEnd < on ? optEnd : on;
    const spans = (jobs || []).filter((j) => parse(j.start))
      .map((j) => [parse(j.start), parse(j.end) ? parse(j.end) : Infinity]);
    let used = 0;
    let employedToday = false;
    const lastT = parse(last);
    for (let t = parse(optStart); t <= lastT; t += DAY) {
      const covered = spans.some(([a, b]) => t >= a && t <= b);
      if (!covered) used++;
      if (t === lastT) employedToday = covered;
    }
    if (on < optStart) { used = 0; employedToday = false; }
    const left = Math.max(0, limit - used);
    // If they stay without a job from tomorrow, the last allowed day; null
    // when the days would last past the end of the OPT period.
    let runsOutOn = on < optStart ? null : addDays(on, left);
    if (runsOutOn && parse(optEnd) && runsOutOn >= optEnd) runsOutOn = null;
    return { used, limit, left, employedToday, over: used > limit, runsOutOn,
             lastsToEnd: on >= optStart && !runsOutOn };
  }

  /* The H-1B season a reader can still aim for: the next March registration.
     Uses the published dates when the rules file has them, else estimates
     from the usual pattern and says so. */
  function h1bSeason(rules, on) {
    const y = +on.slice(0, 4);
    const regYear = on > `${y}-03-31` ? y + 1 : y;
    const fy = regYear + 1;
    const known = (rules.h1b_seasons || []).find((s) => s.fiscal_year === fy);
    const md = (k) => val(rules, k);
    const season = known ? {
      fiscalYear: fy, estimated: false, source: known.source,
      registrationOpens: known.registration_opens, registrationCloses: known.registration_closes,
      selectionBy: known.selection_by,
    } : {
      fiscalYear: fy, estimated: true, source: null,
      registrationOpens: `${regYear}-03-01`, registrationCloses: `${regYear}-03-31`,
      selectionBy: `${regYear}-03-31`,
    };
    season.petitionsOpen = `${regYear}-${md("h1b_petitions_open")}`;
    season.start = `${regYear}-${md("h1b_start")}`;
    season.capGapUntil = `${regYear + 1}-${md("cap_gap_until")}`;
    return season;
  }

  /* How work authorization meets the H-1B start: "lasts" past October 1;
     "capgap" ends between the petition filing date and October 1, which the
     cap-gap can bridge; "ends_before_filing" ends before an employer can even
     file, so the cap-gap cannot help. */
  function capGap(season, authEnd) {
    if (!parse(authEnd)) return null;
    if (authEnd >= season.start) return "lasts";
    return authEnd >= season.petitionsOpen ? "capgap" : "ends_before_filing";
  }

  function graceEnd(rules, authEnd) {
    return parse(authEnd) ? addDays(authEnd, val(rules, "grace_days")) : null;
  }

  /* Calendar file for the dates worked out above. */
  function ics(events, stamp) {
    const esc = (s) => String(s).replace(/[\\;,]/g, (c) => "\\" + c).replace(/\n/g, "\\n");
    const d = (s) => s.replace(/-/g, "");
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//jobradar//visa dates//EN", "CALSCALE:GREGORIAN"];
    events.forEach((e, i) => {
      lines.push("BEGIN:VEVENT",
        "UID:" + d(e.date) + "-" + i + "-" + e.title.replace(/\W+/g, "").slice(0, 24).toLowerCase() + "@jobradar",
        "DTSTAMP:" + stamp,
        "DTSTART;VALUE=DATE:" + d(e.date),
        "DTEND;VALUE=DATE:" + d(addDays(e.date, 1)),
        "SUMMARY:" + esc(e.title));
      if (e.note) lines.push("DESCRIPTION:" + esc(e.note));
      lines.push("END:VEVENT");
    });
    lines.push("END:VCALENDAR");
    return lines.join("\r\n") + "\r\n";
  }

  function load(storage) {
    try {
      const v = JSON.parse(storage.getItem(KEY) || "null") || {};
      return { programEnd: v.programEnd || "", optDso: v.optDso || "", optStart: v.optStart || "",
               optEnd: v.optEnd || "", stemDso: v.stemDso || "", stemEnd: v.stemEnd || "",
               jobs: Array.isArray(v.jobs) ? v.jobs.filter((j) => j && j.start) : [] };
    } catch { return { programEnd: "", optDso: "", optStart: "", optEnd: "", stemDso: "", stemEnd: "", jobs: [] }; }
  }
  const save = (storage, v) => storage.setItem(KEY, JSON.stringify(v));

  const api = { KEY, parse, addDays, addMonths, diffDays, today, optWindow, stemWindow, unemployment,
                h1bSeason, capGap, graceEnd, ics, load, save };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.JobVisa = api;
})(typeof window !== "undefined" ? window : globalThis);
