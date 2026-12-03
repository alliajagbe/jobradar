/* The page as a visiting student sees it: no maintainer tools, three questions
   on the first visit, and a list shaped by the answers. Synthetic cards, so
   the checks do not depend on what the last refresh happened to collect.
   Run: node --test tests/ */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), path = require("path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "..", "docs");
const HTML = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const PAGE_JS = [...HTML.matchAll(/<script src="([^"]+)"><\/script>/g)]
  .map((m) => fs.readFileSync(path.join(ROOT, m[1]), "utf8")).join("\n;\n");

const now = new Date().toISOString();
const card = (id, field, extra = {}) => Object.assign({
  id, dedupe_key: "k" + id, company: "Co " + id, source: "greenhouse", url: "https://example.com/" + id,
  title: "Job " + id, locations: ["Austin, TX"], location_primary: "austin|TX", is_remote: false,
  is_hybrid: false, is_us: true, location_confidence: "high", posted_at: now, snippet: "",
  score: 70, matched_skills: ["SQL", "Python"], missing_skills: [], min_years: null,
  title_tier: "A", title_level: null, status: "open", drop_reason: null, field, kind: "full-time",
  requirements: [], sponsorship: { signal: "strong", detail: "100 certified filings" },
}, extra);

const FIELDS = {
  data: [card(1, "data"), card(2, "data", { requirements: ["requires_citizenship"] }),
         card(3, "data", { kind: "internship" })],
  software: [card(4, "software", { everify: true }), card(5, "software", { requirements: ["requires_clearance"] }),
             card(6, "software", { requirements: ["no_sponsor_opt_ok"] })],
  science: [card(7, "science", { sponsorship: { signal: "strong", detail: "40 certified filings", certified: 40,
                                                cap_exempt: "university", perm_certified: 5 } })],
};
const META = {
  updated_at: now, open: 7, sources: ["greenhouse"], has_sponsorship_data: true,
  fields: [{ id: "data", label: "Data & analytics", open: 3 }, { id: "software", label: "Software engineering", open: 3 },
           { id: "science", label: "Science & research", open: 1 }],
};
const SKILLS = [{ name: "SQL", weight: 3 }, { name: "Python", weight: 3 }];
const RULES = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "visa_rules.json"), "utf8"));

async function page(stored = {}) {
  const store = Object.assign({}, stored);
  const fetched = [];
  const dom = new JSDOM(HTML, { runScripts: "outside-only", url: "https://example.github.io/jobradar/",
                                pretendToBeVisual: true });
  const w = dom.window;
  const json = (body) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
  w.fetch = (u) => {
    fetched.push(u);
    if (u.includes("/api/")) return Promise.reject(new Error("ECONNREFUSED"));
    if (u.includes("meta.json")) return json(META);
    if (u.includes("skills.json")) return json(SKILLS);
    if (u.includes("visa_rules.json")) return json(RULES);
    const m = u.match(/data\/jobs\/(\w+)\.json/);
    if (m) return json(FIELDS[m[1]] || []);
    if (u.includes("data/jobs.json")) return json(FIELDS.data);
    return json([]);
  };
  w.AbortController = class { constructor() { this.signal = {}; } abort() {} };
  Object.defineProperty(w, "localStorage", { value: {
    getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; }, clear: () => {} } });
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  w.Element.prototype.scrollIntoView = function () {};
  w.eval(PAGE_JS);
  await new Promise((r) => setTimeout(r, 300));
  const $ = (s) => w.document.querySelector(s);
  const titles = () => [...w.document.querySelectorAll("#list .cardtitle")].map((n) => n.textContent);
  return { w, $, store, fetched, titles, settle: () => new Promise((r) => setTimeout(r, 200)) };
}

async function onboard(p, { sponsor, fields, kinds }) {
  const { $, w } = p;
  w.document.querySelector(`#ob-sponsor input[value="${sponsor}"]`).click();
  $("#ob-next").click();
  w.document.querySelectorAll("#ob-fields input").forEach((i) => { i.checked = fields.includes(i.value); });
  $("#ob-next").click();
  if (kinds) w.document.querySelectorAll("#ob-kinds input").forEach((i) => { i.checked = kinds.includes(i.value); });
  $("#onboardform").dispatchEvent(new w.Event("submit", { cancelable: true }));
  await p.settle();
}

test("a first visit asks the three questions and hides the maintainer's tools", async () => {
  const p = await page();
  assert.ok(p.$("#onboard").open, "onboarding is open");
  assert.ok(p.$("#refresh").hidden && p.$("#helper").hidden);
  p.w.document.querySelector("#list .card").click();
  assert.ok(!/tailor command/i.test(p.$("#detail").textContent), "no tailor command for a visitor");
  assert.match(p.$("#detail").textContent, /Tailor my resume/);
});

test("onboarding will not move on without an answer", async () => {
  const p = await page();
  p.$("#ob-next").click();
  assert.match(p.$("#ob-error").textContent, /Choose one answer/);
  assert.ok(!p.w.document.querySelector('.obstep[data-step="1"]').hidden);
});

test("someone on F-1 does not see jobs they cannot take, and can see why", async () => {
  const p = await page();
  await onboard(p, { sponsor: "f1", fields: ["data", "software"] });
  const profile = JSON.parse(p.store["jobradar.profile.v1"]);
  assert.strictEqual(profile.sponsorship, "f1");
  assert.ok(p.fetched.some((u) => u.includes("data/jobs/software.json")), "loads the chosen fields' files");
  assert.deepStrictEqual(p.titles().sort(), ["Job 1", "Job 3", "Job 4", "Job 6"]);
  assert.match(p.$("#hiddenline").textContent, /2 set aside for you\. US citizens only \(1\)/);
  p.$("#showhidden").click();
  assert.strictEqual(p.titles().length, 6, "one click shows them");
  // OPT-welcome is visible and labelled as such.
  assert.ok([...p.w.document.querySelectorAll(".chip.req")].some((c) => /OPT welcome/.test(c.textContent)));
});

test("a citizen sees every job, with no sponsorship filter or labels", async () => {
  const p = await page();
  await onboard(p, { sponsor: "citizen", fields: ["data", "software"] });
  assert.strictEqual(p.titles().length, 6);
  assert.ok(p.$("#hiddenbox").hidden);
  assert.ok(p.$("#sponsorbox").hidden);
  assert.strictEqual(p.w.document.querySelectorAll("#list .chip.strong").length, 0);
  assert.ok([...p.w.document.querySelectorAll(".chip.req")].some((c) => /citizens only/i.test(c.textContent)));
});

test("job types and fields filter with one tap", async () => {
  const p = await page();
  await onboard(p, { sponsor: "citizen", fields: ["data", "software"] });
  p.w.document.querySelector('#kindchips button[data-v="internship"]').click();
  assert.deepStrictEqual(p.titles(), ["Job 3"]);
  p.w.document.querySelector('#kindchips button[data-v="internship"]').click();
  p.w.document.querySelector('#fieldchips button[data-v="software"]').click();
  assert.deepStrictEqual(p.titles().sort(), ["Job 4", "Job 5", "Job 6"]);
});

test("a profile that only wants internships starts with only internships", async () => {
  const p = await page();
  await onboard(p, { sponsor: "citizen", fields: ["data"], kinds: ["internship"] });
  assert.deepStrictEqual([...p.w.document.querySelectorAll("#kindchips button")].map((b) => b.dataset.v), ["internship"]);
});

test("Hide removes a job from the list, and Saved keeps it findable", async () => {
  const p = await page({ "jobradar.profile.v1": JSON.stringify({ sponsorship: "citizen", fields: ["data"] }) });
  assert.ok(!p.$("#onboard").open, "a returning reader is not asked again");
  const first = p.titles()[0];
  const pill = p.w.document.querySelector("#list .card .statuspill");
  assert.ok([...pill.options].some((o) => o.value === "dismissed" && o.textContent === "Hidden"));
  pill.value = "dismissed";
  pill.dispatchEvent(new p.w.Event("change"));
  assert.ok(!p.titles().includes(first));
  p.$("#trackedonly").click();
  assert.ok(p.titles().includes(first));
});

test("scores are the reader's: a citizen's score does not count sponsorship", async () => {
  const p = await page({ "jobradar.profile.v1": JSON.stringify({ sponsorship: "citizen", fields: ["data"] }) });
  p.w.document.querySelector("#list .card").click();
  assert.ok(!/Sponsorship/.test([...p.w.document.querySelectorAll("table.explain .lbl")].map((n) => n.textContent).join()));
});

const V = require("../docs/js/visa.js");
const setDate = (p, id, v) => { const i = p.$("#" + id); i.value = v; i.dispatchEvent(new p.w.Event("change")); };

test("a citizen has no Visa dates tab; someone who needs sponsorship does", async () => {
  const c = await page({ "jobradar.profile.v1": JSON.stringify({ sponsorship: "citizen", fields: ["data"] }) });
  assert.ok(c.$("#viewvisa").hidden);
  const f = await page({ "jobradar.profile.v1": JSON.stringify({ sponsorship: "f1", fields: ["data"] }) });
  assert.ok(!f.$("#viewvisa").hidden);
});

test("a student on OPT enters dates and sees their own deadlines, each with a source", async () => {
  const p = await page({ "jobradar.profile.v1": JSON.stringify({ sponsorship: "f1", f1Stage: "opt", fields: ["data"] }) });
  p.$("#viewvisa").click();
  await p.settle();
  assert.ok(!p.$("#visa").hidden && p.$("#list").hidden);
  assert.ok(p.$('label [id="v-programEnd"]').closest("fieldset").hidden === false);
  assert.ok(p.$("#v-stemEnd").closest("label").hidden, "STEM end date is for STEM OPT only");
  const today = V.today();
  setDate(p, "v-optStart", V.addDays(today, -9));
  setDate(p, "v-optEnd", V.addDays(today, 300));
  const text = p.$("#visacards").textContent;
  assert.match(text, /10 of 90 days used\. 80 left\./);
  assert.match(text, /STEM OPT extension/);
  assert.match(text, /H-1B for fiscal year/);
  const links = [...p.w.document.querySelectorAll("#visacards .rule a")].map((a) => a.href);
  assert.ok(links.length >= 6 && links.every((h) => /uscis\.gov|dhs\.gov|federalregister\.gov/.test(h)));
  assert.deepStrictEqual(JSON.parse(p.store["jobradar.visa.v1"]).optStart, V.addDays(today, -9));
  // Logging a job that started on day 3 brings the count down.
  p.$("#v-addjob").click();
  const [from] = p.w.document.querySelectorAll("#v-jobs input");
  from.value = V.addDays(today, -7); from.dispatchEvent(new p.w.Event("change"));
  assert.match(p.$("#visacards").textContent, /2 of 90 days used/);
  assert.ok(!p.$("#visaics").disabled);
});

test("a student still in school sees the OPT window and the CPT pointer", async () => {
  const p = await page({ "jobradar.profile.v1": JSON.stringify({ sponsorship: "f1", f1Stage: "student", fields: ["data"] }) });
  p.$("#viewvisa").click();
  await p.settle();
  setDate(p, "v-programEnd", V.addDays(V.today(), 100));
  const text = p.$("#visacards").textContent;
  assert.match(text, /Your window opens .* in 10 days\./);
  assert.match(text, /CPT/);
  assert.ok(!/Days without a job/.test(text));
  [...p.w.document.querySelectorAll("#visacards button")].find((b) => /internships/i.test(b.textContent)).click();
  assert.ok(!p.$("#list").hidden);
  assert.deepStrictEqual(p.titles(), ["Job 3"]);
});

test("a university employer reads as no lottery; E-Verify and green card history are in the detail", async () => {
  const p = await page({ "jobradar.profile.v1": JSON.stringify({ sponsorship: "f1", fields: ["science", "software"] }) });
  const uni = [...p.w.document.querySelectorAll("#list .card")].find((c) => /Job 7/.test(c.textContent));
  assert.match(uni.textContent, /No lottery/);
  uni.click();
  const d = p.$("#detail").textContent;
  assert.match(d, /Likely cap-exempt/);
  assert.match(d, /5 green card \(PERM\) applications certified/);
  assert.match(d, /Check the official E-Verify list/);
  [...p.w.document.querySelectorAll("#list .card")].find((c) => /Job 4/.test(c.textContent)).click();
  assert.match(p.$("#detail").textContent, /says it uses E-Verify/);
});

test("a citizen sees none of the visa facts", async () => {
  const p = await page({ "jobradar.profile.v1": JSON.stringify({ sponsorship: "citizen", fields: ["science"] }) });
  assert.ok(!/No lottery/.test(p.$("#list").textContent));
  p.w.document.querySelector("#list .card").click();
  assert.ok(!/E-Verify|cap-exempt|PERM/.test(p.$("#detail").textContent));
});

test("outreach for a visitor: asks for their school, then searches its alumni", async () => {
  const p = await page({ "jobradar.profile.v1": JSON.stringify({ sponsorship: "f1", fields: ["software"] }) });
  p.$("#viewoutreach").click();
  await p.settle();
  assert.ok(p.$("#schoolbox").open, "the school question is open until answered");
  assert.ok(p.$("#candidateschoose").hidden, "no CLI file loader for a visitor");
  assert.ok(!/helper/i.test(p.$("#outreach").textContent.replace(/<!--[\s\S]*?-->/g, "")), "no talk of a local helper");
  p.$("#q_company").value = "Acme";
  p.$("#compsearch").dispatchEvent(new p.w.Event("submit", { bubbles: true, cancelable: true }));
  await p.settle();
  assert.match(p.$("#comppaths").textContent, /Add your school at the top/);

  p.$("#s_school").value = "Example State";
  p.$("#s_slug").value = "https://www.linkedin.com/school/example-state-university/";
  p.$("#s_dir").value = "https://alumni.example.edu";
  p.$("#schoolform").dispatchEvent(new p.w.Event("submit", { cancelable: true }));
  await p.settle();
  const saved = JSON.parse(p.store["jobradar.profile.v1"]);
  assert.deepStrictEqual([saved.school, saved.schoolSlug], ["Example State", "example-state-university"]);
  const text = p.$("#comppaths").textContent;
  assert.match(text, /Example State alumni at Acme/);
  assert.match(text, /alumni directory/);
  assert.ok(!/Example State|GPA/.test(p.$("#outreach").textContent));
  const peers = [...p.w.document.querySelectorAll("#comppaths a.go")].map((a) => decodeURIComponent(a.href)).join(" ");
  assert.match(peers, /Acme\+software\+engineer/);
  assert.strictEqual(p.w.document.querySelector('#o_pool option[value="alumni"]').textContent, "Example State alumni");
});

test("companies from saved jobs are offered, a likely cap-exempt one first", async () => {
  const tracker = { k4: { status: "interested" }, k7: { status: "applied" } };
  const p = await page({ "jobradar.profile.v1": JSON.stringify({ sponsorship: "f1", fields: ["software", "science"] }),
                         "jobradar.tracker.v1": JSON.stringify(tracker) });
  p.$("#viewoutreach").click();
  await p.settle();
  const chips = [...p.w.document.querySelectorAll("#compsaved .chipbtn")].map((b) => b.textContent);
  assert.deepStrictEqual(chips, ["Co 7", "Co 4"]);
});

test("the redesign: sort, the switches, the theme and the disclaimer", async () => {
  const p = await page({ "jobradar.profile.v1": JSON.stringify({ sponsorship: "f1", fields: ["data", "software", "science"] }) });
  const d = p.w.document;
  // Best match sorts by score; the choice is kept in the address.
  const scores = () => [...d.querySelectorAll("#list .cardmeta")].map((n) => +(n.textContent.match(/(\d+) match/) || [0, -1])[1]);
  p.$("#sort").value = "match";
  p.$("#sort").dispatchEvent(new p.w.Event("change"));
  assert.ok(scores().every((v, i, a) => i === 0 || a[i - 1] >= v));
  assert.match(p.w.location.hash, /sort=match/);
  // A posting that mentions E-Verify is in this feed, so an F-1 reader gets
  // the E-Verify switch instead of "Sponsors only", and it keeps only that job.
  assert.ok(!p.$("#everifywrap").hidden && p.$("#sponsorwrap").hidden);
  p.$("#everifyonly").click();
  assert.deepStrictEqual(p.titles(), ["Job 4"]);
  assert.match(d.querySelector("#list .badges").textContent, /E-Verify/);
  p.$("#everifyonly").click();
  // Nothing on a card is invented: no salary, no blanket visa tags.
  assert.ok(!/\$\d|F-1|STEM OPT/.test(p.$("#list").textContent));
  // One button flips light and dark, remembered; the menu returns to the system's.
  const before = p.$("#themetoggle").dataset.now;
  assert.ok(p.$("#themebtn").hidden, "following the system, so nothing to go back to");
  p.$("#themetoggle").click();
  const after = d.documentElement.dataset.theme;
  assert.ok(after && after !== before && p.store["jobradar.theme"] === after);
  assert.match(p.$("#themetoggle").getAttribute("aria-label"), new RegExp("Switch to " + before));
  p.$("#themetoggle").click();
  assert.strictEqual(d.documentElement.dataset.theme, before);
  assert.ok(!p.$("#themebtn").hidden);
  p.$("#themebtn").click();
  assert.ok(!d.documentElement.dataset.theme && !("jobradar.theme" in p.store));
  // The not-legal-advice line is one click from anywhere.
  p.$("#aboutbtn").click();
  assert.ok(p.$("#about").open);
  assert.match(p.$("#about").textContent, /not legal advice/);
  // The profile pill reads the answers back, short.
  assert.match(p.$("#editprofile").textContent, /F-1.*Data.*\+2.*US.*Edit/);
});

test("a citizen sees no visa switches; a sponsored reader without E-Verify data gets 'Sponsors only'", async () => {
  let p = await page({ "jobradar.profile.v1": JSON.stringify({ sponsorship: "citizen", fields: ["data"] }) });
  assert.ok(p.$("#everifywrap").hidden && p.$("#sponsorwrap").hidden);
  p = await page({ "jobradar.profile.v1": JSON.stringify({ sponsorship: "other_visa", fields: ["data"] }) });
  assert.ok(p.$("#everifywrap").hidden && !p.$("#sponsorwrap").hidden);
  // Tailor Resume on a card lands on the Resume tab with that job chosen.
  p.w.document.querySelector("#list .card .cardacts .btn").click();
  assert.ok(!p.$("#resume").hidden && p.$("#jobshead").hidden);
});

test("the tracker: stat cards, filters, and a status you can change in place", async () => {
  const p = await page({
    "jobradar.profile.v1": JSON.stringify({ sponsorship: "citizen", fields: ["data", "software"] }),
    "jobradar.tracker.v1": JSON.stringify({ k1: { status: "interested", title: "Job 1", company: "Co 1" },
                                            k4: { status: "applied", title: "Job 4", company: "Co 4", process: "complete" } }),
  });
  await p.w.eval("showView('tracker')");
  await p.settle();
  const rows = () => [...p.w.document.querySelectorAll("#trackertable tbody tr")];
  assert.deepStrictEqual([p.$("#st-tracked").textContent, p.$("#st-done").textContent, p.$("#st-pending").textContent], ["2", "1", "1"]);
  assert.strictEqual(rows().length, 1, "completed hidden by default");
  assert.match(rows()[0].querySelector(".loc").textContent, /Austin, TX/);
  p.$("#trackerhidedone").click();
  assert.strictEqual(rows().length, 2);
  p.$("#trackerq").value = "co 4";
  p.$("#trackerq").dispatchEvent(new p.w.Event("input"));
  assert.strictEqual(rows().length, 1);
  p.$("#trackerq").value = "";
  p.$("#trackerq").dispatchEvent(new p.w.Event("input"));
  p.$("#trackerstatus").value = "applied";
  p.$("#trackerstatus").dispatchEvent(new p.w.Event("change"));
  assert.strictEqual(rows().length, 1);
  assert.ok(rows()[0].querySelector(".linkcol a[aria-label]"), "the link is a labelled icon");
  // Changing a row's status writes the tracker, and the "applied" filter then lets it go.
  const sel = rows()[0].querySelector("select.rowsel");
  sel.value = "interviewing";
  sel.dispatchEvent(new p.w.Event("change"));
  assert.strictEqual(JSON.parse(p.store["jobradar.tracker.v1"]).k4.status, "interviewing");
  assert.strictEqual(rows().length, 0);
  assert.ok(!p.$("#trackernomatch").hidden);
});

test("outreach: the five counts, the school line, and the log card", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const p = await page({
    "jobradar.profile.v1": JSON.stringify({ sponsorship: "f1", fields: ["data"], school: "Example State" }),
    "jobradar.outreach.v1": JSON.stringify({
      a: { id: "a", person: "Ana", org: "Co 1", pool: "alumni", channel: "email", sent: today, followup: "2099-01-01", stage: "sent" },
      b: { id: "b", person: "Ben", org: "Co 2", pool: "alumni", channel: "email", sent: today, followup: "2099-01-01", stage: "replied" },
    }),
  });
  await p.w.eval("showView('outreach')");
  await p.settle();
  const t = (id) => p.$("#" + id).textContent;
  assert.deepStrictEqual([t("os-today"), t("os-total"), t("os-week"), t("os-waiting"), t("os-rate"), t("os-replied")],
                         ["2", "2", "2", "1", "50%", "· 1 replied"]);
  assert.match(t("schoolsummary"), /^Example State · .*Stored locally$/);
  assert.ok(p.$("#outreachempty").hidden && !p.$("#outreachtable").hidden);
  assert.ok([...p.w.document.querySelectorAll("#o_channel option")].some((o) => o.value === "email" && o.textContent === "Email"));
});
