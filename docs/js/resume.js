/* Tailored resumes and cover letters, in the house style, in the browser.

   A port of jobradar/resume: the same document structure (html.py), the same
   theme and type (docs/resume/, copied from jobradar/resume/theme and held
   identical by a test), the same measuring of rendered lines (measure.py), the
   same one-page fit ladder (fit.py) and the general rules (rules.py). The
   personal rules of the person who built it stay in their own master.yaml.

   The writing is done by whichever AI assistant the reader uses: this file
   builds the prompt, reads back what the assistant returns, typesets it, and
   checks it. The reader's own resume text is the source of truth: a number or
   a skill that is not in it is flagged, because a tailored resume may
   reorder, select and rephrase, never invent.

   Pure apart from renderInto/measure, which need a DOM. Loaded as a plain
   script (window.JobResume) and as a CommonJS module for the Node tests. */
(function (root) {
  "use strict";

  // Roughly how many characters of the body type fit a full line at the
  // locked layout; measured for jobradar/resume/brief.py.
  const CHARS_PER_LINE = 121;
  const PAGE_PX = 1056;          // one Letter page at 96px per inch
  const PAGE_BUDGET = PAGE_PX - 8; // Chromium paginates a little early; see measure.py

  const VERBS = {
    Analytics: "Evaluated, Investigated, Synthesized, Examined, Interpreted, Identified, Quantified, Measured, Diagnosed, Assessed, Uncovered",
    Engineering: "Engineered, Architected, Automated, Implemented, Integrated, Modernized, Streamlined, Orchestrated, Constructed, Developed",
    Business: "Partnered, Collaborated, Enabled, Facilitated, Presented, Advised, Translated, Delivered, Conducted",
    ML: "Trained, Optimized, Validated, Calibrated, Fine-tuned, Designed",
    Dashboards: "Designed, Created, Delivered, Produced, Implemented",
  };

  /* ---- reading what the assistant returned ---- */

  /* The JSON inside whatever came back: code fences, a sentence before it. */
  function extractJson(text) {
    const s = String(text || "");
    const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const body = fenced ? fenced[1] : s;
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try { return JSON.parse(body.slice(start, end + 1)); } catch { return null; }
  }

  const str = (v) => (v == null ? "" : String(v)).replace(/\s+/g, " ").trim();
  const arr = (v) => (Array.isArray(v) ? v : v == null || v === "" ? [] : [v]);

  /* The assistant's resume JSON, as the document the renderer takes, with the
     slot ids measure() and check() refer to. Null if it is not a resume. */
  function toDoc(j) {
    if (!j || typeof j !== "object" || !j.summary || !Array.isArray(j.experience)) return null;
    const id = j.identity || {};
    return {
      identity: {
        name: str(id.name), phone: str(id.phone), email: str(id.email),
        links: arr(id.links).map((l) => ({ label: str(typeof l === "string" ? l : l && (l.label || l.url)) }))
          .filter((l) => l.label),
      },
      summary: str(j.summary),
      education: arr(j.education).map((e, i) => ({
        id: "edu." + (i + 1), degree: str(e.degree), school: str(e.school), location: str(e.location),
        grade: str(e.grade), dates: str(e.dates), honors: str(e.honors),
      })),
      skills: arr(j.skills).map((g, i) => ({ id: "skl." + (i + 1), name: str(g.name), items: arr(g.items).map(str).filter(Boolean) })),
      experience: j.experience.map((r, i) => ({
        id: "exp." + (i + 1), employer: str(r.employer), title: str(r.title), location: str(r.location), dates: str(r.dates),
        bullets: arr(r.bullets).map((b, k) => ({ id: `exp.${i + 1}.b${k + 1}`, text: str(typeof b === "string" ? b : b && b.text) }))
          .filter((b) => b.text),
      })),
      projects: arr(j.projects).map((p, i) => ({
        id: "proj." + (i + 1), name: str(p.name), role: str(p.role), dates: str(p.dates),
        bullets: arr(p.bullet != null ? p.bullet : p.bullets).map((b, k) => ({ id: `proj.${i + 1}.b${k + 1}`, text: str(typeof b === "string" ? b : b && b.text) }))
          .filter((b) => b.text),
      })),
      certifications: arr(j.certifications).map((c, i) => ({ id: "cert." + (i + 1), name: str(c.name), issuer: str(c.issuer), dates: str(c.dates) })),
      interests: arr(j.interests).map(str).filter(Boolean),
      notes: arr(j.notes).map(str).filter(Boolean),
    };
  }

  /* The assistant's letter JSON. Null if it is not a letter. */
  function toLetter(j) {
    if (!j || typeof j !== "object" || !Array.isArray(j.paragraphs)) return null;
    return {
      salutation: str(j.salutation) || "Dear Hiring Team,",
      paragraphs: j.paragraphs.map(str).filter(Boolean),
      signoff: str(j.signoff) || "Sincerely,",
      address: arr(j.address).map(str).filter(Boolean),
      notes: arr(j.notes).map(str).filter(Boolean),
    };
  }

  /* ---- typesetting: html.py and cover.py ---- */

  const esc = (t) => String(t == null ? "" : t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  function cssVars(t) {
    return `--font-stack:${t.font_stack};--body:${t.body_pt}pt;--name:${t.name_pt}pt;`
      + `--section:${t.section_pt}pt;--margin:${t.margin_in}in;--leading:${t.leading};`
      + `--indent:${t.indent_in}in;--section-gap:${t.section_gap_em}em;`
      + `--entry-gap:${t.entry_gap_em}em;--bullet-gap:${t.bullet_gap_em}em;`;
  }

  function fontFaces(t, base) {
    return Object.entries(t.font_files || {}).map(([key, file]) => {
      const weight = key.slice(0, 3), style = key.includes("italic") ? "italic" : "normal";
      return `@font-face{font-family:'CMU Serif';font-weight:${weight};font-style:${style};`
        + `font-display:block;src:url(${base}fonts/${file}) format('truetype');}`;
    }).join("");
  }

  function head(t, css, base, title, extraCss) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title || "Resume")}</title>`
      + `<style>${fontFaces(t, base)}\n:root{${cssVars(t)}}\n${css}\n${extraCss || ""}</style></head><body>`;
  }

  const contactLine = (ident) => [ident.phone, ident.email].concat((ident.links || []).map((l) => l.label))
    .filter(Boolean).join(" | ");

  /* opts: {inlineHonors, dropHonors}. One unbroken text node for the contact
     line: a span inside it lets the shaper split an email address, which an
     ATS then cannot read. */
  function buildResume(doc, t, css, base, title, opts) {
    opts = opts || {};
    const P = [head(t, css, base, title)];
    P.push(`<div class="name">${esc(doc.identity.name)}</div>`);
    P.push(`<div class="contact" data-slot="contact" data-max-lines="1">${esc(contactLine(doc.identity))}</div>`);
    P.push(`<section><h2>Professional Summary</h2><div data-slot="summary" data-max-lines="3">${esc(doc.summary)}</div></section>`);
    if (doc.education.length) {
      P.push('<section><h2>Education</h2><div class="edu-table">');
      for (const e of doc.education) {
        const g = e.grade.includes("/") ? `<strong>${esc(e.grade.split("/")[0])}</strong>/${esc(e.grade.split("/").slice(1).join("/"))}` : esc(e.grade);
        let deg = esc(e.degree);
        if (opts.inlineHonors && e.honors && !opts.dropHonors) deg += ` <em>${esc(e.honors)}</em>`;
        P.push(`<span class="deg" data-slot="${e.id}" data-max-lines="1">${deg}</span>`
          + `<span class="sch"><strong>${esc(e.school)}</strong>${e.location ? ` | <strong><em>${esc(e.location)}</em></strong>` : ""}</span>`
          + `<span class="gpa">${g}</span><span class="when">${esc(e.dates)}</span>`);
        if (e.honors && !opts.dropHonors && !opts.inlineHonors) {
          P.push(`<div class="honors-row"><ul class="honors"><li data-slot="${e.id}.honors" data-max-lines="2">`
            + `<strong><em>Honors:</em></strong> <em>${esc(e.honors)}</em></li></ul></div>`);
        }
      }
      P.push("</div></section>");
    }
    if (doc.skills.length) {
      P.push('<section><h2>Skills</h2><ul class="skills">');
      for (const g of doc.skills) {
        P.push(`<li data-slot="${g.id}" data-max-lines="1"><strong>${esc(g.name)}:</strong> ${esc(g.items.join(", "))}</li>`);
      }
      P.push("</ul></section>");
    }
    const entry = (cls, left, right, bullets) => {
      P.push(`<div class="entry${cls}"><div class="entry-head"><span class="left">${left}</span>`
        + `<span class="right"><strong>${esc(right)}</strong></span></div><ul>`);
      bullets.forEach((b) => P.push(`<li data-slot="${b.id}" data-max-lines="2">${esc(b.text)}</li>`));
      P.push("</ul></div>");
    };
    const bar = (...parts) => parts.filter(Boolean).join(" | ");
    if (doc.experience.length) {
      P.push("<section><h2>Experience</h2>");
      doc.experience.forEach((r) => entry("", bar(`<strong>${esc(r.employer)}</strong>`, r.title && `<strong>${esc(r.title)}</strong>`,
        r.location && `<strong><em>${esc(r.location)}</em></strong>`), r.dates, r.bullets));
      P.push("</section>");
    }
    if (doc.projects.length) {
      P.push("<section><h2>Projects</h2>");
      doc.projects.forEach((p) => entry(" proj", bar(`<strong>${esc(p.name)}</strong>`, p.role && `<strong>${esc(p.role)}</strong>`), p.dates, p.bullets));
      P.push("</section>");
    }
    if (doc.certifications.length) {
      P.push("<section><h2>Certifications</h2>");
      doc.certifications.forEach((c) => P.push(`<div class="entry-head cert" data-slot="${c.id}" data-max-lines="1">`
        + `<span class="left"><strong>${esc(c.name)}</strong>${c.issuer ? " | " + esc(c.issuer) : ""}</span>`
        + `<span class="right">${esc(c.dates)}</span></div>`));
      P.push("</section>");
    }
    if (doc.interests.length) {
      P.push(`<section><h2>Interests</h2><div data-slot="interests" data-max-lines="1">${esc(doc.interests.join(", "))}</div></section>`);
    }
    P.push("</body></html>");
    return P.join("\n");
  }

  const COVER_CSS = `
.letter { max-width: 100%; }
.letter .meta { margin: 1.6em 0 1.4em; }
.letter .meta div { margin-bottom: 0.1em; }
.letter p { margin: 0 0 0.85em; text-align: justify; text-justify: inter-word; hyphens: none; }
.letter .salutation { margin-bottom: 0.9em; }
.letter .signoff { margin-top: 1.4em; }
.letter .signature { margin-top: 0.25em; font-weight: 700; font-size: var(--body); text-align: left; }
.rule { border-bottom: 0.5pt solid #000; margin: 0.35em 0 0; }`;

  function buildLetter(identity, letter, t, css, base, title, when) {
    const P = [head(t, css, base, title, COVER_CSS), '<div class="letter">'];
    P.push(`<div class="name">${esc(identity.name)}</div>`);
    P.push(`<div class="contact" data-slot="contact" data-max-lines="1">${esc(contactLine(identity))}</div>`);
    P.push('<div class="rule"></div><div class="meta">');
    P.push(`<div>${esc(when || "")}</div>`);
    letter.address.forEach((l) => P.push(`<div>${esc(l)}</div>`));
    P.push("</div>");
    P.push(`<p class="salutation">${esc(letter.salutation)}</p>`);
    letter.paragraphs.forEach((p, i) => P.push(`<p data-slot="para${i + 1}" data-max-lines="9">${esc(p)}</p>`));
    P.push(`<div class="signoff"><div>${esc(letter.signoff)}</div><div class="signature">${esc(identity.name)}</div></div>`);
    P.push("</div></body></html>");
    return P.join("\n");
  }

  /* ---- measuring: measure.py's line counting, in the page itself ---- */

  function measure(d) {
    const out = { slots: {}, lefts: [], bottom: 0 };
    const merge = (tops) => {
      const m = [];
      for (const x of tops) if (!m.length || x - m[m.length - 1] > 1.5) m.push(x);
      return m;
    };
    for (const node of d.querySelectorAll("[data-slot]")) {
      const r = d.createRange();
      r.selectNodeContents(node);
      const rects = [...r.getClientRects()].filter((x) => x.width > 0.5 && x.height > 0.5);
      if (!rects.length) { out.slots[node.dataset.slot] = { lines: 0, last_frac: 0, max: +node.dataset.maxLines }; continue; }
      const tops = merge([...new Set(rects.map((x) => Math.round(x.top * 2) / 2))].sort((a, b) => a - b));
      const lastTop = tops[tops.length - 1];
      const lastW = rects.filter((x) => Math.abs(x.top - lastTop) <= 1.5).reduce((s, x) => s + x.width, 0);
      const width = node.getBoundingClientRect().width || 1;
      out.slots[node.dataset.slot] = { lines: tops.length, max: +node.dataset.maxLines, last_frac: +(lastW / width).toFixed(3) };
    }
    const lefts = new Set();
    for (const li of d.querySelectorAll("li")) {
      const r = d.createRange(); r.selectNodeContents(li);
      for (const rect of r.getClientRects()) if (rect.width > 0.5) { lefts.add(Math.round(rect.left)); break; }
    }
    out.lefts = [...lefts].sort((a, b) => a - b);
    for (const node of d.body.querySelectorAll("*")) {
      const r = node.getBoundingClientRect();
      if (r.height > 0 && r.width > 0) out.bottom = Math.max(out.bottom, r.bottom);
    }
    out.bottom = Math.ceil(out.bottom + (parseFloat(getComputedStyleSafe(d.body, "padding-bottom")) || 0));
    out.fits = out.bottom <= PAGE_BUDGET;
    return out;
  }
  function getComputedStyleSafe(node, prop) {
    const w = node.ownerDocument.defaultView;
    return w && w.getComputedStyle ? w.getComputedStyle(node).getPropertyValue(prop) : "0";
  }

  /* Write html into an iframe and wait for its fonts. Resolves to whether the
     body face loaded: measuring against a fallback face means nothing. */
  function renderInto(frame, html, probe) {
    return new Promise((resolve) => {
      frame.onload = async () => {
        const d = frame.contentDocument;
        try { if (d.fonts) { await d.fonts.load(probe); await d.fonts.ready; } } catch { /* measured anyway */ }
        resolve(!!(d.fonts && d.fonts.check && d.fonts.check(probe)));
      };
      frame.srcdoc = html;
    });
  }

  /* fit.py's ladder: spacing, then honors, never the type size. Content cuts
     are the reader's to make, so the ladder stops there and says where. */
  async function fit(frame, doc, t, css, base, title) {
    const applied = [];
    let tok = Object.assign({}, t), opts = {};
    let fontOk = await renderInto(frame, buildResume(doc, tok, css, base, title, opts), t.font_probe);
    let m = measure(frame.contentDocument);
    for (const step of t.fit_steps || []) {
      if (m.fits) break;
      if (step.kind === "tighten") {
        const o = Object.assign({}, step); delete o.kind; delete o.label; delete o.target;
        tok = Object.assign(tok, o);
      } else if (step.kind === "inline_honors") opts = Object.assign({}, opts, { inlineHonors: true });
      else if (step.kind === "drop_honors") opts = Object.assign({}, opts, { dropHonors: true });
      else continue;
      applied.push(step.label);
      fontOk = await renderInto(frame, buildResume(doc, tok, css, base, title, opts), t.font_probe);
      m = measure(frame.contentDocument);
    }
    return { metrics: m, applied, fontOk };
  }

  /* ---- the rules: rules.py, without anyone's personal list ---- */

  const EM_DASH = /[‒–—―−]/;
  const HEADED = /\bheaded\b/i;
  const SPONSOR = new RegExp(
    "(?:visa|immigration|employment|work|h-?1b|require\\w*|need\\w*|request\\w*|seek\\w*|obtain\\w*|provid\\w*|offer\\w*|willing to|able to|eligible for)"
    + "\\s+(?:\\w+\\s+){0,2}?sponsor\\w*|sponsor\\w*\\s+(?:\\w+\\s+){0,2}?(?:required|needed|necessary|now or in the future)|"
    + "sponsor\\s+(?:me|my|an? employee)|\\bvisa\\b|\\bH-?1B\\b|\\bOPT\\b|\\bCPT\\b|work authoriz\\w*|"
    + "seeking (?:an? )?(?:opportunit|role|position)|looking for a (?:role|position)", "i");
  const SPELLING = [[/\bdata based\b/i, "data-based"], [/\bPython based\b/i, "Python-based"]];
  const NUM = /\$?\d[\d,.]*\s*(?:[KMBx]\b)?\+?%?/g;
  const normNum = (s) => s.replace(/[, ]/g, "").replace(/\.$/, "").toUpperCase();
  const SMALL = new Set(Array.from({ length: 31 }, (_, i) => String(i)));

  function numbersIn(text) {
    return new Set((String(text || "").match(NUM) || []).map(normNum).filter(Boolean));
  }

  function allText(doc) {
    const out = [["summary", doc.summary]];
    doc.education.forEach((e) => out.push([e.id, `${e.degree} ${e.school} ${e.honors}`]));
    doc.skills.forEach((g) => out.push([g.id, `${g.name}: ${g.items.join(", ")}`]));
    doc.experience.forEach((r) => r.bullets.forEach((b) => out.push([b.id, b.text])));
    doc.projects.forEach((p) => p.bullets.forEach((b) => out.push([b.id, b.text])));
    if (doc.interests.length) out.push(["interests", doc.interests.join(", ")]);
    return out;
  }

  const finding = (rule, severity, message, slot) => ({ rule, severity, message, slot: slot || null });

  /* doc: from toDoc. metrics: from measure, or null before a render.
     source: the reader's own resume text, the truth everything is checked
     against. */
  function check(doc, metrics, source) {
    const out = [];
    if (metrics) {
      const s = metrics.slots.summary;
      if (s && s.lines !== 3) out.push(finding("summary_three_lines", "hard", `the summary is ${s.lines} lines; it must be exactly 3`, "summary"));
      for (const [slot, m] of Object.entries(metrics.slots)) {
        if (/^(exp|proj)\./.test(slot) && m.lines > 2) out.push(finding("bullet_max_two_lines", "hard", `${m.lines} lines; at most 2`, slot));
        if (/^skl\./.test(slot) && m.lines > 1) out.push(finding("skill_row_one_line", "warn", `${m.lines} lines; one is the target`, slot));
        if (slot === "interests" && m.lines > 1) out.push(finding("interests_one_line", "warn", "more than one line", slot));
        if (m.lines > 1 && m.last_frac < 0.30) out.push(finding("stub_line", "warn", `its last line is ${Math.round(m.last_frac * 100)}% full: a whole line for very little`, slot));
      }
      if (metrics.lefts.length > 2) out.push(finding("indent_levels", "hard", `${metrics.lefts.length} indent levels; at most 2`));
      if (!metrics.fits) out.push(finding("one_page", "hard", `over one page by about ${Math.max(1, Math.round((metrics.bottom - PAGE_BUDGET) / 13))} line(s); cut, do not shrink`));
      if (metrics.fontOk === false) out.push(finding("font_loaded", "hard", "the resume font did not load, so these measurements are against a fallback"));
    }
    const texts = allText(doc);
    for (const [slot, text] of texts) {
      if (EM_DASH.test(text)) out.push(finding("no_em_dash", "hard", "an em or en dash; use a comma, colon or new sentence", slot));
      if (HEADED.test(text)) out.push(finding("no_headed", "hard", "'headed' describes people and teams, not pipelines", slot));
      for (const [re, want] of SPELLING) if (re.test(text)) out.push(finding("spelling", "hard", `use '${want}'`, slot));
      if (SPONSOR.test(text)) out.push(finding("no_sponsorship_language", "hard", "mentions a visa, sponsorship, work authorization or 'seeking a role'", slot));
    }
    if (doc.skills.length !== 5) out.push(finding("five_skill_groups", "warn", `${doc.skills.length} skill groups; the house style is exactly 5`));
    doc.skills.forEach((g) => { if (/\s/.test(g.name)) out.push(finding("single_word_group", "warn", `'${g.name}' is not one word`, g.id)); });
    doc.projects.forEach((p) => { if (p.bullets.length > 1) out.push(finding("one_bullet_per_project", "hard", "a project carries one bullet", p.id)); });
    const seen = {};
    const verb = (b) => {
      const w = (b.text.split(/\s+/)[0] || "").toLowerCase().replace(/[^a-z]/g, "");
      if (!w) return;
      if (seen[w]) out.push(finding("no_repeated_verb", "hard", `'${w}' already opens ${seen[w]}`, b.id));
      else seen[w] = b.id;
    };
    doc.experience.forEach((r) => r.bullets.forEach(verb));
    doc.projects.forEach((p) => p.bullets.forEach(verb));

    if (source && source.trim()) {
      // Every number must already be on the reader's resume. rules.py scopes
      // this to the source bullet; a pasted resume has no bullet ids, so this
      // is the whole resume, which still catches invention.
      const known = numbersIn(source);
      for (const [slot, text] of texts) {
        if (slot.startsWith("edu.")) continue;
        for (const tok of String(text).match(NUM) || []) {
          const n = normNum(tok);
          if (!n || SMALL.has(n) || known.has(n)) continue;
          out.push(finding("no_invented_metric", "hard", `'${tok.trim()}' is not on your resume`, slot));
        }
      }
      // Skills are selected and reordered, never added.
      const low = source.toLowerCase();
      doc.skills.forEach((g) => g.items.forEach((item) => {
        if (!low.includes(item.toLowerCase())) out.push(finding("skill_not_on_resume", "hard", `'${item}' is not on your resume; add it only if it is true, to your resume first`, g.id));
      }));
    }
    return out;
  }

  function checkLetter(letter, source, jd) {
    const out = [];
    const body = letter.paragraphs.join(" ");
    const words = body.split(/\s+/).filter(Boolean).length;
    if (letter.paragraphs.length > 5) out.push(finding("brevity", "warn", `${letter.paragraphs.length} paragraphs; the house style is four`));
    if (letter.paragraphs.length < 3) out.push(finding("shape", "warn", `${letter.paragraphs.length} paragraphs; the house style is four`));
    if (words > 520) out.push(finding("brevity", "warn", `${words} words; aim for about 400`));
    if (EM_DASH.test(body)) out.push(finding("no_em_dash", "hard", "an em or en dash"));
    if (SPONSOR.test(body)) out.push(finding("no_sponsorship_language", "hard", "mentions a visa, sponsorship, work authorization or 'seeking a role'"));
    if (/\[[^\]]+\]/.test(body)) out.push(finding("fill_in", "hard", "has a [bracket] still to fill in with something true"));
    // A number must come from the resume or the posting: citing the company's
    // own figures back is research; a figure from neither is invention.
    const known = new Set([...numbersIn(source), ...numbersIn(jd)]);
    for (const tok of body.match(NUM) || []) {
      const n = normNum(tok);
      if (n && !SMALL.has(n) && !known.has(n)) out.push(finding("no_invented_metric", "hard", `'${tok.trim()}' is on neither your resume nor the posting`));
    }
    return out;
  }

  /* ---- gap analysis: gap.py, against the reader's own resume text ---- */

  const STOP = new Set(`the this that these those job jobs position posting positions role roles range
additional information description requirements requirement qualifications qualification preferred minimum
required experience experiences work working team teams company employer employment benefits salary
compensation equal opportunity applicants applicant candidates candidate please apply application you your
our their they will can may must should who what when where why how other others including include includes
included such well also able ability new full time part join build help make take day days year years united
states usa remote hybrid onsite office location locations bachelor bachelors master masters degree university
college we are is in on for and with to of a an as at by or be it from all any`.split(/\s+/));

  const count = (term, low) => (low.match(new RegExp(`(?<![a-z0-9])${term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "g")) || []).length;

  /* lexicon: skill names, from data/skills.json. Returns what the posting asks
     for that is on the resume (use its words), and what is not (add only if
     true). */
  function gap(resumeText, jdText, lexicon, company) {
    const jd = String(jdText || ""), low = jd.toLowerCase(), mine = String(resumeText || "").toLowerCase();
    const have = [], missing = [];
    const seen = new Set();
    for (const name of lexicon || []) {
      const hits = count(name, low);
      if (!hits || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      (count(name, mine) ? have : missing).push([name, hits]);
    }
    const co = new Set(String(company || "").toLowerCase().split(/[^a-z]+/).filter(Boolean));
    for (const tok of new Set(jd.match(/\b[A-Z][A-Za-z0-9+.#-]{2,}\b/g) || [])) {
      const tl = tok.toLowerCase();
      if (STOP.has(tl) || co.has(tl) || seen.has(tl) || mine.includes(tl)) continue;
      const hits = count(tok, low);
      if (hits >= 3) { missing.push([tok, hits]); seen.add(tl); }
    }
    have.sort((a, b) => b[1] - a[1]);
    missing.sort((a, b) => b[1] - a[1]);
    return { have, missing };
  }

  /* ---- the prompts: brief.py and cover.py, for any assistant ---- */

  const SCHEMA = `{
  "identity": {"name": "", "phone": "", "email": "", "links": [{"label": "linkedin.com/in/..."}]},
  "summary": "",
  "education": [{"degree": "", "school": "", "location": "", "grade": "", "dates": "", "honors": ""}],
  "skills": [{"name": "OneWord", "items": ["", ""]}],
  "experience": [{"employer": "", "title": "", "location": "", "dates": "", "bullets": ["", ""]}],
  "projects": [{"name": "", "role": "", "dates": "", "bullet": ""}],
  "certifications": [{"name": "", "issuer": "", "dates": ""}],
  "interests": [],
  "notes": ["anything I should know: terms you did not add because my resume does not support them, places a real number would help"]
}`;

  function tailorPrompt({ resume, jd, job, g }) {
    const L = CHARS_PER_LINE;
    const lines = [
      `Tailor my resume for this job: ${job.title || "[the role]"} at ${job.company || "[the company]"}.`,
      "",
      "My resume is the only source of truth. You may select, reorder and rephrase what is in it, using the posting's own words where they are true of me. You may never add an employer, title, date, school, grade, tool or number that is not in my resume.",
      "",
      "House style (the page will check every one of these):",
      `- One Letter page in 9.2pt serif type, about ${L} characters per full line. The page is nearly full: anything added is paid for by a cut.`,
      `- Professional summary: exactly 3 lines, so ${L * 3 - 30} to ${L * 3 - 8} characters. No mention of visas, sponsorship, work authorization or "seeking a role".`,
      `- Skills: exactly five groups, each named with one word, each row at most ${L - 14} characters after its name. Select and reorder skills that are on my resume; never add one.`,
      `- Experience bullets: at most 2 lines each (at most ${L * 2 - 12} characters). Keep my roles and their order.`,
      "- Projects: one bullet each.",
      "- Never open two bullets anywhere with the same verb. Verbs that fit:",
      ...Object.entries(VERBS).map(([k, v]) => `    ${k}: ${v}`),
      "- No em or en dashes. Never 'headed' (it describes people and teams, not pipelines).",
      "- Every number in a bullet must be one that bullet already had on my resume. Do not move a figure from one role to another.",
      "",
    ];
    if (g && (g.have.length || g.missing.length)) {
      if (g.have.length) lines.push("The posting asks for these, and my resume has them; make sure they are visible: " + g.have.slice(0, 20).map((x) => x[0]).join(", ") + ".");
      if (g.missing.length) lines.push("The posting asks for these, and my resume does not show them. Do not add them; list them in notes: " + g.missing.slice(0, 14).map((x) => x[0]).join(", ") + ".");
      lines.push("");
    }
    lines.push(
      "Reply with JSON only, in exactly this shape (leave out sections my resume does not have):",
      "```json", SCHEMA, "```",
      "",
      "MY RESUME:", "<<<", String(resume || "[paste your resume]").trim(), ">>>",
      "",
      "THE JOB DESCRIPTION:", "<<<", String(jd || "[paste the full job description]").trim(), ">>>",
    );
    return lines.join("\n");
  }

  function coverPrompt({ resume, jd, job }) {
    return [
      `Write a cover letter for ${job.title || "[the role]"} at ${job.company || "[the company]"}, from my resume and the job description below.`,
      "",
      "The register: four paragraphs, about 400 words. Conventional and warm, in full sentences, not clipped ones.",
      "1. Name the role and the company plainly, and why I am writing.",
      "2. Specific company research: a named product, initiative or figure, and why it interests me. This is the paragraph a reader remembers, so no generic praise. Use only facts in the job description or ones I give you; if you have none, write [one specific thing about the company] for me to fill in.",
      "3. My background, broadly. Do not repeat the resume's metrics: the letter complements the resume, it does not restate it.",
      "4. Connect to the company's stated values, quoted from their own words in the posting (or [their values] for me to fill).",
      "Close with thanks and an invitation to talk.",
      "",
      "Within that register: strip every word doing no work ('in order to' is 'to'); short sentences, one idea each; write as a person, not from posting language. A plain sentence beats a clever one. No em or en dashes. No mention of visas, sponsorship, work authorization or 'seeking a role'. No number that is on neither my resume nor the posting.",
      "",
      "Reply with JSON only:",
      "```json",
      '{"salutation": "Dear Hiring Team,", "paragraphs": ["", "", "", ""], "signoff": "Sincerely,", "notes": ["anything I must check or fill in"]}',
      "```",
      "",
      "MY RESUME:", "<<<", String(resume || "[paste your resume]").trim(), ">>>",
      "",
      "THE JOB DESCRIPTION:", "<<<", String(jd || "[paste the full job description]").trim(), ">>>",
    ].join("\n");
  }

  /* "FirstLast" + company + role, for the PDF's file name. */
  function fileStem(name, job, kind) {
    const clean = (s) => String(s || "").replace(/[^A-Za-z0-9]+/g, " ").trim().split(" ")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("");
    return clean(name) + clean(job && job.company) + clean(job && job.title).slice(0, 40) + kind;
  }

  const api = {
    CHARS_PER_LINE, PAGE_BUDGET, extractJson, toDoc, toLetter, buildResume, buildLetter, measure,
    renderInto, fit, check, checkLetter, gap, tailorPrompt, coverPrompt, fileStem, numbersIn,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.JobResume = api;
})(typeof window !== "undefined" ? window : globalThis);
