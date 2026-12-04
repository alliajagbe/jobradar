/* JobRadar page logic.
 *
 * Everything runs client-side over the job files for the reader's fields.
 * Who the reader is (their profile) and how each job fits them (its score)
 * live in js/profile.js and js/score.js, loaded before this file. Tracking lives in
 * localStorage keyed by dedupe_key rather than by posting id, so that when a
 * company closes a requisition and reposts it under a new id, "applied on the
 * 4th" survives. Every storage call is wrapped: a private window throws on
 * access, and the page has to render correctly with nothing stored.
 */
"use strict";

const STORE_KEY = "jobradar.tracker.v1";
const ADDED_KEY = "jobradar.added.v1";
// The command the Tailor button copies. The page cannot fetch a posting itself
// (every ATS blocks cross-origin reads and there is no server to proxy through)
// so the link is carried to the local CLI, which does the work.
const TAILOR_CMD = "python -m jobradar tailor brief --url ";

// The local helper. The page cannot reach your disk or a Claude session, so a
// button that triggers real work has to post to something listening locally.
// If it is not running, everything below stays hidden and the copy-command
// button is the whole experience, which is also the phone experience.
const HELPER = "http://127.0.0.1:8777";
let HELPER_UP = false;
// Keyed by dedupe_key. renderDetail rebuilds the pane from scratch on every
// selection and every status change, so anything held in a closure is lost.
const QUEUE_STATUS = {};
let POLL = null;
const SPONSOR_LABELS = {
  strong: "Sponsors often",
  says_yes: "Posting offers sponsorship",
  some: "Has sponsored",
  never_filed: "Never filed",
  unknown: "No filing record",
  explicit_no: "No sponsorship",
};
const STATUSES = ["interested", "applied", "interviewing", "offer", "rejected", "dismissed"];
// Where you are with the role overall, as opposed to the application stage.
// Pending is the default and is never stored: absence means pending.
const PROCESS = ["pending", "complete", "dismissed"];

/* ---- outreach vocabulary ----
   A contact is a person at an organisation, not a posting, so outreach needs
   its own store and its own key: people have no URL to dedupe on.

   `pool` is what makes this a strategy record rather than an address book.
   Reply rates differ enormously between a faculty cold email and a recruiter
   DM, and the only way to learn which is worth continuing is to have recorded
   which pool each message belonged to BEFORE the replies came in. */
const OUTREACH_KEY = "jobradar.outreach.v1";
const POOLS = [
  ["capexempt", "Research group"],
  ["alumni", "Alumni"],
  ["author", "Paper author"],
  ["hiring", "Hiring manager"],
  ["recruiter", "Recruiter"],
  ["other", "Other"],
];
const POOL_LABELS = Object.fromEntries(POOLS);
// The alumni pool is named for the reader's school once they give it.
function refreshPoolLabels() {
  const label = PROFILE.school ? PROFILE.school + " alumni" : "Alumni";
  POOLS.find((p) => p[0] === "alumni")[1] = label;
  POOL_LABELS.alumni = label;
  const opt = document.querySelector('#o_pool option[value="alumni"]');
  if (opt) opt.textContent = label;
}
const CHANNELS = ["email", "linkedin", "other"];
// The funnel. "sent" is the default: no reply yet, which is where every
// contact starts and where most of them stay.
const STAGES = ["sent", "replied", "call", "referred", "dead"];
const STAGE_LABELS = {
  sent: "no reply yet", replied: "replied", call: "call booked",
  referred: "referred", dead: "dead end",
};
// A reply is any of these. The numerator of the reply rate.
const ANSWERED = new Set(["replied", "call", "referred"]);
// Days after sending that one follow-up comes due. One, then stop.
const FOLLOWUP_DAYS = 7;

/* ---- candidates ----
   People `jobradar contacts` suggested, which is NOT the same thing as people
   written to. Kept in their own store so that promoting one is a deliberate
   act: if loading a CSV created outreach rows directly, then "sent this week",
   the due list and every per-pool reply rate would be counting messages that
   were never sent, and those rates are the only reason the pool field exists.

   Keyed by the OpenAlex author id. A name repeats across institutions and
   name-plus-employer breaks the moment somebody moves jobs.

   Dismissals are stored separately and permanently, because the tool is meant
   to be re-run: without them every run would resurrect everyone already ruled
   out. Promoting also records a dismissal, for the same reason. */
const CAND_KEY = "jobradar.candidates.v1";
const CAND_DISMISSED_KEY = "jobradar.candidates.dismissed.v1";
// The CSV column names, which must agree with contacts.CSV_HEAD.
const CAND_COLS = {
  id: "Author ID", person: "Person", role: "Their role", org: "Organisation",
  sector: "Sector", cap: "H-1B cap", pool: "Pool", hook: "Hook", link: "Link",
  published: "Published", certified: "Certified filings",
  analyst: "In analyst roles", orcid: "ORCID",
};

let CARDS = [];
let PROFILE = JobProfile.load(window.localStorage);
let WEIGHTS = null;       // skill name -> weight, from data/skills.json
let FIELD_LABELS = {};    // field id -> label, from meta.json
/* The maintainer's tools (the local helper, the Refresh button, the tailor
   command) mean nothing to a student visiting the public page. They show when
   the helper answers, on localhost, or with jobradar.owner set in storage. */
const OWNER = (() => {
  try { if (window.localStorage.getItem("jobradar.owner") === "1") return true; } catch { /* private mode */ }
  return location.hostname === "localhost" || location.hostname === "127.0.0.1";
})();
const isOwner = () => OWNER || HELPER_UP;
let ADDED = [];           // jobs pasted in by hand, stored in this browser only
let FILTERED = null;      // fetched lazily; see loadFiltered
let META = {};
let VIEW = [];
let selected = -1;
let tracker = loadTracker();
let outreach = loadOutreach();
let candidates = loadCandidates();
let candDismissed = loadDismissed();

const $ = (s) => document.querySelector(s);
const el = (t, c, txt) => { const n = document.createElement(t); if (c) n.className = c; if (txt != null) n.textContent = txt; return n; };

/* ---- storage ---- */
function loadTracker() {
  let raw;
  try { raw = JSON.parse(localStorage.getItem(STORE_KEY) || "{}"); }
  catch { return {}; }
  // Drop entries a bug wrote under a missing key. They render as a phantom row
  // with a dropdown and no job attached to it, and they cannot be cleared from
  // the page because there is nothing to click.
  //
  // `process` counts as content. Marking a job complete writes {process} and
  // nothing else, because the company and title come from the card or the queue
  // entry rather than from the tracker, so an entry carrying only a process
  // looked empty and was deleted on the NEXT LOAD. The row cleared correctly
  // and came back pending on reload. This heal is meant to remove rows that are
  // not about any job, never a decision the owner recorded.
  let healed = false;
  for (const key of Object.keys(raw)) {
    const v = raw[key] || {};
    const empty = !v.company && !v.title && !v.url && !v.status && !v.process;
    if (key === "undefined" || key === "null" || key === "" || empty) {
      delete raw[key];
      healed = true;
    }
  }
  if (healed) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(raw)); } catch { /* ignore */ }
  }
  return raw;
}
function saveTracker() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(tracker)); }
  catch { banner("This browser is not saving your tracking. Private windows block storage."); }
  renderTrackCount();
}

/* Outreach is stored the same way and under its own key, so importing a
   tracker backup can never clobber the contacts and vice versa. Entries are
   kept in an object rather than an array because the stage dropdown and the
   remove button both need a stable handle on one row, and array indices shift
   the moment the table is sorted. */
function loadOutreach() {
  let raw;
  try { raw = JSON.parse(localStorage.getItem(OUTREACH_KEY) || "{}"); }
  catch { return {}; }
  // A contact with neither a name nor an organisation is not a contact. Same
  // reasoning as the tracker heal: remove what is not about anybody, never a
  // row the owner actually filled in.
  //
  // The heal is written back, as the tracker's is. Healing in memory only
  // would leave the bad entry on disk to be removed again on every single
  // load, and would make "what is stored" and "what is shown" disagree for as
  // long as the entry sat there.
  let healed = false;
  for (const id of Object.keys(raw)) {
    const v = raw[id] || {};
    if (!id || id === "undefined" || (!v.person && !v.org)) { delete raw[id]; healed = true; }
  }
  if (healed) {
    try { localStorage.setItem(OUTREACH_KEY, JSON.stringify(raw)); } catch { /* ignore */ }
  }
  return raw;
}
function saveOutreach() {
  try { localStorage.setItem(OUTREACH_KEY, JSON.stringify(outreach)); }
  catch { banner("This browser is not saving your outreach. Private windows block storage."); }
}

const today = () => new Date().toISOString().slice(0, 10);

/* Date arithmetic on the ISO string, via UTC, so a follow-up date never slides
   by a day depending on the timezone the page happens to be open in. */
function addDays(iso, n) {
  const d = new Date((iso || today()) + "T00:00:00Z");
  if (isNaN(d)) return "";
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function outreachAdd(entry) {
  const id = "o" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  outreach[id] = entry;
  saveOutreach();
  return id;
}
function outreachPatch(id, patch) {
  if (!id || !outreach[id]) return;
  outreach[id] = Object.assign({}, outreach[id], patch);
  saveOutreach();
}

function loadCandidates() {
  try {
    const raw = JSON.parse(localStorage.getItem(CAND_KEY) || "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}
function saveCandidates() {
  try { localStorage.setItem(CAND_KEY, JSON.stringify(candidates)); }
  catch { /* private window; the list is a convenience and can be reloaded */ }
}
function loadDismissed() {
  try {
    const raw = JSON.parse(localStorage.getItem(CAND_DISMISSED_KEY) || "[]");
    return new Set(Array.isArray(raw) ? raw : []);
  } catch { return new Set(); }
}
function saveDismissed() {
  try { localStorage.setItem(CAND_DISMISSED_KEY, JSON.stringify([...candDismissed])); }
  catch { /* private window */ }
}

/* A real CSV parser, because `split(",")` is wrong on this file.

   Paper titles routinely contain commas, so `write_csv` quotes them, and a
   naive split shifts every column after the hook by one: the link lands in
   Published, the filing counts land one place left, and the row still looks
   plausible enough not to notice. Handles quoted fields, "" escapes, and
   CRLF. */
function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false, i = 0;
  const src = String(text || "").replace(/^﻿/, "");   // strip a BOM
  while (i < src.length) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"') { quoted = true; i++; continue; }
    if (ch === ",") { row.push(field); field = ""; i++; continue; }
    if (ch === "\r") { i++; continue; }
    if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; i++; continue; }
    field += ch; i++;
  }
  // A file not ending in a newline still has one row left in hand.
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const head = rows.shift().map((h) => h.trim());
  return rows
    .filter((r) => r.some((v) => String(v).trim() !== ""))
    .map((r) => Object.fromEntries(head.map((h, n) => [h, (r[n] ?? "").trim()])));
}

/* One CSV row or one helper record becomes one candidate. The helper sends the
   CSV's own column names, so both paths land here and there is one shape. */
function toCandidate(row) {
  const get = (key) => String(row[CAND_COLS[key]] ?? "").trim();
  const id = get("id") || `${get("person")}|${get("org")}`;
  if (!id || !get("person")) return null;
  return {
    id, person: get("person"), role: get("role"), org: get("org"),
    sector: get("sector"), cap: get("cap") || "check",
    pool: get("pool") || "author", hook: get("hook"), link: get("link"),
    published: get("published"),
    certified: Number(get("certified")) || 0,
    analyst: Number(get("analyst")) || 0,
    orcid: get("orcid"),
  };
}

function addCandidates(rows) {
  let added = 0;
  for (const raw of rows || []) {
    const c = toCandidate(raw);
    if (!c) continue;
    if (!candidates[c.id]) added++;
    // Newest wins: a later run carries a fresher paper, which is the better
    // opening line.
    candidates[c.id] = c;
  }
  saveCandidates();
  return added;
}
function loadAdded() {
  try { return JSON.parse(localStorage.getItem(ADDED_KEY) || "[]"); }
  catch { return []; }
}
function saveAdded() {
  try { localStorage.setItem(ADDED_KEY, JSON.stringify(ADDED)); }
  catch { banner("This browser is not saving added links."); }
}

/* A pasted link becomes a card immediately, before the CLI has seen it. It has
   no score or sponsorship yet because working those out means fetching the
   posting, which only the local command can do. */
/* Most job URLs carry the role in a hyphenated slug. Taking the longest one
   beats "Pasted link" until a real fetch replaces it, and it makes the page's
   guess agree with what the helper will find. */
function titleFromPath(bits) {
  let best = "";
  for (const bit of bits) {
    const words = bit.split("-").filter((w) => /^[A-Za-z][A-Za-z0-9.&']*$/.test(w));
    if (words.length >= 3 && bit.length > best.length) best = words.join(" ");
  }
  return best;
}

/* On an applicant tracking system the company is the FIRST PATH SEGMENT, because
   the host belongs to the ATS. Everywhere else it is the hostname. Each rule
   alone gets the other case wrong: reading the hostname everywhere labels an
   ATS posting with the name of the ATS, and reading the path everywhere turns
   a careers site like jobs.<company>.com/en_US/careers/... into "En_US". So it
   depends on which kind of host it is, and both shapes have a test. */
const ATS_HOSTS = /(^|\.)(greenhouse\.io|ashbyhq\.com|lever\.co|smartrecruiters\.com|myworkdayjobs\.com)$/;

function addedCard(url) {
  let host = url, path = "", rawHost = "", forParam = "";
  try {
    const u = new URL(url);
    rawHost = u.hostname;
    host = u.hostname.replace(/^(www|jobs|job-boards|boards|apply|careers)\./, "");
    path = u.pathname;
    // Greenhouse's embed link carries the employer in ?for=, and its path is
    // /embed/job_app, so both the host rule and the path rule name it wrongly.
    forParam = u.searchParams.get("for") || "";
  }
  catch { return null; }
  const bits = path.split("/").filter(Boolean);
  // Workday puts the company in the hostname (acme.wd1.myworkdayjobs.com), so
  // it takes the hostname branch even though it is an ATS.
  const onAts = ATS_HOSTS.test(rawHost) && !/myworkdayjobs\.com$/.test(rawHost);
  const guess = forParam || ((onAts && bits[0]) ? bits[0] : host.split(".")[0]);
  return {
    id: "added:" + url,
    dedupe_key: "added:" + url,
    company: guess.charAt(0).toUpperCase() + guess.slice(1),
    title: titleFromPath(bits) || "Pasted link",
    url: url,
    source: "link",
    locations: [],
    is_remote: false,
    score: null,
    matched_skills: [],
    missing_skills: [],
    sponsorship: null,
    status: "open",
    drop_reason: null,
    added: true,
    posted_at: new Date().toISOString(),
  };
}

function track(key, patch) {
  tracker[key] = Object.assign({}, tracker[key], patch, { updated: new Date().toISOString().slice(0, 10) });
  // Clearing the status used to delete the whole entry, which would silently
  // discard a process you had set on a row you never marked interested.
  if (!tracker[key].status && !tracker[key].process) delete tracker[key];
  saveTracker();
}

async function probeHelper() {
  // Silent on failure: most of the time you are on a phone with no helper
  // running, and an error banner for the expected case is just noise.
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const r = await fetch(HELPER + "/api/health", { signal: ctrl.signal });
    clearTimeout(timer);
    HELPER_UP = r.ok;
  } catch { HELPER_UP = false; }
  // Chrome refuses a cross-origin call from this HTTPS page to the helper on
  // loopback. Private Network Access is enforced in current Chrome and the
  // preflight headers are not enough. So "off" here does not mean the helper
  // is not running, it means it cannot be reached FROM THIS URL, and telling
  // someone to start a helper they already started is the wrong advice.
  const local = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  const dot = $("#helper");
  if (dot) {
    if (HELPER_UP) {
      dot.textContent = "helper on";
      dot.title = "The local helper is running, so Tailor works from this page.";
    } else if (local) {
      dot.textContent = "helper off";
      dot.title = "Run `python -m jobradar serve` to enable the Tailor button.";
    } else {
      dot.textContent = "tailor on localhost";
      dot.title = "Chrome will not let this page reach a local helper. "
        + "Open http://localhost:8777 for the same page with a working Tailor button.";
    }
    dot.className = "helperdot" + (HELPER_UP ? " on" : local ? "" : " elsewhere");
    dot.onclick = HELPER_UP || local ? null : () => {
      window.open("http://localhost:8777" + location.hash, "_blank", "noopener");
    };
    dot.style.cursor = HELPER_UP || local ? "" : "pointer";
  }
}

async function queueTailor(card) {
  const r = await fetch(HELPER + "/api/tailor", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: card.url, company: card.company,
                           title: card.title, dedupe_key: card.dedupe_key }),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
  const entry = await r.json();
  QUEUE_STATUS[card.dedupe_key] = entry;
  return entry;
}

function pollQueue(card) {
  if (POLL) clearInterval(POLL);
  POLL = setInterval(async () => {
    // A backgrounded tab should cost nothing; the next foreground tick catches up.
    if (document.hidden) return;
    const entry = QUEUE_STATUS[card.dedupe_key];
    if (!entry) return;
    try {
      const r = await fetch(HELPER + "/api/queue/" + entry.slug);
      if (!r.ok) return;
      const fresh = await r.json();
      QUEUE_STATUS[card.dedupe_key] = fresh;
      paintQueueStatus(card);
      if (fresh.status === "ready" || fresh.status === "failed") {
        clearInterval(POLL); POLL = null;
        render();
      }
    } catch { /* helper went away; leave the last state on screen */ }
  }, 2000);
}

const RUN_WORDS = {
  queued: "queued", in_progress: "running", completed: "done",
};

/* With the helper running, Refresh starts the workflow instead of sending you
   to the Actions tab to press a second button. The helper can do it because
   `gh` is already authenticated on this machine, so no token ever reaches the
   browser. Without the helper the link is the only option and stays. */
async function startRefresh(btn) {
  const original = btn.textContent;
  btn.textContent = "Starting…";
  try {
    const r = await fetch(HELPER + "/api/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || r.status);
    btn.textContent = "Running…";
    pollRefresh(btn, original);
  } catch (e) {
    btn.textContent = original;
    banner("Could not start the refresh: " + e.message);
  }
}

function pollRefresh(btn, original) {
  const tick = setInterval(async () => {
    if (document.hidden) return;
    try {
      const r = await fetch(HELPER + "/api/refresh");
      const s = await r.json();
      if (s.status === "completed") {
        clearInterval(tick);
        if (s.conclusion !== "success") {
          btn.textContent = "Refresh failed";
        } else if (s.pulled === false) {
          // The workflow succeeded but this checkout did not fast-forward, so
          // reloading would show the PREVIOUS run's jobs. Saying "Reload for
          // new jobs" here is the bug that hid three-day-old data behind a
          // working button, so the failure is named instead.
          btn.textContent = "Refreshed, but not pulled";
          banner("The refresh succeeded on GitHub, but this checkout could not "
                 + "fast-forward, so the page below is still the previous run. "
                 + (s.error || "") + " Run: git pull --ff-only");
        } else {
          btn.textContent = "Reload for new jobs";
          btn.onclick = (e) => { e.preventDefault(); location.reload(); };
        }
      } else {
        btn.textContent = (RUN_WORDS[s.status] || s.status) + "…";
      }
    } catch { clearInterval(tick); btn.textContent = original; }
  }, 15000);
}

const QUEUE_WORDS = {
  queued: "Queued. Fetching the posting.",
  briefed: "Posting fetched. Waiting for Claude to write it.",
  writing: "Claude is writing the resume.",
  ready: "Ready.",
  failed: "Failed.",
};

function paintQueueStatus(card) {
  const line = $("#queuestatus");
  if (!line) return;
  const entry = QUEUE_STATUS[card.dedupe_key];
  if (!entry) { line.textContent = ""; return; }
  let text = QUEUE_WORDS[entry.status] || entry.status;
  if (entry.status === "ready" && entry.pdf) text += " " + entry.pdf.split("/").pop();
  if (entry.status === "failed" && entry.error) text += " " + entry.error;
  line.textContent = text;
  line.className = "note queue " + entry.status;
}

/* ---- filter state, mirrored into the URL hash so a view is bookmarkable ---- */
const state = {
  // Three days by default. Anything older has usually been seen by hundreds of
  // applicants already, and the whole point of running this daily is being
  // early. Everything older is still stored and one click away.
  q: "", minscore: 55, age: "3", sponsor: new Set(), source: new Set(),
  remoteonly: false, trackedonly: false, showclosed: false, showdropped: false,
  fields: new Set(), kinds: new Set(), nearonly: false, showhidden: false,
  everify: false, sponsoronly: false, sort: "new",
};
const TOGGLES = ["remoteonly", "trackedonly", "showclosed", "showdropped", "nearonly", "showhidden", "everify", "sponsoronly"];

function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  if (p.has("q")) state.q = p.get("q");
  if (p.has("min")) state.minscore = +p.get("min");
  if (p.has("age")) state.age = p.get("age");
  if (p.has("sp")) state.sponsor = new Set(p.get("sp").split(",").filter(Boolean));
  if (p.has("src")) state.source = new Set(p.get("src").split(",").filter(Boolean));
  if (p.has("f")) state.fields = new Set(p.get("f").split(",").filter(Boolean));
  if (p.has("k")) state.kinds = new Set(p.get("k").split(",").filter(Boolean));
  for (const k of TOGGLES) if (p.has(k)) state[k] = p.get(k) === "1";
  if (p.get("sort") === "match") state.sort = "match";
}
function writeHash() {
  const p = new URLSearchParams();
  if (state.q) p.set("q", state.q);
  if (state.minscore !== 55) p.set("min", state.minscore);
  if (state.age !== "3") p.set("age", state.age);
  if (state.sponsor.size) p.set("sp", [...state.sponsor].join(","));
  if (state.source.size) p.set("src", [...state.source].join(","));
  if (state.fields.size) p.set("f", [...state.fields].join(","));
  if (state.kinds.size) p.set("k", [...state.kinds].join(","));
  for (const k of TOGGLES) if (state[k]) p.set(k, "1");
  if (state.sort !== "new") p.set("sort", state.sort);
  history.replaceState(null, "", p.toString() ? "#" + p : location.pathname);
}

/* ---- filtering ---- */
function ageDays(card) {
  if (!card.posted_at) return null;
  return Math.floor((Date.now() - Date.parse(card.posted_at)) / 86400000);
}
function matches(card) {
  if (card.status === "dropped" && !state.showdropped) return false;
  if (card.status === "closed" && !state.showclosed) return false;
  // A requirement this reader cannot meet (citizenship, a clearance, no OPT,
  // no sponsorship) hides the job, but only from the main list: the rail
  // counts what was set aside and why, and one click shows it.
  if (!state.showhidden && !state.showdropped && !card.added && JobProfile.hiddenReason(card, PROFILE)) return false;
  // Hidden on purpose by the reader. Still in "Saved and applied only".
  if (!state.trackedonly && (tracker[card.dedupe_key] || {}).status === "dismissed") return false;
  if (state.fields.size && !card.added && !state.fields.has(card.field || "data")) return false;
  if (state.kinds.size && !card.added && !state.kinds.has(card.kind || "full-time")) return false;
  if (state.nearonly && !card.added && !nearMe(card)) return false;
  // An added link has no score until the local command fetches the posting, so
  // the score slider must not hide it. Filtering out the thing you just pasted
  // reads as the Add button being broken.
  if (card.status === "open" && !card.added && card.score < state.minscore) return false;
  if (state.age && !card.added) { const a = ageDays(card); if (a === null || a > +state.age) return false; }
  if (state.sponsor.size && !card.added && !state.sponsor.has((card.sponsorship || {}).signal)) return false;
  if (state.source.size && !card.added && !state.source.has(card.source)) return false;
  if (state.remoteonly && !card.is_remote) return false;
  if (state.everify && !card.added && !card.everify) return false;
  if (state.sponsoronly && !card.added && !SPONSOR_YES.has((card.sponsorship || {}).signal)) return false;
  if (state.trackedonly && !tracker[card.dedupe_key]) return false;
  if (state.q) {
    const hay = [card.title, card.company, (card.matched_skills || []).join(" "),
                 (card.locations || []).join(" ")].join(" ").toLowerCase();
    if (!state.q.toLowerCase().split(/\s+/).every((t) => hay.includes(t))) return false;
  }
  return true;
}

/* Newest first, by the owner's instruction: a job posted today matters more than a
   better-scoring one from two weeks ago, because the older one has already been
   read by everyone. Score breaks ties within the same timestamp. A card with no
   posted_at sorts last rather than first, since an empty string would otherwise
   win a descending comparison. Sorted here as well as in publish.py so the
   order is right on the next reload rather than after the next refresh. */
const SPONSOR_YES = new Set(["strong", "some", "says_yes"]);
/* Best match: score first, newest breaking ties. */
function byMatch(a, b) {
  const d = (b.score ?? -1) - (a.score ?? -1);
  return d || byNewest(a, b);
}
function byNewest(a, b) {
  const ta = a.posted_at || "", tb = b.posted_at || "";
  if (ta !== tb) return ta < tb ? 1 : -1;
  return (b.score ?? -1) - (a.score ?? -1);
}

/* ---- rendering ---- */
function render() {
  VIEW = CARDS.filter(matches).sort(state.sort === "match" ? byMatch : byNewest);
  renderFilterPills();
  const list = $("#list");
  list.textContent = "";

  if (!VIEW.length) {
    const e = el("div", "empty muted");
    e.style.padding = "40px 20px";
    e.style.textAlign = "center";
    if (!CARDS.length) {
      e.textContent = "No data yet. Run the refresh workflow to fill this in.";
    } else if (state.age) {
      const wider = CARDS.filter((c) => c.status === "open" && c.score >= state.minscore).length;
      e.textContent = "Nothing posted in the last " + state.age + " days. "
        + (wider ? wider + " older roles are still here: widen Posted within, or Refresh for new ones."
                 : "Try lowering the minimum score.");
    } else {
      e.textContent = "Nothing matches these filters. Try lowering the minimum score.";
    }
    list.appendChild(e);
  }

  const frag = document.createDocumentFragment();
  VIEW.forEach((card, i) => frag.appendChild(cardNode(card, i)));
  list.appendChild(frag);

  renderCounts();
  writeHash();
  if (selected >= VIEW.length) selected = VIEW.length - 1;
  if (selected >= 0) highlight();
}

/* Two letters for the company's monogram: the first two words' initials, or
   the first two letters of a one-word name. */
function monogram(name) {
  const words = String(name || "?").replace(/[^A-Za-z0-9 ]+/g, " ").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  return (words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2)).toUpperCase();
}

function ageText(card) {
  const a = ageDays(card);
  if (a === null) return "";
  return a === 0 ? "today" : a < 7 ? a + "d ago" : a < 60 ? Math.floor(a / 7) + "w ago" : Math.floor(a / 30) + "mo ago";
}

function cardNode(card, i) {
  const node = el("article", "card" + (card.status !== "open" ? " is-dropped" : ""));
  node.dataset.i = i;

  const top = el("div", "cardtop");
  top.appendChild(el("span", "mono avatar", monogram(card.company)));
  const who = el("div", "cardwho");
  who.appendChild(el("div", "cardco", card.company));
  who.appendChild(el("div", "cardsub mono", [card.locations[0] || (card.is_remote ? "Remote" : "Location not stated"), ageText(card)]
    .filter(Boolean).join(" · ")));
  top.appendChild(who);
  top.appendChild(statusPill(card));
  node.appendChild(top);

  node.appendChild(el("h3", "cardtitle", card.title));

  // In place of a salary (no source publishes one reliably): the job type,
  // where it is done, and how well it fits this reader.
  const meta = [KIND_LABELS[card.kind || "full-time"] || card.kind, card.is_remote ? "Remote" : (card.locations || []).length ? "On-site" : ""];
  if (card.score != null && !card.added) meta.push(card.score + " match");
  node.appendChild(el("div", "cardmeta mono", meta.filter(Boolean).join(" · ")));

  // At most three labels, all of them facts about this job: the sponsorship
  // history if the reader needs it, "no lottery" for a likely cap-exempt
  // employer, E-Verify when the posting says so, and any requirement.
  const labels = [];
  const needs = JobScore.needsSponsorship(PROFILE);
  if (card.sponsorship && needs) labels.push(sponsorChip(card.sponsorship));
  if (needs && card.sponsorship && card.sponsorship.cap_exempt) {
    const c = el("span", "chip strong", "No lottery");
    c.title = "Likely cap-exempt: it files as a university, and universities can hire on H-1B all year without the lottery.";
    labels.push(c);
  }
  if (card.everify && PROFILE.sponsorship === "f1") {
    const c = el("span", "chip strong", "✓ E-Verify");
    c.title = "The posting says the employer uses E-Verify, which STEM OPT requires.";
    labels.push(c);
  }
  const req = JobProfile.requirementLabels(card)[0];
  if (req) labels.push(el("span", "chip req" + (JobProfile.hiddenReason(card, PROFILE) ? " hidden" : ""), req));
  if (labels.length) {
    const strip = el("div", "badges");
    labels.slice(0, 3).forEach((n) => strip.appendChild(n));
    node.appendChild(strip);
  }

  const foot = el("div", "cardfoot");
  const tags = el("div", "cardtags");
  const t = tracker[card.dedupe_key] || {};
  if (card.added) tags.appendChild(el("span", "tag", "Added by you"));
  if (t.note) tags.appendChild(el("span", "tag", "Notes"));
  const qs = QUEUE_STATUS[card.dedupe_key];
  if (qs) tags.appendChild(el("span", "chip q-" + qs.status, "resume " + qs.status));
  if (card.status === "dropped") tags.appendChild(el("span", "tag", "filtered: " + (card.drop_reason || "")));
  if (card.status === "closed") tags.appendChild(el("span", "tag", "closed"));
  foot.appendChild(tags);
  const acts = el("div", "cardacts");
  const tail = el("button", "btn", "Tailor Resume");
  tail.type = "button";
  tail.addEventListener("click", (e) => { e.stopPropagation(); tailorFor(card); });
  const view = el("button", "btn primary", "View Details");
  view.type = "button";
  view.addEventListener("click", (e) => { e.stopPropagation(); openDetail(i); });
  acts.appendChild(tail); acts.appendChild(view);
  foot.appendChild(acts);
  node.appendChild(foot);

  node.addEventListener("click", () => openDetail(i));
  return node;
}

const KIND_LABELS = Object.fromEntries(JobProfile.KINDS);
const STATUS_LABELS = { "": "Status", interested: "Interested", applied: "Applied", interviewing: "Interviewing",
                        offer: "Offer", rejected: "Rejected", dismissed: "Hidden" };

/* Where the reader is with this job, in one pill: the tracker's own statuses.
   "Hidden" is the old Hide button: the job leaves the list. */
function statusPill(card) {
  const current = (tracker[card.dedupe_key] || {}).status || "";
  const sel = el("select", "statuspill s-" + (current || "none"));
  sel.setAttribute("aria-label", "Your status for " + card.title);
  ["", ...STATUSES].forEach((st) => {
    const o = el("option", null, STATUS_LABELS[st] || st);
    o.value = st;
    sel.appendChild(o);
  });
  sel.value = current;
  sel.addEventListener("click", (e) => e.stopPropagation());
  sel.addEventListener("change", (e) => {
    e.stopPropagation();
    track(card.dedupe_key, { status: sel.value || null, title: card.title, company: card.company, url: card.url });
    render();
    renderTrackCount();
    if (drawerOpen() && VIEW[selected]) renderDetail(VIEW[selected]);
  });
  return sel;
}

function nearMe(card) {
  const cities = (PROFILE.cities || []).map((c) => c.toLowerCase());
  const places = (card.locations || []).map((l) => String(l).toLowerCase());
  return cities.some((c) => places.some((pl) => pl.includes(c)));
}

/* Each card scored against this reader. Without the skill weights (an old
   publish, or a failed fetch) the server's score stands. */
function rescore() {
  if (!WEIGHTS) return;
  const now = Date.now();
  CARDS.forEach((card) => {
    if (card.added || !card.title_tier) return;
    const r = JobScore.scoreCard(card, PROFILE, WEIGHTS, now);
    card.score = r.score;
    card.explain = r.explain;
    // The gaps are the reader's own. The server's list was one person's.
    card.missing_skills = (PROFILE.skills || []).length ? r.missing.slice(0, 8) : [];
  });
}

function sponsorChip(sp) {
  let text = SPONSOR_LABELS[sp.signal] || sp.signal;
  // Filings in the job's own field. A card from before fields existed has no
  // field_certified key and carries the analyst count; a newer card with a
  // null one means unknown, and says nothing rather than "0".
  const hasField = "field_certified" in sp;
  const inField = hasField ? sp.field_certified : sp.analyst_certified;
  const where = hasField ? "in this field" : "analyst";
  // Depth matters more than the tier once a company clearly sponsors at all.
  if ((sp.signal === "strong" || sp.signal === "some") && inField != null) {
    text += " · " + inField + " " + where;
  }
  const chip = el("span", "chip " + sp.signal, text);
  if (sp.certified != null) {
    chip.title = sp.certified.toLocaleString() + " certified H-1B filings"
      + (inField != null ? ", " + inField + (hasField ? " in this job's field" : " in analyst occupations") : "")
      + (sp.entry_certified ? ", " + sp.entry_certified + " at entry-level wages" : "")
      + (sp.match_method ? " (matched " + sp.match_method + ")" : "");
  }
  return chip;
}

function renderCounts() {
  const by = (fn) => CARDS.filter(fn).length;
  renderHiddenLine();
  document.querySelectorAll("#fieldchips button, #kindchips button").forEach((b) => {
    const key = b.dataset.group === "fields" ? "field" : "kind";
    const fallback = key === "field" ? "data" : "full-time";
    const n = by((c) => c.status === "open" && (c[key] || fallback) === b.dataset.v);
    b.querySelector(".count").textContent = n;
  });
  document.querySelectorAll("#sponsor .count").forEach((n) => {
    n.textContent = by((c) => c.status === "open" && (c.sponsorship || {}).signal === n.dataset.v);
  });
  document.querySelectorAll("#source .count").forEach((n) => {
    n.textContent = by((c) => c.status === "open" && c.source === n.dataset.v);
  });
  const dropped = FILTERED === null ? (META.dropped || 0)
                                    : by((c) => c.status === "dropped");
  $("#dropcount").textContent = "(" + dropped + ")";
}

function renderTrackCount() {
  const n = Object.keys(tracker).length;
  $("#trackcount").textContent = n + (n === 1 ? " tracked" : " tracked");
}

/* ---- detail ---- */
function select(i) {
  selected = i;
  highlight();
  renderDetail(VIEW[i]);
  const node = $(`.card[data-i="${i}"]`);
  if (node && node.scrollIntoView) node.scrollIntoView({ block: "nearest" });
}

/* The detail opens as a sheet over the feed. Focus goes in, stays in, and
   returns to the card it came from. */
let DRAWER_FROM = null;
const drawerOpen = () => $("#drawer").classList.contains("open");
function openDetail(i) {
  if (!VIEW[i]) return;
  if (!drawerOpen()) DRAWER_FROM = document.activeElement;
  select(i);
  $("#drawer").classList.add("open");
  $("#drawer").setAttribute("aria-hidden", "false");
  $("#scrim").hidden = false;
  document.body.classList.add("drawer-on");
  const close = $("#drawerclose");
  if (close && close.focus) close.focus();
}
function closeDetail() {
  if (!drawerOpen()) return;
  $("#drawer").classList.remove("open");
  $("#drawer").setAttribute("aria-hidden", "true");
  $("#scrim").hidden = true;
  document.body.classList.remove("drawer-on");
  const back = $(`.card[data-i="${selected}"]`) || DRAWER_FROM;
  if (back && back.focus) back.focus();
}
function trapDrawer(e) {
  if (e.key !== "Tab" || !drawerOpen()) return;
  const f = [...$("#drawer").querySelectorAll("a[href], button, input, select, textarea")].filter((n) => !n.disabled && !n.hidden);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

/* The pills say what each filter is set to, so the bar reads as a sentence. */
function renderFilterPills() {
  const set = (id, text) => { const n = $(id); if (n) n.textContent = text; };
  const names = (group, labels, none) => state[group].size ? [...state[group]].map((v) => labels[v] || v).join(", ") : none;
  set("#pv-kind", names("kinds", KIND_LABELS, "Any"));
  set("#pv-field", names("fields", FIELD_LABELS, "All"));
  set("#pv-age", state.age === "1" ? "24h" : state.age ? state.age + "d" : "Any");
  set("#pv-loc", [state.nearonly && "My cities", state.remoteonly && "Remote"].filter(Boolean).join(" / ") || "US");
}
function highlight() {
  document.querySelectorAll(".card.sel").forEach((n) => n.classList.remove("sel"));
  const node = $(`.card[data-i="${selected}"]`);
  if (node) node.classList.add("sel");
}

function renderDetail(card) {
  const d = $("#detail");
  d.textContent = "";
  if (!card) return;

  d.appendChild(el("h2", null, card.title));
  const sub = el("div", "dsub");
  sub.textContent = [card.company, (card.locations || []).join(" · ") || (card.is_remote ? "Remote" : ""), card.source]
    .filter(Boolean).join("  ·  ");
  d.appendChild(sub);

  const apply = el("a", "applylink", "Open the posting");
  apply.href = card.url; apply.target = "_blank"; apply.rel = "noopener";
  d.appendChild(apply);
  const tail = el("button", "btn tailorbtn", "Tailor my resume");
  tail.type = "button";
  tail.addEventListener("click", () => tailorFor(card));
  d.appendChild(tail);

  if (card.also_at && card.also_at.length) {
    const also = el("p", "note");
    also.textContent = "Also posted on " + card.also_at.map((o) => o.source).join(", ") + ".";
    d.appendChild(also);
  }

  if (card.drop_reason) {
    const w = section(d, "Filtered out");
    w.appendChild(el("p", "note", "Reason: " + card.drop_reason
      + ". Filtered roles are kept so the filters can be audited, not hidden."));
  }

  /* why this score */
  const why = card.explain ? section(d, "Why " + card.score) : null;
  const table = el("table", "explain");
  (card.explain || []).forEach((row) => {
    const tr = el("tr");
    tr.appendChild(el("td", "lbl", row.label));
    tr.appendChild(el("td", "det", row.detail));
    const pts = el("td", "pts" + (row.points < 0 ? " neg" : ""),
      (row.points > 0 ? "+" : "") + row.points + (row.max ? " / " + row.max : ""));
    tr.appendChild(pts);
    table.appendChild(tr);
  });
  if (why) why.appendChild(table);

  /* requirements */
  const reqs = JobProfile.requirementLabels(card);
  if (reqs.length) {
    const r = section(d, "What the posting requires");
    reqs.forEach((t) => r.appendChild(el("p", "note", t)));
    const why = JobProfile.hiddenReason(card, PROFILE);
    if (why) r.appendChild(el("p", "note", "Set aside for you because of your answer about sponsorship. "
      + "Check the posting if you think it does not apply."));
  }

  /* sponsorship */
  const sp = card.sponsorship || {};
  const spSec = JobScore.needsSponsorship(PROFILE) ? section(d, "Sponsorship history") : el("div");
  if (sp.signal) spSec.appendChild(sponsorChip(sp));
  spSec.appendChild(el("p", "note", sp.detail));
  if (sp.evidence) {
    const q = el("div", "evidence bad", "“" + sp.evidence.trim() + "”");
    spSec.appendChild(q);
  }
  if (sp.positive_evidence) {
    spSec.appendChild(el("p", "note", "Mixed signals. The posting also says:"));
    spSec.appendChild(el("div", "evidence good", "“" + sp.positive_evidence.trim() + "”"));
  }
  if (sp.entry_certified) {
    spSec.appendChild(el("p", "note", sp.entry_certified + " of its filings were at entry-level wages, "
      + "which is what a new graduate is usually hired at."));
  }
  if (sp.e3_certified || sp.h1b1_certified) {
    spSec.appendChild(el("p", "note", "Also filed: " + [
      sp.e3_certified ? sp.e3_certified + " E-3 (Australia)" : "",
      sp.h1b1_certified ? sp.h1b1_certified + " H-1B1 (Chile, Singapore)" : ""].filter(Boolean).join(", ") + "."));
  }
  if (sp.cap_exempt) {
    spSec.appendChild(el("p", "note good", "Likely cap-exempt. It files as a college or university, and "
      + "universities can file H-1B petitions at any time of year, with no lottery. Confirm with the "
      + "employer: a for-profit school or affiliate may not be exempt."));
  }
  if (sp.perm_certified) {
    spSec.appendChild(el("p", "note", sp.perm_certified + " green card (PERM) application"
      + (sp.perm_certified === 1 ? "" : "s") + " certified in recent years."));
  } else if (sp.perm_certified === 0 && sp.certified) {
    spSec.appendChild(el("p", "note", "No green card (PERM) applications on record in recent years."));
  }
  if (PROFILE.sponsorship !== "other_visa") {
    const ev = el("p", "note");
    if (card.everify) ev.textContent = "The posting says it uses E-Verify, which a STEM OPT employer must.";
    else {
      ev.appendChild(document.createTextNode("STEM OPT needs an E-Verify employer, and this posting does not say. "));
      const a = el("a", null, "Check the official E-Verify list");
      a.href = "https://www.e-verify.gov/e-verify-employer-search"; a.target = "_blank"; a.rel = "noopener";
      ev.appendChild(a); ev.appendChild(document.createTextNode("."));
    }
    spSec.appendChild(ev);
  }
  if (sp.match_method && sp.match_method !== "no-data" && sp.certified != null) {
    spSec.appendChild(el("p", "note",
      "Employer matched by " + sp.match_method + (sp.match_score ? " (" + sp.match_score + "%)" : "") + "."));
  }

  /* skills */
  if (card.matched_skills && card.matched_skills.length) {
    const s = section(d, "Skills in this posting");
    const tags = el("div", "taglist");
    card.matched_skills.forEach((k) => tags.appendChild(el("span", "tag", k)));
    s.appendChild(tags);
  }
  if (card.missing_skills && card.missing_skills.length) {
    const s = section(d, "Skills it asks for that you did not list");
    const tags = el("div", "taglist");
    card.missing_skills.forEach((k) => tags.appendChild(el("span", "tag gap", k)));
    s.appendChild(tags);
  }

  /* tracking */
  const t = tracker[card.dedupe_key] || {};
  const ts = section(d, "Your status");
  const row = el("div", "statusrow");
  STATUSES.forEach((st) => {
    const b = el("button", t.status === st ? "on" : null, st);
    b.addEventListener("click", () => {
      track(card.dedupe_key, { status: t.status === st ? null : st, title: card.title, company: card.company, url: card.url });
      renderDetail(CARDS.find((c) => c.dedupe_key === card.dedupe_key));
      render();
    });
    row.appendChild(b);
  });
  ts.appendChild(row);

  // The command that builds a resume for this posting. Copying it is the whole
  // bridge between a page that cannot reach your disk and a CLI that can. It
  // is the maintainer's tool, so a visiting student does not see it.
  const tailor = isOwner() ? section(d, "Tailor a resume") : el("div");
  const cmd = TAILOR_CMD + card.url;
  const copy = el("button", "btn", "Copy the tailor command");
  const shown = el("input", "cmdbox");
  shown.value = cmd; shown.readOnly = true; shown.hidden = true;
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(cmd);
      copy.textContent = "Copied. Paste it in your terminal.";
    } catch {
      // clipboard needs a secure context; file:// and old browsers fall back.
      shown.hidden = false; shown.focus(); shown.select();
      copy.textContent = "Select and copy:";
    }
    if (!t.status) {
      track(card.dedupe_key, { status: "interested", title: card.title,
                               company: card.company, url: card.url });
      render();
    }
  });
  if (HELPER_UP) {
    const go = el("button", "btn primary", "Tailor this resume");
    go.addEventListener("click", async () => {
      go.disabled = true;
      go.textContent = "Queueing…";
      try {
        await queueTailor(card);
        go.textContent = "Queued";
        if (!t.status) {
          track(card.dedupe_key, { status: "interested", title: card.title,
                                   company: card.company, url: card.url });
        }
        paintQueueStatus(card);
        pollQueue(card);
        render();
      } catch (e) {
        go.disabled = false;
        go.textContent = "Tailor this resume";
        const line = $("#queuestatus");
        if (line) line.textContent = "Could not queue it: " + e.message;
      }
    });
    tailor.appendChild(go);
  }
  const status = el("p", "note queue");
  status.id = "queuestatus";
  tailor.appendChild(status);

  if (isOwner() && !HELPER_UP && location.hostname !== "localhost"
      && location.hostname !== "127.0.0.1") {
    const hint = el("p", "note");
    const a = el("a", null, "http://localhost:8777");
    a.href = "http://localhost:8777" + location.hash;
    a.target = "_blank"; a.rel = "noopener";
    hint.appendChild(document.createTextNode("Chrome will not let this page reach a "
      + "local helper. For a one-click Tailor button, open "));
    hint.appendChild(a);
    hint.appendChild(document.createTextNode(" instead. Same page, same data."));
    tailor.appendChild(hint);
  }

  tailor.appendChild(copy);
  tailor.appendChild(shown);
  if (card.added) {
    tailor.appendChild(el("p", "note",
      "Added by you, so it has no score yet. The command above fetches the posting, "
      + "scores it and writes the brief."));
  }

  if (card.added) {
    const remove = el("button", "linkbtn", "Remove this link");
    remove.style.marginTop = "8px";
    remove.addEventListener("click", () => {
      ADDED = ADDED.filter((a) => a.url !== card.url);
      saveAdded();
      CARDS = CARDS.filter((c) => c.id !== card.id);
      $("#detail").textContent = "";
      closeDetail();
      render();
    });
    tailor.appendChild(remove);
  }

  const note = el("textarea");
  note.id = "note"; note.placeholder = "Notes, referrals, who you spoke to";
  note.value = t.note || "";
  note.addEventListener("change", () => track(card.dedupe_key, { note: note.value, status: t.status || "interested", title: card.title, company: card.company, url: card.url }));
  ts.appendChild(note);

  /* description */
  paintQueueStatus(card);

  if (card.snippet) {
    const s = section(d, "From the posting");
    s.appendChild(el("div", "snippet", card.snippet + "…"));
  }
}

function section(parent, title) {
  const s = el("div", "dsec");
  s.appendChild(el("h3", null, title));
  parent.appendChild(s);
  return s;
}

function banner(msg) {
  const b = $("#banner");
  b.textContent = msg;
  b.hidden = false;
}

/* ---- controls ---- */
function buildChecks(id, values, labels) {
  const box = $("#" + id);
  values.forEach((v) => {
    const label = el("label");
    const cb = el("input"); cb.type = "checkbox"; cb.value = v;
    cb.checked = state[id].has(v);
    cb.addEventListener("change", () => {
      cb.checked ? state[id].add(v) : state[id].delete(v);
      render();
    });
    label.appendChild(cb);
    label.appendChild(el("span", null, labels ? labels[v] || v : v));
    const c = el("span", "count"); c.dataset.v = v;
    label.appendChild(c);
    box.appendChild(label);
  });
}

function wire() {
  $("#minscore").addEventListener("input", (e) => {
    state.minscore = +e.target.value;
    $("#minscoreout").textContent = state.minscore;
    render();
  });
  $("#search").addEventListener("input", (e) => { state.q = e.target.value; render(); });
  $("#age").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    state.age = b.dataset.v;
    document.querySelectorAll("#age button").forEach((n) => n.classList.toggle("on", n === b));
    render();
  });
  ["remoteonly", "trackedonly", "nearonly", "sponsoronly"].forEach((k) => {
    $("#" + k).addEventListener("change", (e) => { state[k] = e.target.checked; render(); });
  });
  $("#everifyonly").addEventListener("change", (e) => { state.everify = e.target.checked; render(); });
  $("#sort").addEventListener("change", (e) => { state.sort = e.target.value; render(); });
  // One pill open at a time, and a click elsewhere closes it.
  const pills = [...document.querySelectorAll("details.pill, details.menu")];
  pills.forEach((d) => d.addEventListener("toggle", () => {
    if (d.open) pills.forEach((o) => { if (o !== d) o.open = false; });
  }));
  document.addEventListener("click", (e) => {
    pills.forEach((d) => { if (d.open && !d.contains(e.target)) d.open = false; });
  });
  document.querySelectorAll(".menupanel button").forEach((b) => b.addEventListener("click", () => { $("#menu").open = false; }));
  // One button flips light and dark; the menu offers going back to the system's.
  $("#themetoggle").addEventListener("click", () => applyTheme(effectiveTheme() === "dark" ? "light" : "dark"));
  $("#themebtn").addEventListener("click", () => applyTheme("system"));
  if (window.matchMedia) {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const follow = () => { if (themeChoice() === "system") applyTheme("system"); };
    if (mq.addEventListener) mq.addEventListener("change", follow);
  }
  const about = $("#about");
  $("#aboutbtn").addEventListener("click", () => about.showModal());
  $("#aboutclose").addEventListener("click", () => about.close());
  $("#drawerclose").addEventListener("click", () => closeDetail());
  $("#scrim").addEventListener("click", () => closeDetail());
  $("#showhidden").addEventListener("click", () => { state.showhidden = !state.showhidden; render(); });
  $("#editprofile").addEventListener("click", () => openOnboarding());
  // The less-used filters fold under the bar until asked for.
  $("#railtoggle").addEventListener("click", () => {
    const open = $("#rail").classList.toggle("collapsed") === false;
    $("#railtoggle").setAttribute("aria-expanded", open ? "true" : "false");
    $("#railtoggle").classList.toggle("on", open);
  });
  // Filtered and closed cards live in a second file, fetched the first time
  // somebody asks to see them. They outnumber open roles about five to one.
  ["showclosed", "showdropped"].forEach((k) => {
    $("#" + k).addEventListener("change", async (e) => {
      state[k] = e.target.checked;
      if (state[k]) await loadFiltered();
      render();
    });
  });
  $("#addform").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("#addurl");
    const url = input.value.trim();
    if (!url) return;
    if (!/^https?:\/\/.+\..+/.test(url)) {
      $("#addnote").textContent = "That does not look like a link. Paste the full URL.";
      return;
    }
    if (ADDED.some((a) => a.url === url) || CARDS.some((c) => c.url === url)) {
      $("#addnote").textContent = "Already on the list.";
      input.value = "";
      return;
    }
    const card = addedCard(url);
    if (!card) { $("#addnote").textContent = "Could not read that link."; return; }
    ADDED.unshift(card);
    saveAdded();
    CARDS = ADDED.concat(CARDS.filter((c) => !c.added));
    input.value = "";
    $("#addnote").textContent = "Added. Open it to save it or mark it applied.";
    render();
    const i = VIEW.findIndex((c) => c.url === url);
    if (i >= 0) openDetail(i);
  });

  $("#viewjobs").addEventListener("click", () => showView("jobs"));
  $("#viewtracker").addEventListener("click", () => showView("tracker"));
  $("#viewoutreach").addEventListener("click", () => showView("outreach"));

  // Outreach: build the two dropdowns from the vocabularies rather than
  // repeating them in the HTML, so adding a pool is a one-line change.
  for (const [value, label] of POOLS) {
    const opt = el("option", null, label);
    opt.value = value;
    $("#o_pool").appendChild(opt);
  }
  for (const c of CHANNELS) {
    const opt = el("option", null, c.charAt(0).toUpperCase() + c.slice(1));
    opt.value = c;
    $("#o_channel").appendChild(opt);
  }
  // Default the date to today, because almost every row is logged the moment
  // the message goes out.
  $("#o_sent").value = today();

  $("#outreachform").addEventListener("submit", (e) => {
    e.preventDefault();
    const person = $("#o_person").value.trim();
    const org = $("#o_org").value.trim();
    if (!person || !org) return;
    const sent = $("#o_sent").value || today();
    outreachAdd({
      person, org,
      role: $("#o_role").value.trim(),
      pool: $("#o_pool").value,
      channel: $("#o_channel").value,
      hook: $("#o_hook").value.trim(),
      link: $("#o_link").value.trim(),
      sent,
      // One follow-up, scheduled on the way in. Leaving this to be set later
      // is how it gets forgotten.
      followup: addDays(sent, FOLLOWUP_DAYS),
      stage: "sent",
    });
    // Name, role, hook and link are per-person and must clear. Pool, channel
    // and date are per-session: she works one pool at a time, so keeping them
    // makes logging the next four contacts quick.
    for (const id of ["#o_person", "#o_org", "#o_role", "#o_hook", "#o_link"]) $(id).value = "";
    $("#o_person").focus();
    renderOutreach();
  });

  document.querySelectorAll("#outreachtable th[data-sort]").forEach((th) => {
    th.addEventListener("click", () => {
      const key = th.dataset.sort;
      OUT_SORT = { key, dir: OUT_SORT.key === key ? -OUT_SORT.dir : 1 };
      renderOutreach();
    });
  });
  document.querySelectorAll("#candidatestable th[data-sort]").forEach((th) => {
    th.addEventListener("click", () => {
      const key = th.dataset.sort;
      CAND_SORT = { key, dir: CAND_SORT.key === key ? -CAND_SORT.dir : 1 };
      renderCandidates();
    });
  });
  $("#candsearch").addEventListener("submit", async (e) => {
    e.preventDefault();
    const topic = $("#q_topic").value.trim();
    if (!topic) return;
    const sectors = [];
    if ($("#q_industry").checked) sectors.push("industry");
    if ($("#q_nonprofit").checked) sectors.push("nonprofit");
    if ($("#q_academic").checked) sectors.push("academic");
    if (!sectors.length) { banner("Pick at least one sector to search."); return; }
    const positions = { both: ["last", "first"], pi: ["last"], first: ["first"] }[$("#q_position").value];

    const form = $("#candsearch");
    form.setAttribute("aria-busy", "true");
    $("#q_go").textContent = "Searching…";
    CAND_STATUS = "Searching OpenAlex…";
    renderCandidates();
    try {
      const rows = await searchContacts({ topic, sectors, positions, since: $("#q_since").value });
      const added = addCandidates(rows);
      // Found but all already handled is a different outcome from found
      // nothing, and conflating them is what sent me debugging a blank panel.
      CAND_STATUS = rows.length
        ? (added ? "" : `All ${rows.length} match(es) for "${topic}" are already logged or skipped.`)
        : `No contacts found for "${topic}". Try broader words, a longer time range, `
          + "or tick academic as well.";
      renderCandidates();
      if (added) banner(`Found ${added} new contact${added === 1 ? "" : "s"} for "${topic}".`);
    } catch (err) {
      CAND_STATUS = "The search could not reach OpenAlex: " + (err && err.message ? err.message : err);
      renderCandidates();
    } finally {
      form.removeAttribute("aria-busy");
      $("#q_go").textContent = "Search";
    }
  });
  document.querySelectorAll(".chipbtn").forEach((b) => {
    b.addEventListener("click", () => {
      $("#q_topic").value = b.dataset.topic;
      $("#candsearch").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
  });

  $("#mode_topic").addEventListener("click", () => setCandMode("topic"));
  $("#mode_company").addEventListener("click", () => setCandMode("company"));
  $("#mode_paste").addEventListener("click", () => setCandMode("paste"));

  $("#pastesearch").addEventListener("submit", async (e) => {
    e.preventDefault();
    const people = parsePastedPeople($("#q_paste").value);
    if (!people.length) {
      banner("Nothing readable in that paste. Copy the result rows themselves, "
             + "not the whole page.");
      return;
    }
    // Needed for the filing counts in the review table.
    await loadSponsors();
    PASTED = people;
    renderPasteReview();
    $("#pastecount").textContent = `${people.length} read`;
  });

  $("#pasteadd").addEventListener("click", () => {
    const usable = PASTED.filter((p) => p.name && p.name.trim() && !alreadyKnown(p));
    if (!usable.length) { banner("Nothing left to add."); return; }
    // Through addCandidates, so these land in the same store as everything
    // else and `Log it` works on them unchanged.
    const added = addCandidates(usable.map((person) => {
      const facts = person.company ? companyFacts(person.company) : null;
      const info = describeEmployer(person.company);
      return {
        "Author ID": `alum|${(person.email || person.name + "|" + person.company).toLowerCase()}`,
        "Person": person.name.trim(),
        "Their role": person.title || "alum",
        "Organisation": person.company || "",
        "Sector": "", "H-1B cap": "", "Pool": "alumni",
        // The hook is what the note will reference: their employer's open req
        // if there is one, else their own role.
        "Hook": info.roles[0] || person.title || "",
        "Link": person.email ? "mailto:" + person.email : "",
        "Published": today(),
        "Certified filings": facts && facts.certified != null ? String(facts.certified) : "",
        "In analyst roles": facts && facts.analyst != null ? String(facts.analyst) : "",
        "ORCID": "",
      };
    }));
    PASTED = [];
    renderPasteReview();
    $("#q_paste").value = "";
    setCandMode("company");
    renderCandidates();
    banner(`Added ${added} alum${added === 1 ? "" : "ni"} to the list. `
           + "Download the batch to have them drafted.");
  });

  $("#pastedownload").addEventListener("click", () => {
    const usable = PASTED.filter((p) => p.name && p.name.trim() && !alreadyKnown(p));
    if (!usable.length) { banner("Nothing to draft."); return; }
    const blob = new Blob([batchMarkdown(usable)], { type: "text/markdown" });
    const a = el("a");
    a.href = URL.createObjectURL(blob);
    a.download = `batch-${today()}.md`;
    a.click();
    URL.revokeObjectURL(a.href);
    banner("Saved. In a Claude session run /outreach and point it at that file.");
  });
  $("#compsearch").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = $("#q_company").value.trim();
    if (!name) return;
    // Needed for the filing counts when no card for this company carries them.
    loadSponsors().then(() => renderCompanyPaths(name));
  });

  $("#candidateshide").addEventListener("click", () => setCandHidden(!CAND_HIDDEN));
  $("#candidatesreload").addEventListener("click", async () => {
    const added = await loadCandidatesFromHelper();
    renderCandidates();
    banner(added ? `Loaded ${added} new contact${added === 1 ? "" : "s"}.`
                 : "No new contacts found.");
  });
  $("#candidateschoose").addEventListener("click", () => $("#candidatesfile").click());
  $("#candidatesfile").addEventListener("change", (e) => {
    const file = e.target.files[0]; if (!file) return;
    file.text().then((text) => {
      const parsed = parseCsv(text);
      if (!parsed.length || !(CAND_COLS.person in parsed[0])) {
        banner("That file is not a jobradar contacts CSV.");
        return;
      }
      const added = addCandidates(parsed);
      renderCandidates();
      banner(`Loaded ${added} new contact${added === 1 ? "" : "s"} from ${file.name}.`);
    });
  });

  $("#outreachdueonly").addEventListener("click", () => setDueOnly(!DUE_ONLY));
  $("#outreachcsv").addEventListener("click", () => {
    const blob = new Blob([outreachCsv()], { type: "text/csv" });
    const a = el("a");
    a.href = URL.createObjectURL(blob);
    a.download = "jobradar-outreach-" + today() + ".csv";
    a.click();
    URL.revokeObjectURL(a.href);
  });
  document.querySelectorAll("#trackertable th[data-sort]").forEach((th) => {
    th.addEventListener("click", () => {
      const key = th.dataset.sort;
      TRACK_SORT = { key, dir: TRACK_SORT.key === key ? -TRACK_SORT.dir : 1 };
      renderTracker();
    });
  });
  $("#trackerhidedone").addEventListener("change", (e) => setShowDone(!e.target.checked));
  $("#trackerq").addEventListener("input", (e) => { TRACK_FILTER.q = e.target.value; renderTracker(); });
  $("#trackerresume").addEventListener("change", (e) => { TRACK_FILTER.resume = e.target.value; renderTracker(); });
  ["", ...STATUSES].forEach((st) => {
    if (!st) return;
    const o = el("option", null, STATUS_LABELS[st] || st); o.value = st; $("#trackerstatus").appendChild(o);
  });
  const none = el("option", null, "No status"); none.value = "none"; $("#trackerstatus").appendChild(none);
  $("#trackerstatus").addEventListener("change", (e) => { TRACK_FILTER.status = e.target.value; renderTracker(); });
  $("#trackercsv").addEventListener("click", () => {
    const blob = new Blob([trackerCsv()], { type: "text/csv" });
    const a = el("a");
    a.href = URL.createObjectURL(blob);
    a.download = "jobradar-tracker-" + new Date().toISOString().slice(0, 10) + ".csv";
    a.click();
    URL.revokeObjectURL(a.href);
  });

  $("#reset").addEventListener("click", () => { location.hash = ""; location.reload(); });

  /* The backup now carries both stores. Older exports are a bare tracker
     object with no wrapper, so the import below sniffs the shape rather than
     assuming: a backup taken last week has to keep working. */
  $("#export").addEventListener("click", () => {
    const payload = { v: 1, tracker: tracker, outreach: outreach,
                      candidates: candidates, candidatesDismissed: [...candDismissed] };
    const blob = new Blob([JSON.stringify(payload, null, 1)], { type: "application/json" });
    const a = el("a");
    a.href = URL.createObjectURL(blob);
    a.download = "jobradar-backup-" + today() + ".json";
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $("#importbtn").addEventListener("click", () => $("#importfile").click());
  $("#importfile").addEventListener("change", (e) => {
    const file = e.target.files[0]; if (!file) return;
    file.text().then((text) => {
      try {
        const incoming = JSON.parse(text);
        // Two shapes: the current wrapper carrying both stores, and the older
        // bare tracker object. Sniff rather than assume, so a backup taken
        // before outreach existed still restores.
        const wrapped = incoming && incoming.v === 1
          && (incoming.tracker !== undefined || incoming.outreach !== undefined);
        const inTracker = wrapped ? (incoming.tracker || {}) : incoming;
        const inOutreach = wrapped ? (incoming.outreach || {}) : {};
        const inCand = wrapped ? (incoming.candidates || {}) : {};
        const inSkipped = wrapped ? (incoming.candidatesDismissed || []) : [];
        // Merge rather than replace: importing a laptop backup on a phone
        // should not wipe what the phone already knows.
        tracker = Object.assign({}, inTracker, tracker);
        outreach = Object.assign({}, inOutreach, outreach);
        candidates = Object.assign({}, inCand, candidates);
        // Dismissals are a union: a decision to skip somebody made on either
        // device is still a decision, and resurrecting them would undo it.
        for (const id of inSkipped) candDismissed.add(id);
        saveTracker(); saveOutreach(); saveCandidates(); saveDismissed();
        render(); renderOutreach(); renderCandidates();
        const parts = [Object.keys(inTracker).length + " tracked roles"];
        if (Object.keys(inOutreach).length) parts.push(Object.keys(inOutreach).length + " contacts");
        if (Object.keys(inCand).length) parts.push(Object.keys(inCand).length + " candidates");
        banner("Imported " + parts.join(", ") + ".");
      } catch { banner("That file is not a JobRadar export."); }
    });
  });

  const help = $("#help");
  $("#helpclose").addEventListener("click", () => help.close());
  document.addEventListener("keydown", (e) => {
    // e.target is not guaranteed to be an Element. If it is not, calling
    // .matches on it throws and takes every keyboard shortcut down with it,
    // silently, for the rest of the session.
    const t = e.target;
    // `select` belongs here too. Without it, typing while a dropdown has focus
    // fell through to the shortcuts: "a" in the tracker's process select
    // silently marked the job SELECTED IN THE JOBS VIEW as applied, which is
    // not even the row you were looking at. The outreach stage dropdowns have
    // the same shape, so this is one guard for both.
    trapDrawer(e);
    if (e.key === "Escape" && drawerOpen()) { e.preventDefault(); closeDetail(); return; }
    if (t && typeof t.matches === "function" && t.matches("input, textarea, select")) {
      if (e.key === "Escape") t.blur();
      return;
    }
    // Buttons take Enter themselves; the shortcuts are for the feed.
    if (e.key === "Enter" && t && typeof t.matches === "function" && t.matches("button, a, summary")) return;
    if ($("#list").hidden) return;
    if (e.key === "j" || e.key === "ArrowDown") { e.preventDefault(); select(Math.min(selected + 1, VIEW.length - 1)); }
    else if (e.key === "k" || e.key === "ArrowUp") { e.preventDefault(); select(Math.max(selected - 1, 0)); }
    else if (e.key === "Enter" && VIEW[selected]) openDetail(selected);
    else if (e.key === "o" && VIEW[selected]) window.open(VIEW[selected].url, "_blank", "noopener");
    else if (e.key === "/") { e.preventDefault(); $("#search").focus(); }
    else if (e.key === "?") help.showModal();
    else if (e.key === "Escape") help.close();
    else if (VIEW[selected] && "asx".includes(e.key)) {
      const map = { a: "applied", s: "interested", x: "dismissed" };
      track(VIEW[selected].dedupe_key, {
        status: map[e.key], title: VIEW[selected].title,
        company: VIEW[selected].company, url: VIEW[selected].url,
      });
      renderDetail(VIEW[selected]); render(); renderTrackCount();
    }
  });
}

/* ---- theme: the system's, or the reader's choice ---- */
const THEME_KEY = "jobradar.theme";
function themeChoice() {
  try { const t = localStorage.getItem(THEME_KEY); return t === "light" || t === "dark" ? t : "system"; }
  catch { return "system"; }
}
function effectiveTheme() {
  const c = themeChoice();
  if (c !== "system") return c;
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
function applyTheme(choice) {
  try { choice === "system" ? localStorage.removeItem(THEME_KEY) : localStorage.setItem(THEME_KEY, choice); } catch { /* private mode */ }
  if (choice === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = choice;
  const next = effectiveTheme() === "dark" ? "light" : "dark";
  const t = $("#themetoggle");
  t.dataset.now = effectiveTheme();
  t.setAttribute("aria-label", "Switch to " + next + " mode");
  t.title = "Switch to " + next + " mode";
  $("#themebtn").hidden = choice === "system";
}

async function loadFiltered() {
  if (FILTERED !== null) return;
  try {
    FILTERED = await fetch("data/filtered.json", { cache: "no-cache" }).then((r) => r.json());
    CARDS = CARDS.concat(FILTERED);
  } catch {
    FILTERED = [];
    banner("Could not load the filtered roles.");
  }
}

/* ---- tracker ----
   One row per job you have taken an interest in, merged from two places that
   each know half the story. localStorage knows what you marked; the helper
   knows which resumes actually exist on disk. Neither alone is the tracker.

   City and state come from location_primary, which the pipeline already stores
   as "city|ST", so they are split rather than re-parsed. */

let QUEUE_ALL = {};        // slug -> entry, from the helper
let TRACK_SORT = { key: "company", dir: 1 };

/* A row marked complete leaves the table. The work is finished and leaving it
   there buries the rows that still need something. It is HIDDEN, not deleted:
   the tracker is the record of what the owner applied to, the counts below still
   include it, and both exports still carry it. The toggle brings it back. */
const DONE_KEY = "jobradar.tracker.showdone";
let SHOW_DONE = false;
try { SHOW_DONE = localStorage.getItem(DONE_KEY) === "1"; } catch { /* private window */ }

function setShowDone(on) {
  SHOW_DONE = on;
  try { localStorage.setItem(DONE_KEY, on ? "1" : "0"); } catch { /* private window */ }
  renderTracker();
}

async function loadQueueAll() {
  if (!HELPER_UP) return;
  try {
    const r = await fetch(HELPER + "/api/queue");
    if (!r.ok) return;
    const body = await r.json();
    QUEUE_ALL = {};
    for (const e of body.entries || []) QUEUE_ALL[e.slug] = e;
  } catch { /* helper went away; the browser half still renders */ }
}

function splitPlace(card) {
  const lp = (card && card.location_primary) || "";
  if (lp.includes("|")) {
    const [city, state] = lp.split("|");
    return { city: title_case(city), state: state.toUpperCase() };
  }
  if (lp.startsWith("remote-")) {
    const tail = lp.slice(7);
    return { city: "Remote", state: tail === "us" ? "" : tail.toUpperCase() };
  }
  if (lp && lp !== "unknown") return { city: title_case(lp), state: "" };
  const first = (card && card.locations && card.locations[0]) || "";
  return { city: first || "", state: "" };
}

function title_case(s) {
  return String(s).replace(/\b[a-z]/g, (m) => m.toUpperCase());
}

/* "Resume" is deliberately about the artifact, not the application: produced
   when a PDF exists, skipped when you decided against it, and blank when
   neither has happened yet. */
function resumeState(card, entry) {
  if (entry) {
    if (entry.status === "ready") return "produced";
    if (entry.status === "failed") {
      return /skipped/i.test(entry.error || "") ? "skipped" : "failed";
    }
    return entry.status;
  }
  const t = tracker[card ? card.dedupe_key : ""] || {};
  if (t.status === "dismissed") return "skipped";
  return "";
}

const PLACEHOLDERS = /^(pasted link|role|link|untitled)$/i;

function pickName(...candidates) {
  for (const c of candidates) {
    if (c && !PLACEHOLDERS.test(String(c).trim())) return c;
  }
  return candidates.find((c) => c) || "";
}

function trackerRows() {
  const byKey = {};
  for (const c of CARDS) byKey[c.dedupe_key] = c;
  const byUrl = {};
  for (const c of CARDS) byUrl[c.url] = c;

  const rows = {};
  // Everything you marked in this browser.
  for (const [key, t] of Object.entries(tracker)) {
    const card = byKey[key];
    const place = splitPlace(card);
    rows[key] = {
      key: key,
      company: (card && card.company) || t.company || "",
      title: (card && card.title) || t.title || "",
      city: place.city, state: place.state,
      url: (card && card.url) || t.url || "",
      status: t.status || "", resume: resumeState(card, null),
      process: t.process || "pending",
      updated: t.updated || "",
    };
  }
  // Everything the helper has a queue entry for, which is the authority on
  // whether a resume exists.
  for (const entry of Object.values(QUEUE_ALL)) {
    const card = byUrl[entry.url];
    // Explicit, because `a || b ? x : y` parses as `(a || b) ? x : y` and the
    // previous one-liner only looked like it said what it meant.
    const key = entry.dedupe_key || (card && card.dedupe_key) || entry.slug;
    const place = splitPlace(card);
    const existing = rows[key] || {};
    rows[key] = {
      // `key` and `process` are load-bearing and were missing here, which is
      // what produced a phantom row: the dropdown wrote to tracker[undefined],
      // and every real row reported an undefined process that the summary then
      // counted as neither pending nor complete.
      key: key,
      process: existing.process || (tracker[key] || {}).process || "pending",
      // A pasted link's card carries the placeholder "Pasted link" until a
      // refresh picks the posting up properly, so the helper's title, which
      // came from the posting itself, wins over it.
      company: pickName(existing.company, card && card.company, entry.company),
      title: pickName(existing.title, card && card.title, entry.title),
      city: existing.city || place.city, state: existing.state || place.state,
      url: existing.url || entry.url || "",
      status: existing.status || "",
      resume: resumeState(card, entry),
      pdf: entry.pdf || "",
      updated: existing.updated || (entry.updated_at || "").slice(0, 10),
    };
  }
  return Object.values(rows);
}

/* The tracker's own filters, separate from the feed's. */
const TRACK_FILTER = { q: "", resume: "", status: "" };
const RESUME_GROUP = { produced: "produced", queued: "inprogress", briefed: "inprogress", writing: "inprogress",
                       failed: "failed", skipped: "skipped", "": "none" };

function trackerMatches(r) {
  if (TRACK_FILTER.resume && (RESUME_GROUP[r.resume] || "inprogress") !== TRACK_FILTER.resume) return false;
  if (TRACK_FILTER.status && (r.status || "none") !== TRACK_FILTER.status) return false;
  if (TRACK_FILTER.q) {
    const hay = [r.company, r.title, r.city, r.state].join(" ").toLowerCase();
    if (!TRACK_FILTER.q.toLowerCase().split(/\s+/).every((t) => hay.includes(t))) return false;
  }
  return true;
}

/* A dropdown that writes one row's status or process, coloured by value. */
function rowSelect(cls, values, labels, current, onChange) {
  const sel = el("select", cls);
  values.forEach((v) => { const o = el("option", null, labels[v] || v); o.value = v; sel.appendChild(o); });
  sel.value = current;
  sel.addEventListener("change", () => onChange(sel.value));
  return sel;
}

function renderTracker() {
  const rows = trackerRows();
  const dir = TRACK_SORT.dir, key = TRACK_SORT.key;
  rows.sort((a, b) => String(a[key] || "").localeCompare(String(b[key] || "")) * dir);

  // `rows` stays whole so the summary counts everything; only what is drawn
  // is filtered.
  const open = SHOW_DONE ? rows : rows.filter((r) => r.process !== "complete");
  const shown = open.filter(trackerMatches);

  const body = $("#trackertable tbody");
  body.textContent = "";
  for (const r of shown) {
    const tr = el("tr");
    const co = el("td", "co");
    co.appendChild(el("span", "mono avatar sm", monogram(r.company)));
    co.appendChild(el("span", null, r.company));
    tr.appendChild(co);
    tr.appendChild(el("td", "ti", r.title));
    tr.appendChild(el("td", "loc mono", [r.city, r.state].filter(Boolean).join(", ") || "–"));

    const res = el("td");
    if (r.resume) {
      const cls = { produced: "ready", skipped: "skip" }[r.resume] || r.resume;
      res.appendChild(el("span", "chip dotchip q-" + cls, r.resume));
    }
    tr.appendChild(res);

    const st = el("td");
    const stSel = rowSelect("rowsel statuspill s-" + (r.status || "none"), ["", ...STATUSES],
      Object.assign({}, STATUS_LABELS, { "": "no status" }), r.status || "", (v) => {
        if (!r.key) return;
        track(r.key, { status: v || null, title: r.title, company: r.company, url: r.url });
        renderTracker(); renderTrackCount();
      });
    stSel.setAttribute("aria-label", "Status for " + r.company);
    if (!r.key) stSel.disabled = true;
    st.appendChild(stSel);
    tr.appendChild(st);

    const proc = el("td");
    const sel = rowSelect("procsel statuspill p-" + r.process, PROCESS, {}, r.process, (v) => {
      if (!r.key) return;
      // "pending" is the default, so it is stored as absence rather than as a
      // value. That keeps an untouched row out of the tracker entirely.
      track(r.key, { process: v === "pending" ? null : v });
      renderTracker();
    });
    sel.setAttribute("aria-label", "Process for " + r.company);
    if (!r.key) {
      // Never write to an undefined key again. A row with no key is a bug
      // upstream, and it should be visible rather than silently persisted.
      sel.disabled = true;
      sel.title = "This row has no stable key, so a process cannot be saved against it.";
    }
    proc.appendChild(sel);
    tr.appendChild(proc);

    const link = el("td", "linkcol");
    if (r.url) {
      const a = el("a", "iconbtn btn");
      a.href = r.url; a.target = "_blank"; a.rel = "noopener";
      a.setAttribute("aria-label", "Open the posting for " + r.title);
      a.title = "Open the posting";
      a.innerHTML = '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M11.5 9.5v3.5h-9v-9H6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      link.appendChild(a);
    }
    tr.appendChild(link);
    body.appendChild(tr);
  }
  const produced = rows.filter((r) => r.resume === "produced").length;
  const done = rows.filter((r) => r.process === "complete").length;
  const pending = rows.filter((r) => r.process === "pending").length;
  $("#trackersummary").textContent =
    `${rows.length} tracked · ${produced} resume${produced === 1 ? "" : "s"} produced`
    + ` · ${done} complete${done && !SHOW_DONE ? " (cleared)" : ""} · ${pending} pending`;
  $("#st-tracked").textContent = rows.length;
  $("#st-produced").textContent = produced;
  $("#st-done").textContent = done;
  $("#st-pending").textContent = pending;
  $("#st-pending").closest(".stat").classList.toggle("warn", pending > 0);

  // The switch appears only once there is something to hide.
  $("#trackershowdone").hidden = done === 0;
  $("#trackerhidedone").checked = !SHOW_DONE;

  // An empty table with completed rows hidden is not the same as an empty
  // tracker, and saying "nothing tracked yet" there would be wrong.
  const allDone = rows.length > 0 && open.length === 0;
  $("#trackerempty").hidden = rows.length > 0;
  $("#trackerdone").hidden = !allDone;
  $("#trackernomatch").hidden = !(open.length && !shown.length);
  $("#trackertable").closest(".tablewrap").hidden = shown.length === 0;
  $("#trackertable").hidden = shown.length === 0;
  document.querySelectorAll("#trackertable th").forEach((th) => {
    th.classList.toggle("sorted", th.dataset.sort === key);
  });
}

function trackerCsv() {
  const rows = trackerRows();
  const head = ["Company", "Job Title", "City", "State", "Resume", "Status",
                "Process", "Link"];
  const esc = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
  const lines = [head.map(esc).join(",")];
  for (const r of rows) {
    lines.push([r.company, r.title, r.city, r.state, r.resume, r.status,
                r.process, r.url].map(esc).join(","));
  }
  return lines.join("\n");
}

/* ---- outreach ----
   The tracker answers "what have I applied to". This answers "who have I
   spoken to, and is anything owed a reply". Those are different questions and
   conflating them into one table would make both harder to read.

   The failure mode this view exists to prevent is forgetting the follow-up.
   At forty contacts that is not a memory problem any more, and the follow-up
   is where a large share of replies come from. */
let OUT_SORT = { key: "followup", dir: 1 };
const DUEONLY_KEY = "jobradar.outreach.dueonly";
let DUE_ONLY = false;
try { DUE_ONLY = localStorage.getItem(DUEONLY_KEY) === "1"; } catch { /* private window */ }

function setDueOnly(on) {
  DUE_ONLY = on;
  try { localStorage.setItem(DUEONLY_KEY, on ? "1" : "0"); } catch { /* private window */ }
  renderOutreach();
}

/* Due means: still no reply, and the follow-up date has arrived. Once someone
   has replied the follow-up is moot, so a replied row is never due however old
   the date on it is. */
function isDue(r) {
  return r.stage === "sent" && !!r.followup && r.followup <= today();
}

function outreachRows() {
  return Object.entries(outreach).map(([id, v]) => ({
    id,
    person: v.person || "", org: v.org || "", role: v.role || "",
    pool: v.pool || "other", channel: v.channel || "email",
    hook: v.hook || "", link: v.link || "",
    sent: v.sent || "", followup: v.followup || "",
    stage: STAGES.includes(v.stage) ? v.stage : "sent",
    // Promoted candidates carry these; a hand-typed contact has neither, and
    // the row just renders without the link.
    orcid: v.orcid || "", linkedin: v.linkedin || "",
  }));
}

function poolStats(rows) {
  const out = [];
  for (const [key, label] of POOLS) {
    const mine = rows.filter((r) => r.pool === key);
    if (!mine.length) continue;
    const replied = mine.filter((r) => ANSWERED.has(r.stage)).length;
    out.push({ key, label, sent: mine.length, replied,
               rate: Math.round((replied / mine.length) * 100) });
  }
  // Best is by rate, but a single reply out of one message is not evidence of
  // anything, so a pool needs at least three sent before it can win.
  const eligible = out.filter((p) => p.sent >= 3);
  const best = eligible.length ? Math.max(...eligible.map((p) => p.rate)) : -1;
  for (const p of out) p.best = p.sent >= 3 && p.rate === best && p.rate > 0;
  return out;
}

function renderOutreach() {
  const rows = outreachRows();
  const dir = OUT_SORT.dir, key = OUT_SORT.key;

  // Dead ends sort last whatever the chosen column, because they need nothing
  // and they would otherwise sit among the rows that do. Within the live rows
  // the default column is the follow-up date ascending, which puts whatever is
  // overdue at the top without having to special-case it.
  const sorted = rows.slice().sort((a, b) => {
    const ad = a.stage === "dead" ? 1 : 0, bd = b.stage === "dead" ? 1 : 0;
    if (ad !== bd) return ad - bd;
    // Blank dates sort last rather than first: an empty string compares below
    // every real date, which would otherwise bury the urgent rows.
    const av = String(a[key] || ""), bv = String(b[key] || "");
    if (!av && bv) return 1;
    if (av && !bv) return -1;
    return av.localeCompare(bv) * dir;
  });

  const due = rows.filter(isDue);
  const shown = DUE_ONLY ? sorted.filter(isDue) : sorted;

  const body = $("#outreachtable tbody");
  body.textContent = "";
  for (const r of shown) {
    const tr = el("tr");
    if (isDue(r)) tr.classList.add("due");
    if (r.stage === "dead") tr.classList.add("closed");

    const who = el("td", "who");
    // Having written to somebody, the next thing wanted is the way back to
    // them, so the name links to their profile where one was carried over.
    const profile = r.orcid || r.linkedin;
    if (profile) {
      const a = el("a", null, r.person);
      a.href = profile; a.target = "_blank"; a.rel = "noopener";
      a.title = r.orcid ? "ORCID profile" : "Search LinkedIn for this person";
      who.appendChild(a);
    } else {
      who.appendChild(el("span", null, r.person));
    }
    if (r.role) { who.appendChild(el("br")); who.appendChild(el("span", "muted", r.role)); }
    if (r.linkedin && r.orcid) {
      who.appendChild(el("br"));
      const row = el("span", "findrow");
      const a = el("a", null, "LinkedIn");
      a.href = r.linkedin; a.target = "_blank"; a.rel = "noopener";
      row.appendChild(a);
      who.appendChild(row);
    }
    tr.appendChild(who);

    const org = el("td");
    if (r.link) {
      const a = el("a", null, r.org);
      a.href = r.link; a.target = "_blank"; a.rel = "noopener";
      a.title = "The work you opened with";
      org.appendChild(a);
    } else org.textContent = r.org;
    tr.appendChild(org);

    const pool = el("td");
    pool.appendChild(el("span", "chip pool pool-" + r.pool, POOL_LABELS[r.pool] || r.pool));
    tr.appendChild(pool);

    tr.appendChild(el("td", "hook", r.hook));
    tr.appendChild(el("td", "when", r.sent));

    // The follow-up date is editable in place. Pushing one out by a few days
    // is the commonest edit in this table and it should not need a dialog.
    const fu = el("td", "when");
    const fin = el("input", "fdate");
    fin.type = "date"; fin.value = r.followup;
    fin.addEventListener("change", () => {
      outreachPatch(r.id, { followup: fin.value });
      renderOutreach();
    });
    fu.appendChild(fin);
    tr.appendChild(fu);

    const st = el("td");
    const sel = el("select", "stagesel s-" + r.stage);
    for (const s of STAGES) {
      const opt = el("option", null, STAGE_LABELS[s]);
      opt.value = s;
      if (s === r.stage) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener("change", () => {
      outreachPatch(r.id, { stage: sel.value });
      renderOutreach();
    });
    st.appendChild(sel);
    tr.appendChild(st);

    const rm = el("td");
    rm.appendChild(promptButton(() => ({
      person: r.person, role: r.role, org: r.org, pool: r.pool, hook: r.hook,
      channel: r.channel, roles: companyFacts(r.org).cards.map((c) => c.title),
    }), "prompt"));
    const btn = el("button", "rmbtn", "remove");
    btn.title = "Remove this contact";
    btn.addEventListener("click", () => {
      delete outreach[r.id];
      saveOutreach();
      renderOutreach();
    });
    rm.appendChild(btn);
    tr.appendChild(rm);

    body.appendChild(tr);
  }

  const week = addDays(today(), -7);
  const thisWeek = rows.filter((r) => r.sent && r.sent >= week).length;
  const waiting = rows.filter((r) => r.stage === "sent").length;
  const replied = rows.filter((r) => ANSWERED.has(r.stage)).length;
  const rate = rows.length ? Math.round((replied / rows.length) * 100) : 0;
  // Today first. A sitting that visibly ends is the answer to doing this
  // twenty times a day: an open-ended list is what makes it feel endless, and
  // the reply rate beside it is what makes it feel worth continuing.
  const sentToday = rows.filter((r) => r.sent === today()).length;
  $("#outreachsummary").textContent =
    `today: ${sentToday} sent` + (due.length ? `, ${due.length} to follow up` : "")
    + ` · ${rows.length} contact${rows.length === 1 ? "" : "s"}`
    + ` · ${thisWeek} this week · ${waiting} awaiting reply`
    + ` · ${replied} replied (${rate}%)`;
  $("#os-today").textContent = sentToday;
  $("#os-due").textContent = due.length ? due.length + " to follow up" : "";
  $("#os-total").textContent = rows.length;
  $("#os-week").textContent = thisWeek;
  $("#os-waiting").textContent = waiting;
  $("#os-rate").textContent = rate + "%";
  $("#os-replied").textContent = "· " + replied + " replied";

  const toggle = $("#outreachdueonly");
  toggle.hidden = due.length === 0;
  toggle.textContent = DUE_ONLY ? "Show all" : `Show ${due.length} due`;

  const pools = $("#outreachpools");
  pools.textContent = "";
  for (const p of poolStats(rows)) {
    const box = el("div", "poolstat" + (p.best ? " best" : ""));
    box.appendChild(el("b", null, p.rate + "%"));
    box.appendChild(el("span", null, `${p.label} · ${p.replied}/${p.sent}`));
    pools.appendChild(box);
  }

  $("#outreachempty").hidden = rows.length > 0;
  $("#outreachtable").hidden = shown.length === 0;
  document.querySelectorAll("#outreachtable th").forEach((th) => {
    th.classList.toggle("sorted", th.dataset.sort === key);
  });
}

/* ---- finding contacts from the page ----
   OpenAlex answers cross-origin reads with `access-control-allow-origin: *`,
   so the browser can query it directly. The one step it cannot do is the
   sponsorship join, which needs the whole 64,000-row DOL employer table and
   the institution-merge rules, so that is precomputed into data/sponsors.json
   by `jobradar publish` and fetched here on first search.

   The result: searching works on the live site with no local helper and no
   terminal, which is the whole point. */
const OPENALEX = "https://api.openalex.org/works";
// Mirrors contacts.SECTOR_TYPES. Overwritten by sponsors.json's meta on load,
// so the two cannot drift; this is only the shape before that arrives.
let SECTOR_TYPES = {
  industry: ["company"],
  nonprofit: ["nonprofit"],
  academic: ["education", "healthcare"],
  government: ["government", "facility"],
};
let CAP_BY_SECTOR = {
  education: "exempt", healthcare: "exempt", government: "exempt",
  facility: "exempt", nonprofit: "check", company: "subject",
};
let STRONG = { certified: 25, analyst: 3 };
let SPONSORS = null;        // fetched lazily; see loadSponsors

/* The browser half of contacts.simple_key. THIS IS A CONTRACT: it must stay
   character-for-character equivalent to the Python, or lookups silently miss
   and every employer reads as having no filing record.

   It is deliberately the dumb half. `employer_norm` also strips legal,
   geographic and descriptor suffixes against three vocabularies, and porting
   that is the trap that the institution-merge rules already demonstrated. The
   published index emits each employer under BOTH forms, so this dumb key
   still lands on an entry built with the clever one. */
function simpleKey(name) {
  let text = String(name || "").normalize("NFKD")
    // Strip combining marks. \p{M} needs the u flag and is the same class the
    // Python gets from unicodedata.combining.
    .replace(/\p{M}/gu, "")
    .toUpperCase()
    .replace(/&/g, " AND ")
    .replace(/[^A-Z0-9 ]+/g, " ");
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens[0] === "THE") tokens.shift();
  return tokens.join(" ");
}

/* Mirrors contacts.institution_variants: plainer spellings of one name, and
   the reason "Washington University in St. Louis" finds the entry written for
   "Washington University". */
// Trailing words that name a region or a legal wrapper rather than the
// employer. A directory writes "ABB Americas" where the filing table says
// "ABB", and that one word was the difference between 104 certified petitions
// and "no filing record".
const TRAILING_QUALIFIER = new Set(("AMERICAS AMERICA USA NA EMEA APAC LATAM GLOBAL "
  + "WORLDWIDE INTERNATIONAL GROUP HOLDINGS HOLDING CORPORATION CORP COMPANY "
  + "INCORPORATED INC LLC LLP LTD LIMITED PLC GMBH AG NV SA").split(" "));

function institutionVariants(name) {
  const out = [], seen = new Set();
  const noParens = String(name || "").replace(/\s*\([^)]*\)/g, "");
  const base = noParens.replace(/\s+(?:in|at)\s+[A-Z][\w.-]*(?:\s+[A-Z][\w.-]*){0,2}$/, "");
  const candidates = [name, noParens, base];
  // Then peel trailing region and legal words one at a time, never down to
  // nothing: at least one token always survives.
  let words = base.split(/\s+/).filter(Boolean);
  while (words.length > 1
         && TRAILING_QUALIFIER.has(words[words.length - 1].toUpperCase().replace(/[.,]/g, ""))) {
    words = words.slice(0, -1);
    candidates.push(words.join(" "));
  }
  for (const candidate of candidates) {
    const plain = String(candidate || "").replace(/^The\s+/i, "").trim();
    if (plain && !seen.has(plain.toLowerCase())) { seen.add(plain.toLowerCase()); out.push(plain); }
  }
  return out;
}

async function loadSponsors() {
  if (SPONSORS !== null) return true;
  try {
    const body = await fetch("data/sponsors.json", { cache: "force-cache" }).then((r) => {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
    SPONSORS = body.employers || {};
    const meta = body.meta || {};
    if (meta.sector_types) SECTOR_TYPES = meta.sector_types;
    if (meta.cap) CAP_BY_SECTOR = meta.cap;
    if (meta.strong_certified) {
      STRONG = { certified: meta.strong_certified, analyst: meta.strong_analyst };
    }
    return true;
  } catch (err) {
    SPONSORS = {};
    banner("Could not load the sponsorship data, so filing counts will be missing. "
           + "Run `python -m jobradar publish` to rebuild it.");
    return false;
  }
}

function sponsorFor(institution) {
  if (!SPONSORS) return null;
  for (const variant of institutionVariants(institution)) {
    const hit = SPONSORS[simpleKey(variant)];
    if (hit) return { certified: hit[0], analyst: hit[1] };
  }
  return null;
}

/* Tier, matching Contact.tier. Sponsorship is a gate rather than a gradient:
   once an employer clearly sponsors analysts, more filings do not make the
   person more worth writing to. Ranking on the raw count is what put Amazon's
   16,793 on top of every search. Thresholds come from sponsors.json. */
function sponsorTier(certified, analyst) {
  if (certified >= STRONG.certified && analyst >= STRONG.analyst) return 0;
  return certified >= 1 ? 1 : 2;
}

function sinceDate(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - Number(days || 548));
  return d.toISOString().slice(0, 10);
}

/* One OpenAlex page of works for a topic. Anonymous pool: the polite pool
   wants an email address in the query string and that is not mine to put into
   a third-party request. */
async function fetchWorks(topic, since) {
  const filter = [
    "title_and_abstract.search:" + topic,
    "from_publication_date:" + since,
    "authorships.institutions.country_code:us",
  ].join(",");
  const url = OPENALEX + "?filter=" + encodeURIComponent(filter)
    + "&per-page=100&sort=publication_date:desc"
    + "&select=id,doi,title,publication_year,publication_date,authorships";
  const r = await fetch(url);
  if (!r.ok) throw new Error("OpenAlex returned " + r.status);
  return (await r.json()).results || [];
}

/* The browser's version of contacts.find. The ranking and spread are ~30 lines
   duplicated from the Python, which is acceptable because it is arithmetic
   over published thresholds. The MERGE rules are not duplicated; they are
   baked into sponsors.json. */
async function searchContacts({ topic, sectors, positions, since }) {
  await loadSponsors();
  const allowed = new Set(sectors.flatMap((s) => SECTOR_TYPES[s] || []));
  const works = await fetchWorks(topic, sinceDate(since));

  const found = {};
  for (const work of works) {
    const title = (work.title || "").trim();
    if (!title) continue;
    for (const a of work.authorships || []) {
      if (!positions.includes(a.author_position)) continue;
      const author = a.author || {};
      const id = author.id || "";
      const person = (author.display_name || "").trim();
      if (!id || !person || found[id]) continue;
      for (const inst of a.institutions || []) {
        const name = (inst.display_name || "").trim();
        const type = (inst.type || "").trim();
        if (!name) continue;
        // The OpenAlex country filter is a property of the WORK, so a paper
        // with one US institution anywhere on it passes and a foreign
        // co-author's employer would be credited with US petitions. This cost
        // a round trip server-side; it must not come back here.
        if ((inst.country_code || "").toUpperCase() !== "US") continue;
        if (allowed.size && !allowed.has(type)) continue;
        const stats = sponsorFor(name);
        if (!stats) continue;      // no filing record, same as --min-filings 1
        found[id] = {
          "Author ID": id,
          "Person": person,
          "Their role": a.author_position === "last" ? "PI" : "first author",
          "Organisation": name,
          "Sector": type,
          "H-1B cap": CAP_BY_SECTOR[type] || "check",
          "Pool": (CAP_BY_SECTOR[type] || "check") === "subject" ? "author" : "capexempt",
          "Hook": work.publication_year ? `${title} (${work.publication_year})` : title,
          "Link": work.doi || work.id || "",
          "Published": work.publication_date || "",
          "Certified filings": String(stats.certified),
          "In analyst roles": String(stats.analyst),
          "ORCID": author.orcid || "",
          "_tier": sponsorTier(stats.certified, stats.analyst),
        };
        break;
      }
    }
  }

  // Tier, then newest paper first: "I read your paper from last month" is a
  // different message from one about work two years old.
  const rows = Object.values(found).sort((a, b) =>
    a._tier - b._tier
    || String(b.Published).localeCompare(String(a.Published))
    || a.Person.localeCompare(b.Person));

  // Not all from one employer. The first CLI run returned eight of ten
  // contacts at a single university, which is one option and a lot of names.
  const taken = {}, first = [], rest = [];
  for (const row of rows) {
    const org = row.Organisation;
    if ((taken[org] || 0) < 2) { taken[org] = (taken[org] || 0) + 1; first.push(row); }
    else rest.push(row);
  }
  return first.concat(rest).slice(0, 40);
}

/* ---- finding the person ----
   There is deliberately no email here. Nothing public and reliable provides
   one: OpenAlex carries no emails, Europe PMC's API returns none and refuses
   browser requests outright, and ORCID public emails were empty for every
   author sampled, because almost nobody marks them public. What is left is
   reading corresponding-author lines out of PDFs, which covers no industry
   paper at all, or generating firstname.lastname guesses against a company
   domain, which is an email harvester. These go to places the person chose to
   publish about themselves instead.

   LinkedIn has no public search API and scraping it risks the account doing
   the scraping, so this is the query she would type by hand, prefilled. */
function lookupLinks(c) {
  // OpenAlex suffixes company names with "(United States)", which matches
  // nothing on either site.
  const org = String(c.org || "").replace(/\s*\([^)]*\)/g, "").trim();
  const who = encodeURIComponent(`${c.person} ${org}`.trim()).replace(/%20/g, "+");
  return {
    linkedin: "https://www.linkedin.com/search/results/people/?keywords=" + who,
    // A Scholar profile shows a verified institutional email DOMAIN, which is
    // the closest legitimate thing to an address that exists without guessing.
    scholar: "https://scholar.google.com/citations?view_op=search_authors&mauthors=" + who,
    orcid: c.orcid || "",
  };
}

/* ---- pasting alumni off a directory page ----
   The terminal version of this lives in jobradar/outreach.py and is the more
   careful parser. This one is deliberately simpler, because it does not have to
   be right on its own: what it produces is shown in an editable table before
   anything is added, so a glance catches a mislabelled row.

   That is the trade made on purpose. The alternative was porting 150 lines of
   shape-matching logic that six bugs had already been found in, and keeping two
   copies of it honest forever. Five seconds of looking is a better guard than a
   second implementation. */

// Chrome a directory or LinkedIn page drags along with the rows.
const PASTE_NOISE = /^(?:\d+(?:st|nd|rd|th)(?:\s*degree)?|connect|message|follow|view profile|shared connections?|see more|load more|next|previous|results?|\d+\s+results?(?:\s+found)?|showing\b.*|page \d+(?:\s+of\s+\d+)?|sort by\b.*|filters?|clear all|[·•|])$/i;
// Words that mean a row is a table heading rather than somebody in it.
const PASTE_HEADING = new Set(("name names fullname full first last firstname lastname "
  + "title titles role roles position job company companies employer organisation "
  + "organization org class year grad graduation email emails address contact phone "
  + "location city state country degree degrees program major industry function level"
).split(" "));

function isHeadingRow(cells) {
  const filled = cells.filter(Boolean);
  if (filled.length < 2) return false;
  return filled.every((cell) => {
    const words = cell.toLowerCase().split(/[^a-z]+/).filter(Boolean);
    return words.length && words.every((w) => PASTE_HEADING.has(w));
  });
}

const PASTE_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PASTE_YEAR = /^(?:19[5-9]\d|20[0-4]\d)$/;

/* "HR Data Analyst at ABB Americas" is one cell holding two fields, which is
   how a directory writes a role and how LinkedIn writes a headline. Split on
   the LAST " at ", because the employer is the trailing part and a title can
   contain the word itself ("Manager at Large at Acme"). */
function splitRole(blob) {
  const text = String(blob || "").trim();
  const cut = text.toLowerCase().lastIndexOf(" at ");
  if (cut < 1) return { title: text, company: "" };
  return { title: text.slice(0, cut).trim(), company: text.slice(cut + 4).trim() };
}

/* One line holding a whole person: "Jordan Ellison x@y.com HR Data Analyst
   at ABB Americas". This is what a directory profile looks like once its
   segments are copied together, and without it the entire line was read as
   somebody's name. The address is the anchor: what precedes it is the name and
   what follows it is the role. */
function lineWithEmailToCells(line) {
  const found = String(line).match(PASTE_EMAIL);
  if (!found) return null;
  const before = line.slice(0, found.index).trim().replace(/[,;|]+$/, "");
  const after = line.slice(found.index + found[0].length).trim().replace(/^[,;|–-]+/, "");
  if (!before) return null;
  const role = splitRole(after);
  return [before, found[0], role.title, role.company].filter((c, i) => i < 2 || c);
}

/* One row of cells into a person, identified by shape rather than by column
   order: directory exports disagree about order, and guessing wrong swaps
   somebody's employer for their job title. */
function cellsToPerson(cells) {
  let clean = cells.map((c) => String(c || "").replace(/\u00a0/g, " ").trim()
                                .replace(/^[,;|\s]+|[,;|\s]+$/g, ""));
  clean = clean.filter((c) => c && !PASTE_NOISE.test(c));
  if (!clean.length || isHeadingRow(clean)) return null;

  let email = "";
  for (const cell of clean) {
    const found = cell.match(PASTE_EMAIL);
    if (found) { email = found[0]; break; }
  }
  const year = clean.find((c) => PASTE_YEAR.test(c)) || "";
  const rest = clean.filter((c) => c !== year && !(email && c.includes(email)));
  if (!rest.length) return null;
  // One field left is the employer, not the title: that is the field the
  // enrichment needs, and a wrong title costs a hook while a wrong employer
  // costs a wrong fact in the note.
  const [name, ...others] = rest;
  let title = others.length >= 2 ? others[0] : "";
  let company = others.length >= 2 ? others[1] : (others[0] || "");
  // A single remaining field that reads "Role at Employer" is both fields.
  if (!title && / at /i.test(company)) {
    const role = splitRole(company);
    title = role.title;
    company = role.company;
  } else if (title && !company && / at /i.test(title)) {
    const role = splitRole(title);
    title = role.title;
    company = role.company;
  }
  return { name, grad_year: year, email, title, company };
}

function parsePastedPeople(text) {
  const raw = String(text || "").split(/\r?\n/);
  const kept = raw.filter((ln) => ln.trim() && !PASTE_NOISE.test(ln.trim()));
  if (!kept.length) return [];

  for (const delim of ["\t", ","]) {
    const hits = kept.filter((ln) => ln.includes(delim));
    if (hits.length >= Math.max(1, Math.floor(kept.length / 2))) {
      // Returned even when empty: a delimited paste that yields nobody really
      // holds nobody, and falling through re-reads a heading row as one cell.
      return hits.map((ln) => cellsToPerson(ln.split(delim))).filter(Boolean);
    }
  }

  // Blocks separated by blank lines, else a fixed run of lines per person.
  const blocks = [];
  let current = [];
  for (const line of raw.map((l) => l.trim())) {
    if (!line) { if (current.length) { blocks.push(current); current = []; } continue; }
    if (!PASTE_NOISE.test(line)) current.push(line);
  }
  if (current.length) blocks.push(current);
  if (blocks.length > 1) {
    const out = blocks.map(cellsToPerson).filter(Boolean);
    if (out.length) return out;
  }
  const only = blocks[0] || kept.map((l) => l.trim());

  // Every line carries an address: one person per line, with the address as
  // the anchor between their name and their role.
  const withEmail = only.filter((ln) => PASTE_EMAIL.test(ln));
  if (withEmail.length && withEmail.length === only.length) {
    const out = only.map((ln) => cellsToPerson(lineWithEmailToCells(ln) || [ln]))
                    .filter(Boolean);
    if (out.length === only.length) return out;
  }

  /* A single short block holding one profile: name on one line, "Role at
     Employer" on another, the address on a third. The repeating-run check
     below needs at least two people to work from, so one profile on its own
     fell through and became three contacts, one per line.

     Only taken when the block actually carries a person-shaped signal — an
     address or an " at " role — because three bare names in a row are three
     people, not one person with a name, a title and an employer. */
  if (blocks.length === 1 && only.length >= 2 && only.length <= 4
      && only.some((ln) => PASTE_EMAIL.test(ln) || / at /i.test(ln))) {
    const person = cellsToPerson(only);
    if (person) return [person];
  }

  for (const size of [3, 2]) {
    if (only.length >= size * 2 && only.length % size === 0) {
      const groups = [];
      for (let i = 0; i < only.length; i += size) groups.push(only.slice(i, i + size));
      const out = groups.map(cellsToPerson).filter(Boolean);
      if (out.length === groups.length) return out;
    }
  }
  return only.map((line) => cellsToPerson([line])).filter(Boolean);
}

/* What the page already knows about their employer. No new data source: CARDS
   is the open-roles feed and SPONSORS the published filing index, both already
   loaded for the other two modes. */
function describeEmployer(company) {
  if (!company) return { text: "no employer given", roles: [] };
  const facts = companyFacts(company);
  const roles = facts.cards.slice(0, 4).map((c) => c.title);
  const bits = [];
  if (facts.certified != null) {
    bits.push(`${facts.certified} certified, ${facts.analyst || 0} in analyst roles`);
  } else {
    bits.push("no filing record");
  }
  bits.push(roles.length ? `${facts.cards.length} open role${facts.cards.length === 1 ? "" : "s"}`
                         : "no open roles in the feed");
  return { text: bits.join(" · "), roles };
}

/* Already written to? The page's own stores answer this better than the CLI
   ledger can: the tracker is the real record of who has been contacted. */
function alreadyKnown(person) {
  const email = (person.email || "").trim().toLowerCase();
  const pair = `${(person.name || "").trim().toLowerCase()}|${(person.company || "").trim().toLowerCase()}`;
  for (const v of Object.values(outreach)) {
    const vEmail = String(v.link || "").replace(/^mailto:/, "").trim().toLowerCase();
    if (email && vEmail === email) return "already in your outreach";
    if (`${String(v.person || "").trim().toLowerCase()}|${String(v.org || "").trim().toLowerCase()}` === pair) {
      return "already in your outreach";
    }
  }
  for (const c of Object.values(candidates)) {
    if (email && String(c.link || "").replace(/^mailto:/, "").toLowerCase() === email) {
      return "already on the list";
    }
    if (`${String(c.person || "").toLowerCase()}|${String(c.org || "").toLowerCase()}` === pair) {
      return "already on the list";
    }
  }
  return "";
}

let PASTED = [];

function renderPasteReview() {
  const body = $("#pastetable tbody");
  body.textContent = "";
  PASTED.forEach((person, i) => {
    const tr = el("tr");
    const dupe = alreadyKnown(person);
    if (dupe) tr.classList.add("dupe");
    for (const key of ["name", "title", "company", "email"]) {
      const td = el("td");
      const input = el("input");
      input.value = person[key] || "";
      input.placeholder = key === "name" ? "(blank to drop)" : "";
      input.addEventListener("input", () => {
        PASTED[i][key] = input.value;
        if (key === "company" || key === "name" || key === "email") renderPasteReview();
      });
      td.appendChild(input);
      tr.appendChild(td);
    }
    const known = el("td", "known");
    known.textContent = dupe || describeEmployer(person.company).text;
    tr.appendChild(known);
    const act = el("td");
    const rm = el("button", "rmbtn", "drop");
    rm.addEventListener("click", () => { PASTED.splice(i, 1); renderPasteReview(); });
    act.appendChild(rm);
    tr.appendChild(act);
    body.appendChild(tr);
  });

  const usable = PASTED.filter((p) => p.name && p.name.trim() && !alreadyKnown(p));
  const dupes = PASTED.filter((p) => alreadyKnown(p)).length;
  $("#pastesummary").textContent =
    `${usable.length} to add` + (dupes ? ` · ${dupes} already contacted` : "")
    + ` · ${PASTED.length} row${PASTED.length === 1 ? "" : "s"} read`;
  $("#pastereview").hidden = PASTED.length === 0;
}

/* The batch file the /outreach drafting skill reads. Written here so the whole
   paste-to-draft path stays in the browser: the terminal command produces the
   same shape, and this is a download rather than a file on disk. */
function batchMarkdown(people) {
  const stamp = today();
  const lines = [
    "<!-- A batch to draft. One block per person.",
    "",
    "Fill the `draft:` line under each person and nothing else. Keep each note",
    "under 120 words, plain text, one ask, and make the ask a short conversation",
    "rather than a job. If somebody has no usable hook, leave their draft empty",
    "and say so in `note:` — a generic message is worse than none.",
    "-->",
    "",
    `# Outreach batch ${stamp}`,
    "",
    `${people.length} to draft` + (PROFILE.school ? `, all alumni of ${PROFILE.school}` : ""),
    "",
  ];
  for (const person of people) {
    lines.push(`## ${person.name}`);
    for (const [label, value] of [["title", person.title], ["company", person.company],
                                  ["class of", person.grad_year], ["email", person.email]]) {
      if (value) lines.push(`- ${label}: ${value}`);
    }
    const info = describeEmployer(person.company);
    const facts = person.company ? companyFacts(person.company) : null;
    if (facts && facts.certified != null) {
      lines.push(`- sponsorship: ${facts.certified} certified H-1B filings`);
    } else if (person.company) {
      lines.push("- sponsorship: no filing record found");
    }
    if (info.roles.length) {
      lines.push("- open roles there now:");
      for (const role of info.roles) lines.push(`    - ${role}`);
    } else if (person.company) {
      lines.push("- open roles there now: none found in the feed");
    }
    lines.push("", "draft: ", "note: ", "");
  }
  return lines.join("\n");
}

/* ---- ways into a company ----
   The topic search finds people who publish, which is useless for most of the
   market: recruiters do not write papers. These are the people who can open a
   door, and the ordering is the opinion the feature exists to express.

   Nothing here is harvested. No ATS exposes a recruiter — Lever and Greenhouse
   job payloads carry no person field at all — and LinkedIn has no public
   search API, so scraping it would risk the account doing the scraping. Every
   link below is a search the reader completes by clicking.

   The school, its LinkedIn page and the reader's fields come from their
   profile; nothing here is anybody's in particular. */
const alumniToolUrl = () => PROFILE.schoolSlug
  ? `https://www.linkedin.com/school/${encodeURIComponent(PROFILE.schoolSlug)}/people/` : "";
// Who already does the job the reader wants, from their fields.
const peerTerms = () => {
  const t = JobOutreach.peerTitles(PROFILE.fields);
  return t.length ? t : ["analyst", "engineer"];
};

function liPeople(keywords) {
  return "https://www.linkedin.com/search/results/people/?keywords="
    + encodeURIComponent(keywords).replace(/%20/g, "+");
}

/* Everything the page already knows about one company. The sponsorship block
   on a card is preferred over the published index: it is what the Jobs tab
   shows for that company, and two different numbers for one employer would be
   worse than either. */
function companyFacts(company) {
  const want = String(company || "").trim().toLowerCase();
  const cards = CARDS.filter((c) => String(c.company || "").trim().toLowerCase() === want);
  const withSponsor = cards.find((c) => c.sponsorship && c.sponsorship.certified != null);
  let certified = null, analyst = null, signal = "";
  if (withSponsor) {
    certified = withSponsor.sponsorship.certified;
    analyst = withSponsor.sponsorship.analyst_certified;
    signal = withSponsor.sponsorship.signal || "";
  } else if (SPONSORS) {
    const hit = sponsorFor(company);
    if (hit) { certified = hit.certified; analyst = hit.analyst; }
  }
  // Queue entries carry the hiring manager's title, pulled out of the full
  // description when the brief was built. Only present with the helper up.
  const slugs = Object.values(QUEUE_ALL).filter(
    (e) => String(e.company || "").trim().toLowerCase() === want);
  const manager = (slugs.find((e) => e.hiring_manager) || {}).hiring_manager || "";
  const email = (slugs.find((e) => e.careers_email) || {}).careers_email || "";
  return { cards, certified, analyst, signal, manager, email };
}

/* The name a profile would actually say. Feed companies carry region and legal
   suffixes — "DoorDash USA", "AbbVie Inc." — and an exact-phrase search for
   those matches nobody, so take the shortest variant and drop the punctuation
   the peel leaves behind ("Gusto,"). */
function searchName(company) {
  const bare = String(company || "").replace(/\s*\([^)]*\)/g, "").trim();
  const variants = institutionVariants(bare);
  return ((variants[variants.length - 1] || bare) + "").replace(/[\s,.;]+$/, "");
}

function companyPaths(company) {
  const org = String(company || "").replace(/\s*\([^)]*\)/g, "").trim();
  const phrase = searchName(company);
  const f = companyFacts(company);
  const school = PROFILE.school;
  const peers = peerTerms();
  const alumni = !school ? [{
    title: "Alumni of your school",
    why: "The warmest path: an alum has a reason to reply. Add your school at "
       + "the top of this tab and the searches appear here.",
    pool: "alumni",
  }] : [
    {
      title: `${school} alumni at ${org}`,
      why: "The warmest path. A fellow graduate has a reason to reply.",
      // Not the alumni tool: /school/<slug>/people/ drops a keywords param it
      // does not recognise and shows the unfiltered page, so a deep link into
      // it goes nowhere. People search honours the query, and the quoted
      // school name keeps it to profiles that name the school.
      url: liPeople(`"${school}" "${phrase}"`),
      pool: "alumni",
    },
    alumniToolUrl() ? {
      title: "LinkedIn's alumni tool, filtered by hand",
      why: `The precise version of the search above, and the only way to get `
         + `it: the tool cannot be deep-linked. Open it, type ${phrase} into `
         + `"Where they work", and it lists alumni there with their titles.`,
      url: alumniToolUrl(),
      pool: "alumni",
    } : null,
    {
      title: `${org} alumni profiles on Google`,
      why: "Profile pages are public, so this returns names and titles without "
         + "a login. Worth a click because it fails differently from LinkedIn's "
         + "own search, which thins out or throttles.",
      url: "https://www.google.com/search?q="
           + encodeURIComponent(`site:linkedin.com/in "${school}" `
             + `"${phrase}" (${JobOutreach.orTerms(peers.map((t) => `"${t}"`))})`).replace(/%20/g, "+"),
      pool: "alumni",
    },
    JobOutreach.safeUrl(PROFILE.schoolDirectory) ? {
      title: `Your school's alumni directory`,
      why: `Search it for ${phrase}. Directories often carry an email address, `
         + "which LinkedIn does not. Paste the results under Paste alumni.",
      url: JobOutreach.safeUrl(PROFILE.schoolDirectory),
      pool: "alumni",
    } : null,
  ].filter(Boolean);
  const paths = [
    ...alumni,
    f.manager ? {
      title: `${f.manager} at ${org}`,
      why: "The posting names this title as who the role reports to, which "
         + "makes the search precise and the note specific.",
      url: liPeople(`${f.manager} ${org}`),
      pool: "hiring",
    } : {
      title: "Hiring manager",
      why: isOwner()
        ? "Not named in any posting you have tailored for this company. "
          + "Tailoring one picks the title up if the description states it."
        : "The postings here do not say who the role reports to. The peer "
          + "search below often finds the team instead.",
      pool: "hiring",
    },
    {
      title: `Recruiters at ${org}`,
      why: "In-house recruiters screen for the req. Lower conversion than a "
         + "referral, but they are the people whose job is to reply.",
      url: liPeople(`${org} recruiter`),
      pool: "recruiter",
    },
    {
      title: `People already doing the job at ${org}`,
      why: "A referral from a peer carries more weight internally than a cold "
         + "note to a recruiter, and they know what is open before it posts.",
      url: liPeople(`${org} ${JobOutreach.orTerms(peers)}`),
      pool: "other",
    },
    f.email ? {
      title: f.email,
      why: "Published in the posting for enquiries. Lowest yield of these, but "
         + "it costs one message.",
      url: "mailto:" + f.email,
      pool: "recruiter",
    } : {
      title: "Enquiries address",
      why: "None published. Accommodation and compliance addresses are "
         + "deliberately excluded: they are an accessibility channel, not a "
         + "route to a recruiter.",
      pool: "recruiter",
    },
  ];
  return { facts: f, paths };
}

function renderCompanyPaths(company) {
  const box = $("#comppaths");
  box.textContent = "";
  box.hidden = false;
  const { facts, paths } = companyPaths(company);
  const org = String(company || "").trim();

  const head = el("div", "compco");
  head.appendChild(el("b", null, org));
  if (facts.certified != null) {
    head.appendChild(el("span", "muted", `${facts.certified} certified H-1B filings`));
  } else {
    head.appendChild(el("span", "muted", "no filing record found"));
  }
  if (facts.signal) head.appendChild(el("span", "chip " + facts.signal, SPONSOR_LABELS[facts.signal] || facts.signal));
  box.appendChild(head);

  paths.forEach((p, i) => {
    const row = el("div", "path");
    row.appendChild(el("span", "pathnum", String(i + 1)));
    const body = el("div", "pathbody");
    body.appendChild(el("div", "t" + (p.url ? "" : " off"), p.title));
    body.appendChild(el("div", "why", p.why));
    row.appendChild(body);
    const act = el("div", "pathact");
    if (p.url) {
      const a = el("a", "go", p.url.startsWith("mailto:") ? "email" : "open");
      a.href = p.url; a.rel = "noopener";
      if (!p.url.startsWith("mailto:")) a.target = "_blank";
      act.appendChild(a);
      const log = el("button", "rmbtn", "log");
      log.title = "Start an outreach entry for this path";
      log.addEventListener("click", () => prefillOutreach({
        org: org, pool: p.pool, hook: p.title,
      }));
      act.appendChild(log);
      if (p.pool !== "recruiter" || !p.url.startsWith("mailto:")) {
        act.appendChild(promptButton(() => ({
          person: "", role: p.pool === "hiring" ? (facts.manager || "") : "", org, pool: p.pool,
          hook: "", roles: [...new Set(facts.cards.map((c) => c.title))],
        }), "prompt"));
      }
    }
    row.appendChild(act);
    box.appendChild(row);
  });

  if (facts.cards.length) {
    const ul = el("ul", "complist");
    ul.appendChild(el("li", "muted", "Roles you are tracking here, to name in the note:"));
    const seenTitles = new Set();
    const unique = facts.cards.filter((c) => !seenTitles.has(c.title) && seenTitles.add(c.title));
    for (const c of unique.slice(0, 6)) {
      const li = el("li");
      const a = el("a", null, c.title);
      a.href = c.url; a.target = "_blank"; a.rel = "noopener";
      li.appendChild(a);
      ul.appendChild(li);
    }
    box.appendChild(ul);
  }
}

/* Prefill rather than create. The name only exists after she clicks through,
   and writing a placeholder row would start inflating the reply rates that the
   candidate/outreach split exists to keep honest. */
function prefillOutreach({ org, pool, hook }) {
  $("#o_org").value = org || "";
  $("#o_hook").value = hook || "";
  if (pool && [...$("#o_pool").options].some((o) => o.value === pool)) $("#o_pool").value = pool;
  $("#o_person").value = "";
  $("#o_person").focus();
  banner("Find them on LinkedIn, then put the name in and press Log it.");
}

/* A button that copies a drafting prompt for one person. */
function promptButton(contact, label) {
  const b = el("button", "rmbtn", label || "Copy prompt");
  b.type = "button";
  b.title = "Copy a prompt that drafts a first note to them, for any AI assistant";
  b.addEventListener("click", async () => {
    const text = JobOutreach.draftPrompt(contact(), PROFILE, FIELD_LABELS);
    const ok = await copyText(text);
    banner(ok ? "Prompt copied. Paste it into the AI assistant you use, then edit what it writes."
              : "Could not copy. Your browser blocked the clipboard.");
  });
  return b;
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    // The clipboard API needs a secure context; fall back to a selection.
    const t = el("textarea"); t.value = text; document.body.appendChild(t); t.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    t.remove();
    return ok;
  }
}

/* The reader's school, for alumni searches and drafting prompts. */
function renderSchool() {
  $("#s_school").value = PROFILE.school;
  $("#s_slug").value = PROFILE.schoolSlug ? "linkedin.com/school/" + PROFILE.schoolSlug : "";
  $("#s_dir").value = PROFILE.schoolDirectory;
  $("#s_pitch").value = PROFILE.pitch;
  $("#schoolsummary").textContent = PROFILE.school
    ? [PROFILE.school, PROFILE.schoolSlug && "LinkedIn set", PROFILE.pitch && "bio set", "Stored locally"].filter(Boolean).join(" · ")
    : "Add your school, LinkedIn, and a one-line bio to personalize outreach drafts · Stored locally";
  $("#schoolbox").open = !PROFILE.school;
  const dir = JobOutreach.safeUrl(PROFILE.schoolDirectory);
  const src = $("#pastesource");
  src.textContent = "";
  if (dir) {
    const a = el("a", null, (PROFILE.school || "your school") + "'s alumni directory");
    a.href = dir; a.target = "_blank"; a.rel = "noopener";
    src.appendChild(a);
    src.appendChild(document.createTextNode(" or a LinkedIn alumni page"));
  } else src.textContent = "your school's alumni directory or its LinkedIn alumni page";
  refreshPoolLabels();
}

function wireSchool() {
  $("#schoolform").addEventListener("submit", (e) => {
    e.preventDefault();
    PROFILE = JobProfile.save(localStorage, Object.assign({}, PROFILE, {
      school: $("#s_school").value.trim(),
      schoolSlug: JobOutreach.schoolSlug($("#s_slug").value),
      schoolDirectory: JobOutreach.safeUrl($("#s_dir").value),
      pitch: $("#s_pitch").value.trim(),
    }));
    renderSchool();
    if (!$("#comppaths").hidden && $("#q_company").value) renderCompanyPaths($("#q_company").value);
    banner(PROFILE.school ? "Saved. Alumni searches now use " + PROFILE.school + "." : "Saved.");
  });
}

/* Companies worth contacting, from the jobs the reader saved or applied to:
   a likely cap-exempt employer first, then by H-1B history. A citizen gets
   them in the order they saved them. */
function savedCompanies() {
  const by = new Map();
  for (const key of Object.keys(tracker)) {
    const card = CARDS.find((c) => c.dedupe_key === key);
    if (!card || !card.company || (tracker[key] || {}).status === "dismissed") continue;
    if (!by.has(card.company)) by.set(card.company, card);
  }
  const rank = (c) => {
    const sp = c.sponsorship || {};
    return (sp.cap_exempt ? 1e6 : 0) + (sp.certified || 0);
  };
  const list = [...by.values()];
  if (JobScore.needsSponsorship(PROFILE)) list.sort((a, b) => rank(b) - rank(a));
  return list.map((c) => c.company);
}

function renderSavedCompanies() {
  const box = $("#compsaved");
  box.textContent = "";
  const names = savedCompanies().slice(0, 12);
  if (!names.length) {
    box.appendChild(el("p", "note", "Save jobs on the Jobs tab and their companies appear here."));
    return;
  }
  const total = savedCompanies().length;
  box.appendChild(el("span", "muted label", `From your ${total} tracked compan${total === 1 ? "y" : "ies"}:`));
  names.forEach((n) => {
    const b = el("button", "chipbtn", n);
    b.type = "button";
    b.addEventListener("click", () => { $("#q_company").value = n; renderCompanyPaths(n); });
    box.appendChild(b);
  });
}

function setCandMode(which) {
  const company = which === "company";
  const paste = which === "paste";
  $("#mode_topic").classList.toggle("on", which === "topic");
  $("#mode_company").classList.toggle("on", company);
  $("#mode_paste").classList.toggle("on", paste);
  $("#candsearch").hidden = which !== "topic";
  $("#compsearch").hidden = !company;
  $("#pastesearch").hidden = !paste;
  $("#comppaths").hidden = true;
  $("#compsaved").hidden = !company;
  if (company) renderSavedCompanies();
  $("#pastereview").hidden = !paste || PASTED.length === 0;
  $("#candidatestable").hidden = which !== "topic" || candidateRows().length === 0;
  if (company) {
    // Tracked companies first: a datalist of all 972 in the feed is a wall,
    // and the ones she is tracking are the ones she means.
    const seen = new Set();
    for (const key of Object.keys(tracker)) {
      const card = CARDS.find((c) => c.dedupe_key === key);
      if (card && card.company) seen.add(card.company);
    }
    for (const e of Object.values(QUEUE_ALL)) if (e.company) seen.add(e.company);
    const list = $("#companylist");
    list.textContent = "";
    for (const name of [...seen].sort()) {
      const opt = el("option");
      opt.value = name;
      list.appendChild(opt);
    }
    $("#compcount").textContent = seen.size
      ? `${seen.size} companies you are tracking, or type any other`
      : "Type any company";
  }
}

/* ---- the candidates panel ---- */
let CAND_SORT = { key: "analyst", dir: 1 };
const CAND_HIDE_KEY = "jobradar.candidates.hidden";
let CAND_HIDDEN = false;
try { CAND_HIDDEN = localStorage.getItem(CAND_HIDE_KEY) === "1"; } catch { /* private window */ }

function setCandHidden(on) {
  CAND_HIDDEN = on;
  try { localStorage.setItem(CAND_HIDE_KEY, on ? "1" : "0"); } catch { /* private window */ }
  renderCandidates();
}

/* Why the panel is empty, in words. Every failure used to return 0 and show
   the same blank panel, so "no contacts" could mean the helper was off, the
   helper was running an older build without the route, there were no CSVs on
   disk, or the fetch was blocked. Not being able to tell those apart is what
   made an empty panel impossible to debug. */
let CAND_STATUS = "";

async function loadCandidatesFromHelper() {
  if (!HELPER_UP) {
    CAND_STATUS = isOwner() ? "The local helper is not running, so saved contact files cannot be read. "
      + "Search above works without it." : "";
    return 0;
  }
  try {
    const r = await fetch(HELPER + "/api/contacts");
    if (r.status === 404) {
      CAND_STATUS = "The local helper is running an older build with no /api/contacts route. "
        + "Restart it: stop `jobradar serve` and start it again.";
      return 0;
    }
    if (!r.ok) {
      CAND_STATUS = `The local helper answered ${r.status} for /api/contacts.`;
      return 0;
    }
    const body = await r.json();
    const added = addCandidates(body.contacts || []);
    if (!(body.contacts || []).length) {
      CAND_STATUS = (body.skipped || []).length
        ? `Found ${body.skipped.length} contact file(s) that could not be read: `
          + body.skipped.join(", ")
        : "No contact files on disk yet. Search above, or run "
          + "`python -m jobradar contacts --topic \"...\"`.";
    } else {
      CAND_STATUS = "";
    }
    return added;
  } catch (err) {
    // Reached when the browser blocks the call rather than when the helper
    // refuses it, which is a different problem and needs saying differently.
    CAND_STATUS = "The browser blocked the call to the local helper. "
      + "Open localhost:8777 instead of the published site, or just use Search above.";
    return 0;
  }
}

/* Already-contacted people drop out of the panel. Matching is on the author id
   recorded at promotion, so a contact logged by hand with the same name does
   not accidentally hide a candidate. */
function promotedIds() {
  const out = new Set();
  for (const v of Object.values(outreach)) if (v && v.candidateId) out.add(v.candidateId);
  return out;
}

function candidateRows() {
  const gone = promotedIds();
  return Object.values(candidates)
    .filter((c) => !candDismissed.has(c.id) && !gone.has(c.id));
}

function renderCandidates() {
  const rows = candidateRows();
  const dir = CAND_SORT.dir, key = CAND_SORT.key;
  const sorted = rows.slice().sort((a, b) => {
    const av = a[key], bv = b[key];
    // Filing counts are numbers and want the biggest first; everything else is
    // text and wants A to Z.
    if (typeof av === "number" && typeof bv === "number") return (bv - av) * dir;
    return String(av || "").localeCompare(String(bv || "")) * dir;
  });

  const body = $("#candidatestable tbody");
  body.textContent = "";
  for (const c of sorted) {
    const tr = el("tr");

    const links = lookupLinks(c);
    const who = el("td", "who");
    // The name goes to their ORCID when there is one: a profile they curated
    // themselves, with employment history and often a personal site.
    if (links.orcid) {
      const a = el("a", null, c.person);
      a.href = links.orcid; a.target = "_blank"; a.rel = "noopener";
      a.title = "ORCID profile";
      who.appendChild(a);
    } else {
      who.appendChild(el("span", null, c.person));
    }
    if (c.role) { who.appendChild(el("br")); who.appendChild(el("span", "muted", c.role)); }
    who.appendChild(el("br"));
    const row = el("span", "findrow");
    for (const [label, href, title] of [
      ["LinkedIn", links.linkedin, "Search LinkedIn for this person"],
      ["Scholar", links.scholar, "Their Scholar profile shows a verified email domain"],
      ["paper", c.link, "The work to open with"],
    ]) {
      if (!href) continue;
      const a = el("a", null, label);
      a.href = href; a.target = "_blank"; a.rel = "noopener"; a.title = title;
      row.appendChild(a);
    }
    who.appendChild(row);
    tr.appendChild(who);

    // Plain text now that the paper has its own link in the row above.
    tr.appendChild(el("td", null, c.org));

    const cap = el("td");
    const label = { exempt: "cap-exempt", subject: "lottery", check: "check" }[c.cap] || c.cap;
    const chip = el("span", "chip cap-" + c.cap, label);
    if (c.cap === "check") chip.title = "Cap-exempt only if this is a research nonprofit";
    cap.appendChild(chip);
    tr.appendChild(cap);

    tr.appendChild(el("td", "num", c.analyst ? `${c.certified} / ${c.analyst}` : String(c.certified)));
    tr.appendChild(el("td", "hook", c.hook));

    const act = el("td", "act");
    const log = el("button", "logbtn", "Log it");
    log.title = "Record that you have written to this person";
    log.addEventListener("click", () => promoteCandidate(c.id));
    act.appendChild(log);
    const skip = el("button", "rmbtn", "skip");
    skip.title = "Remove from this list for good";
    skip.addEventListener("click", () => dismissCandidate(c.id));
    act.appendChild(skip);
    tr.appendChild(act);

    body.appendChild(tr);
  }

  const total = Object.keys(candidates).length;
  const exempt = rows.filter((c) => c.cap === "exempt").length;
  $("#candidatessummary").hidden = !rows.length;
  $("#candidatessummary").textContent = rows.length
    ? `${rows.length} contact${rows.length === 1 ? "" : "s"} to write to`
      + (exempt ? ` · ${exempt} cap-exempt` : "")
      + (total > rows.length ? ` · ${total - rows.length} already handled` : "")
    : "";

  const hide = $("#candidateshide");
  hide.hidden = rows.length === 0;
  hide.setAttribute("aria-expanded", CAND_HIDDEN ? "false" : "true");
  hide.setAttribute("aria-label", CAND_HIDDEN ? "Show the contacts list" : "Hide the contacts list");
  hide.title = hide.getAttribute("aria-label");
  $("#candidatesreload").hidden = !HELPER_UP;
  $("#candidatestable").hidden = rows.length === 0 || CAND_HIDDEN;
  // The explainer is for an empty list, not for a list you chose to collapse,
  // and it says what actually happened rather than a fixed sentence.
  const note = $("#candidatesempty");
  note.hidden = rows.length > 0;
  note.textContent = CAND_STATUS
    || "Search above to find people to write to. Nothing loaded yet.";
  document.querySelectorAll("#candidatestable th").forEach((th) => {
    th.classList.toggle("sorted", th.dataset.sort === key);
  });
}

/* Promotion is the one place a candidate becomes outreach. It goes through
   `outreachAdd` so the follow-up is scheduled by the same single code path
   that schedules it for a hand-typed contact. */
function promoteCandidate(id) {
  const c = candidates[id];
  if (!c) return;
  const sent = today();
  const links = lookupLinks(c);
  outreachAdd({
    person: c.person, org: c.org, role: c.role,
    pool: c.pool, channel: "email",
    hook: c.hook, link: c.link,
    sent, followup: addDays(sent, FOLLOWUP_DAYS),
    stage: "sent",
    // Carried over so the logged row can still reach them: after writing to
    // somebody the next thing wanted is the way back to their profile.
    orcid: c.orcid || "", linkedin: links.linkedin,
    // Keeps the panel and the table in agreement without matching on a name.
    candidateId: c.id,
  });
  candDismissed.add(id);
  saveDismissed();
  renderCandidates();
  renderOutreach();
}

function dismissCandidate(id) {
  candDismissed.add(id);
  saveDismissed();
  renderCandidates();
}

function outreachCsv() {
  const head = ["Person", "Role", "Organisation", "Pool", "Channel", "Hook",
                "Link", "Sent", "Follow up", "Stage"];
  const esc = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
  const lines = [head.map(esc).join(",")];
  for (const r of outreachRows()) {
    lines.push([r.person, r.role, r.org, POOL_LABELS[r.pool] || r.pool, r.channel,
                r.hook, r.link, r.sent, r.followup, STAGE_LABELS[r.stage]].map(esc).join(","));
  }
  return lines.join("\n");
}

async function showView(which) {
  const views = { jobs: "#list", tracker: "#tracker", outreach: "#outreach", visa: "#visa", resume: "#resume" };
  if (!(which in views)) which = "jobs";
  const jobs = which === "jobs";
  $("#viewjobs").classList.toggle("on", jobs);
  $("#viewtracker").classList.toggle("on", which === "tracker");
  $("#viewoutreach").classList.toggle("on", which === "outreach");
  $("#viewvisa").classList.toggle("on", which === "visa");
  $("#visa").hidden = which !== "visa";
  $("#viewresume").classList.toggle("on", which === "resume");
  $("#resume").hidden = which !== "resume";
  // The resume tab is a workspace: full width, its two panes scrolling apart.
  document.body.classList.toggle("view-resume", which === "resume");
  // The search, the filters and the drawer belong to the jobs view only.
  $("#list").hidden = !jobs;
  $("#jobshead").hidden = !jobs;
  if (!jobs) closeDetail();
  $("#tracker").hidden = which !== "tracker";
  $("#outreach").hidden = which !== "outreach";
  if (which === "tracker") {
    await loadQueueAll();
    renderTracker();
  } else if (which === "outreach") {
    // Paint from storage first, then top up from the helper. Awaiting the
    // fetch before the first render would push the whole view a microtask
    // later for no benefit: what is already stored can be shown immediately,
    // and most of the time the helper adds nothing to it.
    renderCandidates();
    renderOutreach();
    if ($("#mode_company").classList.contains("on")) setCandMode("company");
    if (await loadCandidatesFromHelper()) renderCandidates();
  } else if (which === "visa") {
    await loadVisaRules();
    renderVisa();
  } else if (which === "resume") {
    renderResumeTab();
    applyZoom();
  }
}

/* ---- tailored resumes and cover letters ----
   The reader's resume text, the job, and whatever their assistant wrote, all
   in this browser. docs/js/resume.js typesets and checks; this draws it. */
const RESUME_KEY = "jobradar.resume.v1";
let RESUME = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(RESUME_KEY) || "null") || {};
    return { text: v.text || "", jobId: v.jobId || "", jd: v.jd || {}, result: v.result || {} };
  } catch { return { text: "", jobId: "", jd: {}, result: {} }; }
})();
const saveResume = () => { try { localStorage.setItem(RESUME_KEY, JSON.stringify(RESUME)); } catch { /* full */ } };
let THEME = null;   // {tokens, css}

async function loadTheme() {
  if (THEME) return THEME;
  const [tokens, css] = await Promise.all([
    fetch("resume/tokens.json").then((r) => r.json()),
    fetch("resume/resume.css").then((r) => r.text()),
  ]);
  THEME = { tokens, css };
  return THEME;
}

function resumeJobs() {
  const ids = new Set(Object.keys(tracker).filter((k) => (tracker[k] || {}).status !== "dismissed"));
  const list = CARDS.filter((c) => ids.has(c.dedupe_key));
  const current = CARDS.find((c) => c.id === RESUME.jobId);
  if (current && !list.includes(current)) list.unshift(current);
  return list;
}
const resumeJob = () => CARDS.find((c) => c.id === RESUME.jobId) || null;

function renderResumeTab() {
  $("#r-resume").value = RESUME.text;
  $("#r-resumenote").textContent = RESUME.text.trim()
    ? `Saved in this browser: ${RESUME.text.trim().split(/\s+/).length} words.` : "";
  const sel = $("#r-job");
  sel.textContent = "";
  const jobs = resumeJobs();
  const none = el("option", null, jobs.length ? "Choose a saved job" : "Save a job on the Jobs tab, or pick one there");
  none.value = ""; sel.appendChild(none);
  jobs.forEach((c) => { const o = el("option", null, `${c.title} · ${c.company}`); o.value = c.id; sel.appendChild(o); });
  sel.value = RESUME.jobId && jobs.some((c) => c.id === RESUME.jobId) ? RESUME.jobId : "";
  $("#r-jd").value = RESUME.jd[RESUME.jobId] || "";
  $("#r-result").value = RESUME.result[RESUME.jobId || "_"] || "";
  renderResumeGap();
}

function renderResumeGap() {
  const box = $("#r-gap");
  box.textContent = "";
  const job = resumeJob();
  if (!job) return;
  const jd = RESUME.jd[job.id] || "";
  const a = el("a", null, "Open the posting to copy its description");
  a.href = job.url; a.target = "_blank"; a.rel = "noopener";
  box.appendChild(a);
  if (!RESUME.text.trim()) return;
  // Without the full description, the skills the feed found in the posting.
  const g = jd.trim()
    ? JobResume.gap(RESUME.text, jd, Object.keys(WEIGHTS || {}), job.company)
    : JobResume.gap(RESUME.text, (job.matched_skills || []).join(", "), job.matched_skills || [], job.company);
  const row = (label, items, cls) => {
    if (!items.length) return;
    const p = el("p", "note");
    p.appendChild(el("strong", null, label + " "));
    items.slice(0, 16).forEach(([t]) => p.appendChild(el("span", "tag " + cls, t)));
    box.appendChild(p);
  };
  row("On your resume, and asked for:", g.have, "have");
  row("Asked for, not on your resume (add only if true):", g.missing, "miss");
}

function resumePromptArgs() {
  const job = resumeJob() || {};
  const jd = RESUME.jd[job.id] || "";
  const g = RESUME.text.trim() && jd.trim() ? JobResume.gap(RESUME.text, jd, Object.keys(WEIGHTS || {}), job.company) : null;
  return { resume: RESUME.text, jd, job, g };
}

function showFindings(findings, notes, applied) {
  const box = $("#r-findings");
  box.textContent = "";
  const hard = findings.filter((f) => f.severity === "hard");
  const head = el("p", hard.length ? "rverdict bad" : "rverdict good",
    hard.length ? `${hard.length} thing${hard.length === 1 ? "" : "s"} to fix before you send it.`
                : "It meets the house style." + (findings.length ? " A few things worth a look:" : ""));
  box.appendChild(head);
  const ul = el("ul", "rlist");
  findings.forEach((f) => {
    const li = el("li", f.severity);
    li.appendChild(el("strong", null, f.severity === "hard" ? "Fix: " : "Look: "));
    li.appendChild(document.createTextNode((f.slot ? slotName(f.slot) + ": " : "") + f.message));
    ul.appendChild(li);
  });
  if (findings.length) box.appendChild(ul);
  if (applied && applied.length) box.appendChild(el("p", "note small", "To fit one page: " + applied.join(", ") + ". The type size is never reduced."));
  if (notes && notes.length) {
    box.appendChild(el("p", "note", "Your assistant's notes:"));
    const n = el("ul", "rlist");
    notes.forEach((t) => n.appendChild(el("li", null, t)));
    box.appendChild(n);
  }
}

function slotName(slot) {
  const m = slot.match(/^(exp|proj|skl|edu)\.(\d+)(?:\.b(\d+))?/);
  if (slot === "summary") return "Summary";
  if (!m) return slot;
  const kind = { exp: "Experience", proj: "Project", skl: "Skills row", edu: "Education" }[m[1]];
  return kind + " " + m[2] + (m[3] ? ", bullet " + m[3] : "");
}

async function renderResumeResult() {
  const text = $("#r-result").value;
  const json = JobResume.extractJson(text);
  const doc = JobResume.toDoc(json);
  const letter = doc ? null : JobResume.toLetter(json);
  if (!doc && !letter) {
    showFindings([{ severity: "hard", rule: "parse", message: "That does not look like the assistant's JSON reply. Paste the whole reply, including the part in braces { }.", slot: null }]);
    return;
  }
  const { tokens, css } = await loadTheme();
  const base = new URL("resume/", location.href).href;
  const job = resumeJob() || {};
  const frame = $("#r-frame");
  $("#r-empty").hidden = true;
  $("#r-preview").classList.add("on");
  if (doc) {
    const title = JobResume.fileStem(doc.identity.name, job, "Resume");
    const res = await JobResume.fit(frame, doc, tokens, css, base, title);
    res.metrics.fontOk = res.fontOk;
    showFindings(JobResume.check(doc, res.metrics, RESUME.text), doc.notes, res.applied);
    setFitBadge(res.metrics);
  } else {
    const ident = resumeIdentity();
    const title = JobResume.fileStem(ident.name, job, "CoverLetter");
    const when = new Date().toLocaleDateString("en-US", { day: "numeric", month: "long", year: "numeric" });
    const ok = await JobResume.renderInto(frame, JobResume.buildLetter(ident, letter, tokens, css, base, title, when), tokens.font_probe);
    const m = JobResume.measure(frame.contentDocument);
    const f = JobResume.checkLetter(letter, RESUME.text, RESUME.jd[job.id] || "");
    if (!m.fits) f.unshift({ severity: "hard", rule: "one_page", message: "runs past one page", slot: null });
    if (!ok) f.unshift({ severity: "hard", rule: "font_loaded", message: "the font did not load", slot: null });
    showFindings(f, letter.notes, []);
    setFitBadge(m);
  }
  $("#r-print").disabled = false;
  applyZoom();
}

/* "✓ Fits 1 page", or by how much it does not: the same measure the checks use. */
function setFitBadge(m) {
  const b = $("#r-fit");
  b.hidden = false;
  if (m.fits) { b.className = "chip strong"; b.textContent = "✓ Fits 1 page"; return; }
  const lines = Math.max(1, Math.round((m.bottom - JobResume.PAGE_BUDGET) / 13));
  b.className = "chip explicit_no";
  b.textContent = "Over by ~" + lines + " line" + (lines === 1 ? "" : "s");
}

/* Zoom: fitted to the pane until the reader picks a size. Only the preview is
   scaled; the page inside the frame, and so every measurement, is untouched. */
let ZOOM = null;
function applyZoom() {
  const pane = $("#r-preview");
  if (!pane) return;
  let z = ZOOM;
  if (z == null) {
    const avail = (pane.clientWidth || 860) - 56;
    z = Math.max(0.4, Math.min(1, Math.floor((avail / 816) * 20) / 20));
  }
  pane.style.setProperty("--zoom", z);
  $("#r-zoom").textContent = Math.round(z * 100) + "%";
  $("#r-zoomout").disabled = z <= 0.4;
  $("#r-zoomin").disabled = z >= 1.5;
}
function stepZoom(d) {
  const cur = parseFloat(getComputedStyle($("#r-preview")).getPropertyValue("--zoom")) || 1;
  ZOOM = Math.round(Math.max(0.4, Math.min(1.5, cur + d)) * 10) / 10;
  applyZoom();
}

/* A letter has no identity of its own: it takes the name and contact line
   from the last resume set in type for this job, or the first lines of the
   pasted resume. */
function resumeIdentity() {
  const fromResult = Object.values(RESUME.result).map((t) => JobResume.toDoc(JobResume.extractJson(t))).find(Boolean);
  if (fromResult) return fromResult.identity;
  const lines = RESUME.text.split(/\n/).map((l) => l.trim()).filter(Boolean);
  const email = (RESUME.text.match(/[\w.+-]+@[\w-]+\.[\w.]+/) || [""])[0];
  const phone = (RESUME.text.match(/\+?\d[\d\s().-]{7,}\d/) || [""])[0];
  return { name: lines[0] || "", phone, email, links: [] };
}

function wireResume() {
  $("#viewresume").addEventListener("click", () => showView("resume"));
  $("#r-resume").addEventListener("input", (e) => {
    RESUME.text = e.target.value; saveResume();
    $("#r-resumenote").textContent = RESUME.text.trim() ? `Saved in this browser: ${RESUME.text.trim().split(/\s+/).length} words.` : "";
    renderResumeGap();
  });
  $("#r-job").addEventListener("change", (e) => { RESUME.jobId = e.target.value; saveResume(); renderResumeTab(); });
  $("#r-jd").addEventListener("input", (e) => {
    if (!RESUME.jobId) return;
    RESUME.jd[RESUME.jobId] = e.target.value; saveResume(); renderResumeGap();
  });
  $("#r-result").addEventListener("input", (e) => {
    RESUME.result[RESUME.jobId || "_"] = e.target.value; saveResume();
  });
  const copy = async (text) => banner(await copyText(text)
    ? "Prompt copied. Paste it into your assistant, then paste its reply in step 4."
    : "Could not copy. Your browser blocked the clipboard.");
  $("#r-copyresume").addEventListener("click", () => {
    if (!RESUME.text.trim()) { banner("Paste your resume in step 1 first."); return; }
    copy(JobResume.tailorPrompt(resumePromptArgs()));
  });
  $("#r-copycover").addEventListener("click", () => {
    if (!RESUME.text.trim()) { banner("Paste your resume in step 1 first."); return; }
    copy(JobResume.coverPrompt(resumePromptArgs()));
  });
  $("#r-render").addEventListener("click", () => renderResumeResult());
  $("#r-zoomin").addEventListener("click", () => stepZoom(0.1));
  $("#r-zoomout").addEventListener("click", () => stepZoom(-0.1));
  $("#r-zoom").addEventListener("dblclick", () => { ZOOM = null; applyZoom(); });
  window.addEventListener("resize", () => { if (ZOOM == null && !$("#resume").hidden) applyZoom(); });
  $("#r-print").addEventListener("click", () => {
    const w = $("#r-frame").contentWindow;
    if (w) { w.focus(); w.print(); }
  });
}

function tailorFor(card) {
  RESUME.jobId = card.id; saveResume();
  showView("resume");
}

/* ---- visa dates ----
   Works out the reader's own deadlines from the dates they enter and
   data/visa_rules.json, where every limit lives beside its official source.
   The arithmetic is docs/js/visa.js; this only draws it. */
let VISA_RULES = null;
let VISA = JobVisa.load(window.localStorage);
const VISA_FIELDS = ["programEnd", "optDso", "optStart", "optEnd", "stemDso", "stemEnd"];

async function loadVisaRules() {
  if (VISA_RULES) return;
  try { VISA_RULES = await fetch("data/visa_rules.json", { cache: "no-cache" }).then((r) => r.json()); }
  catch { VISA_RULES = null; }
}

const longDate = (s) => s ? new Date(JobVisa.parse(s)).toLocaleDateString(undefined,
  { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" }) : "";
const inDays = (n) => n === 0 ? "today" : n === 1 ? "tomorrow" : "in " + n + " days";

function visaStage() {
  if (PROFILE.sponsorship === "other_visa") return "other";
  return PROFILE.f1Stage || "student";
}

/* The numbers a rule turns on (90 days, 24 months, $100,000), set in mono so
   they can be found at a glance. */
function withFigures(text) {
  const f = document.createDocumentFragment();
  text.split(/(\$[\d,]+|\b\d+ (?:days|months|hours)\b)/).forEach((part, i) => {
    f.appendChild(i % 2 ? el("strong", "fig", part) : document.createTextNode(part));
  });
  return f;
}

function ruleNote(key) {
  const r = VISA_RULES.rules[key];
  const p = el("p", "rule");
  const t = el("span");
  t.appendChild(withFigures(r.text));
  p.appendChild(t);
  const a = el("a", "srclink", "Source ↗");
  a.href = r.source; a.target = "_blank"; a.rel = "noopener";
  a.setAttribute("aria-label", "Source: " + new URL(r.source).hostname);
  p.appendChild(a);
  return p;
}

/* opts.size: "half" pairs with the next half card, "full" spans the row.
   opts.aside: a node for the right of the title row. */
function visaCard(title, headline, tone, keys, extra, opts = {}) {
  const c = el("section", "vcard " + (opts.size || "full") + (tone ? " " + tone : ""));
  const top = el("div", "vtop");
  top.appendChild(el("h3", null, title));
  if (opts.aside) top.appendChild(opts.aside);
  c.appendChild(top);
  if (headline) c.appendChild(el("p", "vhead", headline));
  (extra || []).forEach((n) => c.appendChild(typeof n === "string" ? el("p", "vtext", n) : n));
  if (keys && keys.length) {
    const rules = el("div", "rules");
    keys.forEach((k) => rules.appendChild(ruleNote(k)));
    c.appendChild(rules);
  }
  return c;
}

const CHECK_ICON = '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5.6 8.2l1.7 1.7 3.2-3.4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function meterNode(used, limit) {
  const meter = el("div", "meter"), bar = el("span");
  bar.style.width = used == null ? "0%" : Math.min(100, Math.round(100 * used / limit)) + "%";
  meter.appendChild(bar);
  meter.setAttribute("role", "img");
  meter.setAttribute("aria-label", used == null ? "No days counted yet" : used + " of " + limit + " days used");
  return meter;
}

/* Short dates for the H-1B timeline: "Mar 1–31, 2027", "By Mar 31", "Apr 1". */
const md = (d, year) => new Date(JobVisa.parse(d)).toLocaleDateString("en-US",
  { timeZone: "UTC", month: "short", day: "numeric", ...(year ? { year: "numeric" } : {}) });
function shortRange(a, b) {
  const [ya, ma] = a.split("-"), [yb, mb] = b.split("-");
  if (ya === yb && ma === mb) return md(a) + "–" + Number(b.split("-")[2]) + ", " + ya;
  return md(a) + " – " + md(b, true);
}
function h1bTimeline(s) {
  const steps = [
    [shortRange(s.registrationOpens, s.registrationCloses), "Registration" + (s.estimated ? " (expected)" : "")],
    ["By " + md(s.selectionBy), "Selection"],
    [md(s.petitionsOpen), "Petitions open"],
    [md(s.start, true), "Work starts"],
  ];
  const ol = el("ol", "timeline");
  steps.forEach(([d, label], i) => {
    const li = el("li", i === 3 ? "last" : null);
    li.appendChild(el("strong", "mono", d));
    li.appendChild(el("span", null, label));
    ol.appendChild(li);
  });
  return ol;
}

function visaPlan(on) {
  const R = VISA_RULES, V = VISA, stage = visaStage();
  const cards = [], events = [];
  const ev = (date, title, note) => { if (date) events.push({ date, title, note }); };

  // Once OPT has started, when to apply for it is history.
  if (stage === "student" || (stage === "opt" && !V.optStart)) {
    const w = JobVisa.optWindow(R, V.programEnd, V.optDso, on);
    if (!w) cards.push(visaCard("When to apply for OPT", "Enter your program end date to see your window.", "", ["opt_apply_before_days", "opt_apply_after_days"], [], { size: "half" }));
    else {
      const head = w.state === "upcoming" ? "Your window opens " + longDate(w.opens) + ", " + inDays(w.days) + "."
        : w.state === "open" ? "Your window is open. Apply by " + longDate(w.closes) + " (" + inDays(w.days) + ")."
        : "Your window closed on " + longDate(w.closes) + ".";
      const extra = ["Ask for a start date no later than " + longDate(w.latestStart) + "."];
      if (w.dsoLimit) extra.unshift("Your DSO recommended you, so USCIS must receive the application by " + longDate(w.dsoLimit) + ".");
      cards.push(visaCard("When to apply for OPT", head, w.state === "open" ? "now" : w.state === "closed" ? "late" : "", ["opt_apply_before_days", "opt_apply_after_days", "opt_dso_file_within_days"], extra, { size: "half" }));
      ev(w.opens, "OPT application window opens", "Post-completion OPT, Form I-765");
      ev(w.closes, "Last day to file for OPT", "USCIS must receive Form I-765 by today");
    }
  }
  if (stage === "student") {
    cards.push(visaCard("Internships while you study",
      "Paid internships and co-ops during your program usually need CPT, which your school's DSO authorizes. Ask them before you accept an offer.", "", [],
      [jumpToKinds()], { size: "half" }));
  }

  if (stage === "opt" || stage === "stem_opt") {
    const stem = stage === "stem_opt";
    const authEnd = stem ? V.stemEnd : V.optEnd;
    const u = JobVisa.unemployment(R, V.optStart, authEnd, V.jobs, stem, on);
    const limit = VISA_RULES.rules[stem ? "unemployment_stem_days" : "unemployment_opt_days"].value;
    const count = (used) => el("span", "vcount mono", (used == null ? "–" : used) + " / " + limit + " days used");
    if (!u) cards.push(visaCard("Days without a job", "Enter your OPT start date to count them.", "", [stem ? "unemployment_stem_days" : "unemployment_opt_days"],
      [meterNode(null, limit)], { size: "half", aside: count(null) }));
    else {
      const head = u.over ? u.used + " days used: over the " + u.limit + "-day limit. Talk to your DSO now."
        : u.used + " of " + u.limit + " days used. " + u.left + " left.";
      const extra = [u.employedToday ? "You have a job logged for today, so the count is paused."
        : u.runsOutOn ? "Without a job, your last allowed day is " + longDate(u.runsOutOn) + "."
        : u.lastsToEnd ? "Your days left last past the end of this OPT period." : ""].filter(Boolean);
      extra.unshift(meterNode(u.used, u.limit));
      cards.push(visaCard("Days without a job", head, u.over ? "late" : u.left <= 30 ? "warn" : "", [stem ? "unemployment_stem_days" : "unemployment_opt_days", "employment_min_hours"], extra,
        { size: "half", aside: count(u.used) }));
      if (!u.employedToday && u.runsOutOn && !u.over) ev(u.runsOutOn, "Last allowed day without a job (OPT)", u.left + " unemployment days left as of " + on);
    }
  }

  if (stage === "opt") {
    const w = JobVisa.stemWindow(R, V.optEnd, V.stemDso, on);
    const check = el("ul", "checklist");
    R.rules.stem_requirements.value.forEach((t) => {
      const li = el("li"); li.innerHTML = CHECK_ICON; li.appendChild(el("span", null, t)); check.appendChild(li);
    });
    check.setAttribute("aria-label", "What the extension requires");
    if (!w) cards.push(visaCard("STEM OPT extension", "Enter your OPT end date to see when to apply.", "", ["stem_apply_before_days", "stem_requirements"], [check]));
    else {
      const head = w.state === "upcoming" ? "You can apply from " + longDate(w.opens) + ", " + inDays(w.days) + "."
        : w.state === "open" ? "You can apply now. File by " + longDate(w.closes) + " (" + inDays(w.days) + ")."
        : "The window closed on " + longDate(w.closes) + ".";
      const extra = [check, "If approved it runs " + longDate(w.stemStart) + " to " + longDate(w.stemEnd) + "."];
      cards.push(visaCard("STEM OPT extension", head, w.state === "open" ? "now" : "", ["stem_apply_before_days", "stem_dso_file_within_days", "stem_extension_months", "stem_keep_working_days", "stem_requirements"], extra));
      ev(w.opens, "STEM OPT application window opens", "Form I-765, with your I-983 training plan");
      ev(w.closes, "Last day to file for STEM OPT", "File before your OPT EAD expires");
    }
  }

  // H-1B, for everyone who needs sponsorship.
  const s = JobVisa.h1bSeason(R, on);
  const authEnd = stage === "stem_opt" ? V.stemEnd : stage === "opt" ? V.optEnd : "";
  const extra = [
    h1bTimeline(s),
    (s.estimated ? "Expected dates: USCIS has not announced this year's yet. " : "")
      + "Your employer registers, not you.",
  ];
  const gap = JobVisa.capGap(s, authEnd);
  if (gap === "capgap") extra.push("Your work authorization ends before " + longDate(s.start) + ". If you are selected and your employer files while it is still valid, the cap-gap keeps you working until then.");
  if (gap === "ends_before_filing") extra.push("Your work authorization ends before employers can file on " + longDate(s.petitionsOpen) + ", so the cap-gap would not cover you." + (stage === "opt" ? " The STEM OPT extension, if you qualify, would." : " Talk to your DSO about your options."));
  if (gap === "lasts") extra.push("Your work authorization lasts past " + longDate(s.start) + ", so you would not need the cap-gap.");
  cards.push(visaCard("H-1B for fiscal year " + s.fiscalYear, null, "",
    stage === "other" ? ["h1b_weighted_selection", "h1b_cap_exempt", "h1b_entry_fee"]
                      : ["h1b_weighted_selection", "cap_gap_until", "h1b_cap_exempt", "h1b_entry_fee"], extra));
  ev(s.registrationOpens, "H-1B registration opens" + (s.estimated ? " (estimated)" : ""), "Ask your employer whether they will register you");
  ev(s.start, "H-1B cap employment can start", "FY " + s.fiscalYear);

  if (authEnd) {
    const g = JobVisa.graceEnd(R, authEnd);
    cards.push(visaCard("If your work authorization ends", "Your grace period would run until " + longDate(g) + ".", "", ["grace_days"], [], { size: "half" }));
    ev(authEnd, (stage === "stem_opt" ? "STEM OPT" : "OPT") + " work authorization ends", "");
    ev(g, "60-day grace period ends", "");
  }
  return { cards, events };
}

function jumpToKinds() {
  const b = el("button", "btn", "Show internships and co-ops");
  b.type = "button";
  b.addEventListener("click", () => {
    state.kinds = new Set(["internship", "co-op"].filter((k) => PROFILE.kinds.includes(k)));
    if (!state.kinds.size) state.kinds = new Set(["internship", "co-op"]);
    renderRail(); showView("jobs"); render();
  });
  return b;
}

function renderVisa() {
  const box = $("#visacards");
  box.textContent = "";
  if (!VISA_RULES) { box.appendChild(el("p", "note", "Could not load the visa rules. Try reloading the page.")); return; }
  $("#visareviewed").textContent = "· Rules checked " + longDate(VISA_RULES.reviewed) + ".";
  const stage = visaStage();
  document.querySelectorAll("#visaform [data-for]").forEach((n) => { n.hidden = !n.dataset.for.split(" ").includes(stage); });
  $("#visaform").hidden = stage === "other";
  VISA_FIELDS.forEach((k) => { const i = $("#v-" + k); if (i && i !== document.activeElement) i.value = VISA[k] || ""; });
  renderVisaJobs();
  const { cards, events } = visaPlan(JobVisa.today());
  // A half card with no half card beside it takes the whole row.
  for (let i = 0; i < cards.length; i++) {
    if (!cards[i].classList.contains("half")) continue;
    if (cards[i + 1] && cards[i + 1].classList.contains("half")) { i++; continue; }
    cards[i].classList.replace("half", "full");
  }
  cards.forEach((c) => box.appendChild(c));
  $("#visaics").disabled = !events.length;
  $("#visaics").onclick = () => {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
    const blob = new Blob([JobVisa.ics(events, stamp)], { type: "text/calendar" });
    const a = el("a"); a.href = URL.createObjectURL(blob); a.download = "visa-dates.ics"; a.click();
    URL.revokeObjectURL(a.href);
  };
}

function renderVisaJobs() {
  const box = $("#v-jobs");
  box.textContent = "";
  VISA.jobs.forEach((j, i) => {
    const row = el("div", "vjob");
    const mk = (k, label) => {
      const l = el("label", null, label + " ");
      const inp = el("input"); inp.type = "date"; inp.value = j[k] || "";
      inp.addEventListener("change", () => { j[k] = inp.value; JobVisa.save(localStorage, VISA); renderVisa(); });
      l.appendChild(inp); return l;
    };
    row.appendChild(mk("start", "From"));
    row.appendChild(mk("end", "To"));
    const rm = el("button", "linkbtn", "Remove"); rm.type = "button";
    rm.setAttribute("aria-label", "Remove job " + (i + 1));
    rm.addEventListener("click", () => { VISA.jobs.splice(i, 1); JobVisa.save(localStorage, VISA); renderVisa(); });
    row.appendChild(rm);
    box.appendChild(row);
  });
}

function wireVisa() {
  $("#viewvisa").addEventListener("click", () => showView("visa"));
  VISA_FIELDS.forEach((k) => $("#v-" + k).addEventListener("change", (e) => {
    VISA[k] = e.target.value; JobVisa.save(localStorage, VISA); renderVisa();
  }));
  $("#v-addjob").addEventListener("click", () => {
    VISA.jobs.push({ start: JobVisa.today(), end: "" }); JobVisa.save(localStorage, VISA); renderVisa();
  });
}

/* ---- the reader's profile ----
   Onboarding asks three things: do you need sponsorship, what fields, where.
   The answers decide which job files load, how each job is scored and what is
   set aside. Shown on a first visit and from "Change your answers". */
const fieldIds = () => Object.keys(FIELD_LABELS);

function buildChips(id, group, entries) {
  const box = $("#" + id);
  box.textContent = "";
  entries.forEach(([value, label]) => {
    const b = el("button", "chipbtn");
    b.type = "button"; b.dataset.v = value; b.dataset.group = group;
    b.appendChild(el("span", null, label));
    b.appendChild(el("span", "count"));
    const sync = () => {
      const on = state[group].has(value);
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    };
    b.addEventListener("click", () => {
      state[group].has(value) ? state[group].delete(value) : state[group].add(value);
      sync(); render();
    });
    sync();
    box.appendChild(b);
  });
}

/* The chips for what is loaded: the reader's fields, and the job types. */
function renderRail() {
  const present = new Set(CARDS.map((c) => c.field || "data"));
  const fields = (PROFILE.fields.length ? PROFILE.fields : [...present]).filter((f) => present.has(f));
  buildChips("fieldchips", "fields", fields.map((f) => [f, FIELD_LABELS[f] || f]));
  $("#fieldpill").hidden = fields.length < 2;
  buildChips("kindchips", "kinds", JobProfile.KINDS.filter(([k]) => PROFILE.kinds.includes(k)));
  $("#profilesummary").textContent = JobProfile.summary(PROFILE, FIELD_LABELS);
  renderProfilePill();
  $("#nearwrap").hidden = !PROFILE.cities.length;
  $("#sponsorbox").hidden = !JobScore.needsSponsorship(PROFILE);
  // E-Verify only once some posting in the feed mentions it; until then the
  // switch that matters to a sponsored reader is "has sponsored before".
  const hasEverify = CARDS.some((c) => c.everify);
  $("#everifywrap").hidden = !(hasEverify && PROFILE.sponsorship === "f1");
  $("#sponsorwrap").hidden = !$("#everifywrap").hidden || !JobScore.needsSponsorship(PROFILE);
  if ($("#everifywrap").hidden && state.everify) { state.everify = false; $("#everifyonly").checked = false; }
  if ($("#sponsorwrap").hidden && state.sponsoronly) { state.sponsoronly = false; $("#sponsoronly").checked = false; }
  $("#viewvisa").hidden = !JobScore.needsSponsorship(PROFILE);
  if (!$("#visa").hidden) renderVisa();
  renderCounts();
}

/* "F-1 · Data · US · Edit": the reader's three answers, short. */
function renderProfilePill() {
  const b = $("#editprofile");
  b.textContent = "";
  if (!JobProfile.isComplete(PROFILE)) { b.appendChild(el("strong", null, "Set up your search")); return; }
  const who = { citizen: "Citizen", f1: "F-1", other_visa: "Visa" }[PROFILE.sponsorship] || "";
  const f = PROFILE.fields.map((x) => FIELD_LABELS[x] || x.charAt(0).toUpperCase() + x.slice(1));
  const field = f.length ? String(f[0]).split(/[ ,/&]/)[0] + (f.length > 1 ? " +" + (f.length - 1) : "") : "";
  const where = PROFILE.cities.length ? PROFILE.cities[0] + (PROFILE.cities.length > 1 ? " +" + (PROFILE.cities.length - 1) : "") : "US";
  [who, field, where].filter(Boolean).forEach((t) => { b.appendChild(el("span", "mono", t)); b.appendChild(el("span", "sep", "·")); });
  b.appendChild(el("strong", null, "Edit"));
}

function renderHiddenLine() {
  const reasons = {};
  CARDS.forEach((c) => {
    if (c.status !== "open" || c.added) return;
    const why = JobProfile.hiddenReason(c, PROFILE);
    if (why) reasons[why] = (reasons[why] || 0) + 1;
  });
  const total = Object.values(reasons).reduce((a, b) => a + b, 0);
  $("#hiddenbox").hidden = !total;
  if (!total) return;
  const parts = Object.entries(reasons).sort((a, b) => b[1] - a[1]).map(([r, n]) => r + " (" + n + ")");
  $("#hiddenline").textContent = total + " set aside for you. " + parts.join(" · ");
  $("#showhidden").textContent = state.showhidden ? "Hide them again" : "Show them";
}

/* Load the job files for the reader's fields. Before onboarding, or against a
   publish from before fields existed, the single jobs.json. */
async function loadJobs(opts) {
  const fields = (META.fields || []).map((f) => f.id);
  const wanted = PROFILE.fields.filter((f) => fields.includes(f));
  if (!JobProfile.isComplete(PROFILE) || !wanted.length) {
    return fetch("data/jobs.json", opts).then((r) => r.json());
  }
  const lists = await Promise.all(wanted.map((f) =>
    fetch("data/jobs/" + f + ".json", opts).then((r) => r.json()).catch(() => [])));
  const seen = new Set();
  return lists.flat().filter((c) => c && c.id && !seen.has(c.id) && seen.add(c.id));
}

async function loadWeights(opts) {
  try {
    const list = await fetch("data/skills.json", opts).then((r) => r.json());
    const map = {};
    (Array.isArray(list) ? list : []).forEach((s) => { if (s && s.name) map[s.name] = s.weight; });
    WEIGHTS = Object.keys(map).length ? map : null;
    const dl = $("#ob-skilllist");
    if (dl && WEIGHTS) { dl.textContent = ""; Object.keys(map).sort().forEach((n) => { const o = el("option"); o.value = n; dl.appendChild(o); }); }
  } catch { WEIGHTS = null; }
}

let OB_STEP = 1;
function obShow(step) {
  OB_STEP = step;
  document.querySelectorAll(".obstep").forEach((f) => { f.hidden = +f.dataset.step !== step; });
  document.querySelectorAll(".obsteps li").forEach((li, i) => li.classList.toggle("on", i < step));
  $("#ob-back").hidden = step === 1;
  $("#ob-next").hidden = step === 3;
  $("#ob-done").hidden = step !== 3;
  $("#ob-error").textContent = "";
  const first = $(`.obstep[data-step="${step}"] input, .obstep[data-step="${step}"] select`);
  if (first && first.focus) first.focus();
}

function obRadio(box, name, entries, checked) {
  box.textContent = "";
  entries.forEach(([value, label]) => {
    const l = el("label", "obopt");
    const i = el("input"); i.type = "radio"; i.name = name; i.value = value; i.checked = value === checked;
    l.appendChild(i); l.appendChild(el("span", null, label));
    box.appendChild(l);
  });
}
function obChecks(box, entries, checked) {
  box.textContent = "";
  entries.forEach(([value, label]) => {
    const l = el("label", "obopt");
    const i = el("input"); i.type = "checkbox"; i.value = value; i.checked = checked.includes(value);
    l.appendChild(i); l.appendChild(el("span", null, label));
    box.appendChild(l);
  });
}
const obChecked = (sel) => [...document.querySelectorAll(sel + " input:checked")].map((i) => i.value);
const splitList = (v) => v.split(",").map((x) => x.trim()).filter(Boolean);

function openOnboarding() {
  const p = PROFILE;
  obRadio($("#ob-sponsor"), "ob-sponsor", JobProfile.SPONSORSHIP, p.sponsorship);
  const stage = $("#ob-f1stage"); stage.textContent = "";
  JobProfile.F1_STAGES.forEach(([v, label]) => { const o = el("option", null, label); o.value = v; stage.appendChild(o); });
  if (p.f1Stage) stage.value = p.f1Stage;
  $("#ob-f1").hidden = p.sponsorship !== "f1";
  const fields = (fieldIds().length ? fieldIds().map((f) => [f, FIELD_LABELS[f]]) : [["data", "Data & analytics"]])
    .sort((a, b) => a[1].localeCompare(b[1]));
  obChecks($("#ob-fields"), fields, p.fields);
  const deg = $("#ob-degree"); deg.textContent = "";
  [["", "Choose"]].concat(JobProfile.DEGREES).forEach(([v, label]) => { const o = el("option", null, label); o.value = v; deg.appendChild(o); });
  deg.value = p.degree || "";
  $("#ob-grad").value = p.gradDate || "";
  $("#ob-cities").value = p.cities.join(", ");
  $("#ob-remote").checked = p.remoteOk;
  obChecks($("#ob-kinds"), JobProfile.KINDS, p.kinds);
  $("#ob-skills").value = p.skills.join(", ");
  obShow(1);
  $("#onboard").showModal();
}

function obValidate(step) {
  if (step === 1 && !document.querySelector("#ob-sponsor input:checked"))
    return "Choose one answer, so the list leaves out jobs you cannot take.";
  if (step === 2 && !obChecked("#ob-fields").length) return "Pick at least one field.";
  if (step === 3 && !obChecked("#ob-kinds").length) return "Pick at least one job type.";
  return "";
}

async function finishOnboarding() {
  const known = WEIGHTS ? Object.keys(WEIGHTS) : [];
  const canon = (s) => known.find((k) => k.toLowerCase() === s.toLowerCase()) || s;
  PROFILE = JobProfile.save(window.localStorage, {
    sponsorship: (document.querySelector("#ob-sponsor input:checked") || {}).value,
    f1Stage: $("#ob-f1stage").value,
    fields: obChecked("#ob-fields"),
    degree: $("#ob-degree").value || null,
    gradDate: $("#ob-grad").value,
    cities: splitList($("#ob-cities").value),
    remoteOk: $("#ob-remote").checked,
    kinds: obChecked("#ob-kinds"),
    skills: splitList($("#ob-skills").value).map(canon),
  });
  $("#onboard").close();
  state.fields = new Set(); state.kinds = new Set(); state.showhidden = false;
  await reloadJobs();
}

async function reloadJobs() {
  try {
    const fresh = await loadJobs({ cache: "no-cache" });
    CARDS = ADDED.concat(fresh, FILTERED || []);
  } catch {
    banner("Could not load the jobs for your fields. Try reloading the page.");
  }
  rescore();
  renderRail();
  render();
  if (VIEW.length) select(0);
}

function wireOnboarding() {
  $("#ob-sponsor").addEventListener("change", () => {
    $("#ob-f1").hidden = (document.querySelector("#ob-sponsor input:checked") || {}).value !== "f1";
  });
  $("#ob-next").addEventListener("click", () => {
    const err = obValidate(OB_STEP);
    if (err) { $("#ob-error").textContent = err; return; }
    obShow(OB_STEP + 1);
  });
  $("#ob-back").addEventListener("click", () => obShow(OB_STEP - 1));
  $("#onboardform").addEventListener("submit", (e) => {
    e.preventDefault();
    const err = obValidate(3);
    if (err) { $("#ob-error").textContent = err; return; }
    finishOnboarding();
  });
}

/* ---- boot ---- */
async function boot() {
  readHash();
  $("#minscore").value = state.minscore;
  $("#minscoreout").textContent = state.minscore;
  $("#search").value = state.q;
  ["remoteonly", "trackedonly", "showclosed", "showdropped", "nearonly", "sponsoronly"].forEach((k) => { $("#" + k).checked = state[k]; });
  $("#everifyonly").checked = state.everify;
  $("#sort").value = state.sort;
  document.querySelectorAll("#age button").forEach((n) => n.classList.toggle("on", n.dataset.v === state.age));

  try {
    // GitHub Pages serves these with cache-control: max-age=600, so a plain
    // reload inside ten minutes shows the browser's stale copy without ever
    // asking the server. On a page whose whole job is displaying data that a
    // workflow just rewrote, that is a bug: the reader refreshes, sees the old
    // counts and the "no sponsorship data" banner, and concludes the refresh
    // did nothing. `cache: "no-cache"` forces a conditional request, so an
    // unchanged file still costs only a 304.
    const opts = { cache: "no-cache" };
    META = await fetch("data/meta.json", opts).then((r) => r.json());
    FIELD_LABELS = Object.fromEntries((META.fields || []).map((f) => [f.id, f.label]));
    const [cards] = await Promise.all([loadJobs(opts), loadWeights(opts)]);
    CARDS = cards;
  } catch {
    banner("Could not load the job data. If this is a fresh checkout, run the refresh workflow first.");
    CARDS = []; META = {};
  }

  ADDED = loadAdded();
  CARDS = ADDED.concat(CARDS);

  await probeHelper();
  document.querySelectorAll(".owneronly").forEach((n) => { n.hidden = !isOwner(); });
  rescore();

  buildChecks("sponsor", ["strong", "says_yes", "some", "never_filed", "unknown", "explicit_no"], SPONSOR_LABELS);
  buildChecks("source", META.sources || []);
  wire();
  applyTheme(themeChoice());
  wireOnboarding();
  wireVisa();
  wireSchool();
  wireResume();
  renderSchool();
  renderRail();

  if (META.updated_at) {
    const mins = Math.floor((Date.now() - Date.parse(META.updated_at)) / 60000);
    const when = mins < 60 ? mins + "m ago"
      : mins < 1440 ? Math.floor(mins / 60) + "h ago"
      : Math.floor(mins / 1440) + "d ago";
    $("#updated").textContent = (META.open || 0).toLocaleString("en-US") + " open · " + when;
    $("#updated").title = "Updated " + when;
  }
  const refreshBtn = $("#refresh");
  if (META.actions_url) refreshBtn.href = META.actions_url;
  if (HELPER_UP) {
    // Trigger it here rather than handing off to the Actions tab.
    refreshBtn.removeAttribute("target");
    refreshBtn.href = "#";
    refreshBtn.title = "Start the refresh workflow now";
    refreshBtn.addEventListener("click", (e) => {
      e.preventDefault();
      startRefresh(refreshBtn);
    });
  } else {
    refreshBtn.title = "Opens the Actions tab, where one more click runs it";
  }
  if (META.has_sponsorship_data === false) {
    banner("Sponsorship history is not loaded yet, so every employer reads as “No filing record”. Run the sponsorship workflow once to fill it in.");
  }

  renderTrackCount();
  if (!JobProfile.isComplete(PROFILE)) openOnboarding();
  // A bookmarked URL can arrive with the filtered view already on.
  if (state.showdropped || state.showclosed) await loadFiltered();
  render();
  // On a phone the detail sits below the list, so selecting the first job
  // would scroll the reader past everything else on arrival.
  if (VIEW.length && !narrow()) select(0);
}
const narrow = () => !!(window.matchMedia && window.matchMedia("(max-width: 1040px)").matches);
boot();
