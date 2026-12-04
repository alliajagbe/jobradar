# Contributing to JobRadar

Thanks for helping. JobRadar is used by students in the middle of a job search,
often on a visa clock, so two things matter more than anything else here:
**it must be easy to use**, and **what it says must be true**.

## Ground rules

- **No personal data in the repository, ever.** Not yours, not a contact's, not
  a test resume with a real name or phone number. The repo is public and its
  history is permanent. Tests use made-up people at `example.com` addresses.
  A reader's profile, tracker, resume and outreach log live in their browser's
  localStorage and must never be sent anywhere.
- **Visa facts need an official source.** Every rule in
  `docs/data/visa_rules.json` sits beside the USCIS, DHS, Federal Register or
  Department of Labor page it comes from. Change a value only after reading
  that page, and update `reviewed`. `tests/visa.test.js` rejects unofficial
  sources. The page always says it is not legal advice; keep it that way.
- **Show only real data.** A card shows a label only when the data behind it
  exists: no estimated salaries, no blanket "sponsors F-1" tags, no E-Verify
  badge unless the posting says so.
- **No build step, no framework, no API keys.** The page is plain HTML, CSS and
  JavaScript in `docs/`, served by GitHub Pages as it is.
- **Accessible by default.** Keyboard reachable, labelled controls, and text that
  passes WCAG AA contrast in both the light and dark themes.

## Easy first contributions

**A company is missing.** If it hires on Greenhouse, Lever, Ashby,
SmartRecruiters or Workday, add a row to `seeds/boards.csv`:

```
company,source,token,site,wd_num
Example Co,greenhouse,exampleco,,
```

The token is the part of the careers URL after the host
(`boards.greenhouse.io/exampleco`). Workday boards need the tenant, the site and
the `wd` number from the URL. Check it with
`.venv/bin/python -m jobradar verify-boards`.

**A job is in the wrong field, or a good title is rejected.** Titles are
matched by `seeds/titles.csv`; fields and their occupation codes are in
`seeds/fields.csv`; skills and their weights in `seeds/skills.csv`.

**A visa date changed**, or USCIS announced this year's H-1B registration
dates. Edit `docs/data/visa_rules.json` (add the season to `h1b_seasons`), cite
the announcement, update `reviewed`, and run `node --test tests/visa.test.js`.

**A sponsorship match is wrong.** Employer names are matched to the Department
of Labor filings in `jobradar/sponsorship.py`; known aliases are in
`seeds/aliases.csv`.

## Before you open a pull request

```bash
python -m venv .venv && .venv/bin/pip install -r requirements.txt
npm install jsdom --no-save          # only for the page tests

.venv/bin/python -m pytest tests/ -q
node --test tests/
node tests/page.test.js
cd docs && python -m http.server 8777   # look at it at localhost:8777
```

All three suites must pass. If you change how the page looks, check it in both
themes and at phone width, and say in the pull request what you checked. If you
change scoring, change it in both `jobradar/score.py` and `docs/js/score.js`
(see Tests below).

Keep pull requests small and about one thing. Describe what a student will see
differently, not only what the code does.

# How it works

## The pipeline

GitHub Actions is the backend, GitHub Pages is the frontend, and git is the
database. Nothing runs on your laptop and there is no API key anywhere.

```
Actions tab -> "Run workflow"
      |
      v
python -m jobradar refresh          (on GitHub's runner)
  pulls every board in seeds/
  filters, scores, matches sponsorship
  writes data/jobs.jsonl  +  docs/data/jobs.json
  commits if anything changed
      |
      v
GitHub Pages serves docs/
      |
      v
Your browser. Tracking lives in localStorage.
```

## Where the boards come from

1,760 boards, of which 1,610 were found rather than curated.

A hand-written seed list has a flaw no amount of curation fixes: it contains the
companies whoever wrote it already knew. The first version of this list held 128
boards and missed 29 of the 30 largest analyst H-1B sponsors in the country.

The manual workaround people use is a search engine, `site:greenhouse.io
"data analyst"`. Scraping Google is not an option, but the useful half of that
query does not need Google: what it really supplies is **an index of which boards
exist**, and Common Crawl publishes that free and without a key. Read the board
tokens out of that index, then fetch them through the ordinary adapters. A token
yields the whole board with full descriptions, real posting dates and structured
locations; a search result yields a stale snippet.

**Keeping it current.** Common Crawl indexes what it crawled weeks ago, so a
board that launched last week is not in it yet. Re-enumerate roughly monthly:

```bash
.venv/bin/python -m jobradar crawl --enumerate   # writes data/cc_tokens.csv
git add data/cc_tokens.csv && git commit -m "Re-enumerate boards" && git push
```

Then run the **Crawl for boards** workflow, which validates the new tokens and
keeps the ones hiring analysts.

Enumeration runs locally, not in Actions, and that split is deliberate: Common
Crawl throttles cloud IP ranges hard enough that a runner reliably gets 503
where a laptop sails through. Validation only touches the ATS APIs, which do not
care, so it runs on the runner.

## Sources

| Source | Cost per board | Notes |
|---|---|---|
| Greenhouse | 1 request | Whole board with descriptions |
| Ashby | 1 request | Whole board with descriptions |
| Lever | 1 request | Descriptions already plain text |
| SmartRecruiters | paginated + 1 per posting | Hydrated only after the title gate |
| Workday | paginated search + 1 per posting | Per-tenant, needs tenant + wd number + site |

## Running it yourself

```bash
python -m venv .venv && .venv/bin/pip install -r requirements.txt

.venv/bin/python -m jobradar verify-boards      # are the seeded slugs alive
.venv/bin/python -m jobradar -v refresh         # pull, score, publish
.venv/bin/python -m jobradar stats --histogram  # score distribution
cd docs && python -m http.server 8777           # read it at localhost:8777
```

One-time, and better run as workflows because of the download size:

```bash
.venv/bin/python -m jobradar sponsorship        # ~250MB of DOL data per year
.venv/bin/python -m jobradar discover --apply   # probe top sponsors for boards
.venv/bin/python -m jobradar crawl --enumerate  # board tokens from Common Crawl
.venv/bin/python -m jobradar crawl --from-file --apply   # validate them
```

## Retargeting it

- `profile/profile.yaml` — target cities, claimed skills, excluded companies
- `seeds/fields.csv` — the STEM fields covered, each with its SOC codes
- `seeds/titles.csv` — which titles count, in which field, and which are rejected outright
- `seeds/skills.csv` — the skill lexicon, its weights, and the fields each skill counts in
- `jobradar/config.py` `WORKDAY_SEARCH_TERMS` — what Workday tenants are searched for, per field
- `seeds/boards.csv` — companies to watch
- `jobradar/config.py` — every scoring constant, each with a comment saying what
  breaks if you change it

## What is in this repository

Public job postings, a skill keyword list, and the scraper. **Not** here: which
jobs you applied to, your notes, or your resume. Those stay in your browser and
on your disk.

## Tests

```bash
.venv/bin/python -m pytest tests/ -q                                       # pipeline
node --test tests/score.test.js tests/profile.test.js tests/public.test.js tests/visa.test.js tests/outreach.test.js  # page logic
node tests/page.test.js                                                    # the page, end to end
```

Visa dates (the Visa dates tab) come from `docs/data/visa_rules.json`, which is
maintained by hand: every limit sits beside the official USCIS, DHS or Federal
Register page it came from and the day it was checked. Change a value only after
reading its source, and update `reviewed`. Add each new H-1B season to
`h1b_seasons` once USCIS announces it; until then the page shows estimated
dates and says so. `tests/visa.test.js` checks every source is official.

The page scores each job in the reader's browser (`docs/js/score.js`) with the
same rules as `jobradar/score.py`. `tests/fixtures/score_cases.json` holds the
scores both must produce, and a test on each side holds it to them. Change the
scoring in both places, then regenerate with
`.venv/bin/python tests/test_score_parity.py --write`.

The gate tests matter most. The single most important assertion is that
"Applicants must be authorized to work in the United States" does **not** filter
a posting out: someone on OPT is authorized to work. Only the longer form, the
one adding "without sponsorship" or "now or in the future", disqualifies.

## Tailoring a resume on the page

The **Resume** tab, or **Tailor my resume** on any job, works for anyone with no setup.
Paste your resume as plain text and the job description. The page shows which of the
posting's skills your resume already has and which it lacks, then copies a prompt for
whichever AI assistant you use. The prompt carries the house style: one page, a summary
of exactly three lines, bullets of at most two lines, five one-word skill groups, one
bullet per project, no opening verb used twice, no em-dashes, no visa or "seeking"
language, and nothing that is not already on your resume.

Paste the assistant's reply back and the page sets it in the same type and layout as
the command-line pipeline below (`docs/resume/` is a byte-for-byte copy of
`jobradar/resume/theme/`, held there by a test). It measures every rendered line in the
browser, tightens spacing and moves honors to fit one page (never by shrinking the
type), and lists anything that breaks a rule. Any number or skill not found in your own
resume is flagged. **Save as PDF** prints it. Cover letters work the same way, in four
paragraphs of about 400 words. Everything stays in your browser.

The fonts are CMU Serif under the SIL Open Font License (`docs/resume/fonts/OFL.txt`).

### Your own rules, for the command line

The command-line pipeline reads three optional keys from your private
`~/.jobradar/resume/master.yaml`, so nothing personal sits in the code:

```yaml
never_add: [Spark, SAS]             # tools a posting may ask for that you have not used
spellings: {agro-ecological: agroecological}
fit_drops:                          # what the fitter may cut, in order, after spacing
  - {kind: drop_bullet, target: exp.oldjob.b2, label: drop the second OldJob bullet}
  - {kind: drop_role, target: exp.oldjob, label: drop OldJob}
```

PDF filenames come from `identity.name`. The graduation-tense check on cover letters
runs only when `graduation_status` starts with "graduated".

## Cover letters

```bash
.venv/bin/python -m jobradar tailor cover --slug <Slug> --force
```

Reads `~/.jobradar/covers/<Slug>.yaml` (company, role, salutation, address,
paragraphs) and renders a PDF beside the resume. It imports the resume's font faces,
tokens and stylesheet rather than defining its own, so the two documents cannot drift
apart, and it enforces the same rules: no em-dashes, no sponsorship or "seeking
opportunities" language, nothing from the never-add list, and no number that is not
already on the resume. A figure that appears in one and not the other is worse than no
figure.

### Page tests

`tests/page.test.js` runs the published page in a real DOM and checks render,
selection, tracking persistence, filters and the URL hash. It needs jsdom, which
is not a project dependency:

```bash
npm install jsdom && node tests/page.test.js
```

## The Tailor button

Clicking Tailor on a job card needs a local helper running, because a static page
cannot reach your disk or a Claude Code session. Install it once as a login agent:

```bash
scripts/install_helper.sh              # starts now and at every login
scripts/install_helper.sh --uninstall  # stop and remove
```

It costs 19MB and 0% CPU, binds to loopback, and launchd restarts it if it dies.
To run it by hand instead, `.venv/bin/python -m jobradar serve`.

It used to exit after 30 idle minutes, which meant a dead page at the moment you sat
down to work. The Origin, Host and Content-Type checks are what actually guard it; the
timeout was defence in depth that cost more than it saved. Set `JOBRADAR_IDLE_TIMEOUT`
to a number of seconds to bring it back.

Then open **http://localhost:8777**, which serves the same page and the same data. The
header shows **helper on** and every card gets a **Tailor this resume** button. Clicking
it queues the job, the helper fetches the full posting, and a Claude Code session writes
and renders the resume. The card reports queued → briefed → writing → ready, and macOS
notifies you when the PDF lands.

**The button does not work from the github.io URL.** Chrome refuses a cross-origin call
from an HTTPS page to a server on loopback: Private Network Access is enforced in current
Chrome and the preflight headers are not sufficient. Tested and confirmed, not assumed.
The github.io page detects this, says "tailor on localhost" in the header, and links you
across. Its copy-the-command path still works, which is also the phone experience.

This turned out fine. Same-origin was the safer design anyway, because the entire class of
"another website talks to your helper" disappears rather than being defended against.

With the helper running, **Refresh** also starts the workflow in place instead of sending
you to the Actions tab for a second click. It can do that because `gh` is already
authenticated on this machine, so no token ever reaches the browser. The button then
reports queued, running, and finally "Reload for new jobs". Without the helper it stays a
link to the Actions tab.

`python -m jobradar tailor queue` lists what the page has asked for, and flags anything
that has been `writing` for over 30 minutes as stalled, which usually means a session
died mid-job.

**This needs a Claude Code session running and watching the queue.** Entries persist, so
clicking Tailor with no session open is not lost work; it waits.

## Tracker

The **Tracker** tab lists one row per job you have taken an interest in: company, job
title, city, state, whether a resume exists, your application status, and a link. Sortable
by any column, with CSV export.

It merges two halves that each know only part of the story. Your browser knows what you
marked interested or applied; the helper knows which PDFs actually exist on disk. Without
the helper running you get the browser half, which is still the useful half on a phone.

Two columns answer different questions and are deliberately separate:

- **Resume** is about the artifact: **produced** when a PDF exists, **skipped** when you
  ruled the role out, blank when neither has happened. It is derived, not editable.
- **Process** is where you are with the role overall, and you set it: **pending** (the
  default), **complete**, or **dismissed**. Pending is stored as absence rather than as a
  value, so an untouched row stays out of the tracker entirely.

## Finding who to contact

```
python -m jobradar contacts --topic "clinical information extraction large language model"
```

Writes a CSV in the Outreach tab's own columns, so a row pastes straight in.

It joins two public sources. **OpenAlex** says who is publishing what, where, and
in what author position. The **DOL filing table** says whether that employer has
ever had a petition certified. Neither is useful alone: OpenAlex lists
interesting people at places that will never hire you, and the filing table lists
institutions with no named humans in them. Together they give a person, a paper
to open with, and a number saying whether the place can sponsor.

Author position is the proxy for who to write to, because in these fields it
reliably is one. **Last author** is the PI who runs the group and does the
hiring. **First author** did the work, is a peer conversation, and knows what is
open before it is posted. Middle authors are dropped: a list with everyone on it
is a list nobody writes to.

`--sector` takes a comma list of **industry**, **nonprofit**, **academic**,
**government** or **any**, and defaults to `industry,nonprofit`. Industry is the
primary interest; nonprofits bring in the program-evaluation research shops
(RAND, RTI International, Upjohn) that fit the same profile and are usually
cap-exempt. Academic is there when you want it rather than on by default.

Each row says which side of the H-1B cap the employer sits on, because it
changes what the conversation is worth rather than whether to have it:
**H-1B lottery** for a company, **cap-exempt** for a university, hospital or
government lab, and **cap-exempt if a research nonprofit** for a nonprofit,
since that exemption depends on being a research organisation. RAND qualifies;
Mercy Corps, which the same OpenAlex type returns, does not, so the tool says
"check" rather than making a legal claim the data cannot support.

Ranking **tiers** the sponsorship signal rather than sorting on it, then orders
by how recently the paper came out. Sponsorship is a gate, not a gradient: once
an employer clearly sponsors analysts, more filings do not make the person more
worth writing to, and sorting on the raw count is what put Amazon's 16,793 at
the top of every search in the first run. A paper from last month is a better
opening line than one from two years ago.

`--per-institution` defaults to 2. The first run returned eight of ten contacts
at one university, and forty contacts where thirty share an employer is one
option with a lot of names.

### What the filing numbers can and cannot tell you

One institution files under several names, so the counts are merged, and the
`Counted from` column always shows exactly which records were summed. Merging is
only honest if you can see what was merged, and that column has already caught
one bug in this code.

The rule is asymmetric, because English institution names put the distinctive
part first:

- Extra tokens **after** a complete name are a branch of it. `WASHINGTON
  UNIVERSITY` + `IN ST LOUIS`, `JOHNS HOPKINS UNIVERSITY` + `APPLIED PHYSICS
  LAB`. Merged.
- Extra tokens **before** one usually make it a different school sharing a
  system name, so those merge only when the extras are organisational
  boilerplate. `TRUSTEES OF THE UNIVERSITY OF PENNSYLVANIA` is Penn, which is
  where Penn's 480 filings actually sit. `KUTZTOWN UNIVERSITY OF PENNSYLVANIA`
  is not Penn. Without that guard the first live run reported 507 for Penn by
  folding in seven unrelated Pennsylvania state schools.
- A one-token stem never merges. `entity_stem` drops digits, so `DUKE 65`
  reduces to `DUKE` and would otherwise absorb the whole university.
- Generic words cannot carry a merge, and the vocabulary covers corporate
  boilerplate as well as university boilerplate: a bare `MACHINE INTELLIGENCE`
  record was folding into Machine Intelligence Research Institute until the
  matcher's own company stems were unioned in.

Institutions are also re-checked for being in the US. OpenAlex's country filter
is a property of the *work*, so a paper with one US institution anywhere on it
passes, and a Canadian co-author's employer was being looked up in a table of US
petitions and credited with 116 certified filings belonging to someone else.

**Known undercount.** An institution that abbreviates its own front end is not
resolved. `UT SOUTHWESTERN MEDICAL CENTER` and `THE UNIVERSITY OF TEXAS
SOUTHWESTERN MEDICAL CENTER` are one place holding 399 filings between them, and
the second reports 1. Fixing it needs an acronym table, and every heuristic
tried in its place misfired worse: matching the rarest shared token finds
nothing, and matching the last distinctive token claims University of Washington
"may also file as" Washington University, a different school two thousand miles
away. So it stays unmerged and visible rather than guessed at. A single entry in
`Counted from` for a large institution is the tell.

## Outreach

The **Outreach** tab is a separate record, because "what have I applied to" and "who have
I written to, and is anyone owed a reply" are different questions and one table answering
both reads badly. A row here is a person at an organisation, not a posting.

It exists to prevent one specific failure: forgetting the follow-up. Past about forty
contacts that stops being a memory problem, and the follow-up is where a large share of
replies come from. So one follow-up is scheduled on the way in, seven days out, and a row
that has come due is marked across its whole width and sorts to the top. A contact who has
already replied is never due, however old the date on it is.

Two fields earn their place beyond the obvious ones:

- **Pool** is which channel the contact came from: research group, alumni of your school,
  paper author, recruiter, other. Reply rates differ enormously between them, and the only
  way to learn which is worth continuing is to have recorded it *before* the replies came
  in. The cards under the table give reply rate per pool and outline the best one, which
  needs at least three sent before it can win: one reply out of one message is not
  evidence of anything.
- **Hook** is the specific thing you referenced. It is what makes outreach work at all,
  and recording it lets you see later which openers got answered.

Stage runs **no reply yet** to **replied**, **call booked**, **referred**, or **dead end**.
Dead ends sort last whatever column you sort by, since they need nothing from you.

Stored in `localStorage` under its own key, like the tracker, so it never enters the
repository. The Export button writes a backup carrying the tracker, the outreach
log, the candidates and the dismissals; an older export, which was a bare
tracker object, still imports unchanged. Dismissals merge as a union on import,
since a decision to skip somebody is still a decision whichever device made it.

### Finding contacts from the page

The candidates panel at the top of the Outreach tab has its own search: a topic
box, sector checkboxes and a who-to-contact select. It needs **no terminal and
no local helper**, and works on the published site and on a phone.

It runs in the browser. OpenAlex answers cross-origin reads with
`access-control-allow-origin: *`, so the page queries it directly. The one step
a browser cannot do is the sponsorship join, which needs the whole
64,000-employer DOL table and the institution-merge rules, so `jobradar publish`
precomputes it into `docs/data/sponsors.json` and the page fetches that lazily
on the first search. The file is 3.2 MB (815 KB gzipped) and its contents only
change when the LCA data is re-ingested, so git stores no new blob on a routine
refresh.

**`simple_key` is a contract.** `jobradar/contacts.py` and the `simpleKey`
function in `docs/app.js` must agree character for character, or every lookup
silently misses and every employer reads as having no filing record. The Python
is deliberately the dumb half of `employer_norm` so the JavaScript can be five
lines; the index then emits each employer under *both* key forms so the dumb key
still lands on an entry built with the clever one. `tests/test_contacts.py`
lifts the JavaScript out of `app.js`, runs it under node and compares, so the
pair cannot drift unnoticed.

Measured on 100 real papers: of 114 distinct US institutions, 92 had a filing
record and the page resolved **83 of those 92**. The nine misses need the
matcher's fuzzy pass, which stays in Python; they surface as "no filing record"
and drop out, so the page finds slightly fewer people than the CLI would. Fewer
people, never wrong numbers.

The CLI route still works alongside it. **Reload** and **Choose CSV** read
`contacts*.csv` files, the first through the helper's `GET /api/contacts`, which
merges every file newest-first and dedupes on the author id. An unreadable or
half-written CSV is skipped rather than failing the request. Use the CLI when
you want the fuzzy matching the browser cannot do.

### Finding alumni to write to

The bottleneck is not writing notes, it is generating names. A school's alumni
directory answers "what is this person's email address" but not "who should I be writing
to", and LinkedIn's alumni tool answers the second only one filter at a time.

```
python -m jobradar outreach targets
```

It searches the school set in `profile/profile.yaml` (`school: name`,
`linkedin_slug`), and says so if none is set. On the page, each reader gives
their own school at the top of the Outreach tab instead.

So this ranks the employers worth filtering on: ones with an **open role worth
applying for** (score 55 or better, the page's own threshold, so the two agree)
**and a filing record showing they sponsor**. On the current feed that is 199
companies, 86 of which have three or more certified analyst petitions.

The ranking is the opinion. An alum at a company with 229 certified analyst
petitions and three open reqs is worth an hour; an alum at a company with
neither is a pleasant conversation. A company with no filing record at all is
left out, because there is nothing to say about whether it can sponsor.

Each row carries two prefilled searches for alumni at that employer: a
**LinkedIn people search** and the same question asked of **Google**, over
public `linkedin.com/in` profiles. Nothing is scraped: LinkedIn has no public
search API and automating it would risk the account doing it. The loop is
theirs to click — read the names, look each one up in the alumni directory
for an address, add the row.

**The alumni tool itself cannot be deep-linked**, and this was a real bug worth
recording. `linkedin.com/school/<slug>/people/?keywords=PayPal` looks like it
should work and does not: LinkedIn drops a `keywords` param it does not
recognise and renders the unfiltered page, so every row in the sheet bounced
back to the same place. People search does honour a query string, so that is
what the links use, with the school name as an exact phrase to keep the results
to profiles that name the school.

Two details make the difference between a link that loads and a link that finds
anybody. The school is quoted, because an unquoted multi-word name drags in noise. And the
employer is run through `institution_variants` first, the same peeler
sponsorship matching uses: the feed says "DoorDash USA", "AbbVie Inc.",
"Gusto, Inc.", and an exact-phrase search for any of those matches nobody,
because a profile says "DoorDash".

Google earns its column by **failing differently**. Profile pages are public, so
it needs no login and does not thin out when LinkedIn throttles a search. When
one route comes back empty the other usually does not.

For the precise version, open the alumni tool unfiltered and use its own
*Where they work* box — that is a real filter over alumni rather than a keyword
match, and it is the only way to get at it.

### The alumni outreach loop

The **Paste alumni** mode in the Outreach tab is the normal way in: search
your school's alumni directory (linked once you give it on the Outreach tab) or
a LinkedIn alumni page, select the results, copy, paste. No terminal. There is a CLI equivalent for scripted use:

```
python -m jobradar outreach batch < pasted-alumni.txt
python -m jobradar outreach log
```

Finding people and tracking them already worked. The missing step was writing
twenty genuinely different notes a day, which by hand takes two hours and is
deadening, and is therefore the step that decided whether any of it happened.

One sitting, about 25 minutes for 20 people:

| | Step | Who |
|---|---|---|
| 1 | Copy a page of alumni from your school's directory, paste it in | you |
| 2 | Enrich: open roles at their employer, filing record, dedupe | tool |
| 3 | Draft 20 notes from the batch and your resume | an AI assistant |
| 4 | Skim all 20 in one file, send back corrections | you |
| 5 | Copy the approved notes into your email or LinkedIn | you |
| 6 | Read each, press send | you |
| 7 | Log the batch, follow-ups fall due in seven days | tool |

**The split is deliberate.** The tool does data and mechanics and never writes
prose; a session writes the notes. There is no API key for this project, so the
tool could not call a model even if that were a good idea, and templated prose
reads templated. Automate the boring half; leave the half that needs judgment to
a reader who can exercise it.

Two ways to draft, neither needing a key: **Copy prompt** on any contact or any
way into a company copies a prompt, with the person, the hook, the reader's
school, fields and one-line pitch, and the rules (under 120 words, one ask, no
invented facts, no visa talk in a first note), for any AI assistant. For a whole
batch, `.claude/skills/draft-outreach/` is a Claude Code skill that drafts every
person in a downloaded batch file and never sends anything.

A directory page pastes as whatever that site and that browser agreed on. The
shapes handled, each from a real paste:

- **One line per person with the address in the middle** —
  `Jordan Avery Ellison jordan.ellison@example.com HR Data Analyst at ABB
  Americas`. This is what alumni directories commonly give, and the address is the anchor:
  what precedes it is the name, what follows it is the role.
- **`Role at Employer` in one cell**, split on the *last* " at ", because the
  employer is the trailing part and a title can contain the word
  ("Manager at Large at Acme").
- **One profile across several lines** — name, role, address — which is the raw
  shape before the segments are joined up. Taken as one person only when the
  block carries an address or an " at " role, because three bare names in a row
  are three people and not one person with three fields.
- Tab-separated, comma-separated, or one field per line, with chrome like "2nd
  degree", "Connect", "Showing 1-4 of 312 results" and a heading row mixed in.
Fields are identified by shape rather than column order — the cell with an `@` is
the address, a bare four-digit year is the class, the first cell is the name —
because guessing wrong is not a cosmetic error: it mislabels a real person in a
note they are about to read. Nothing is invented: a missing employer stays empty
and the note has one fewer hook.

**The page shows what it read before adding anything**, in an editable table
with what it knows about each employer beside them. That review step is the
guard, and it is why the browser parser is allowed to be simpler than the
Python one: porting 150 lines of shape-matching that six bugs had already been
found in, and keeping two copies honest forever, is a worse trade than five
seconds of looking. Correct a cell and the correction is what gets added.

**Download for drafting** writes the same batch file the CLI produces, so
`/outreach` works on it unchanged and the whole path from paste to draft stays
out of the terminal.

**Employer names carry suffixes the filing table does not.** A directory writes
"ABB Americas" where the DOL table says "ABB", and that one word was the
difference between 104 certified petitions and "no filing record found" on the
first real contact run through this. So `institution_variants` now peels
trailing region and legal words — Americas, USA, EMEA, Group, Holdings, Inc,
LLP — one at a time, always trying the full name first and never peeling down to
nothing. Both the page and the CLI do it, and the cases are pinned.

**The dedupe is the guard that matters most.** Two notes to one alum undoes the
effort of both, and at twenty a day across weeks that is a matter of when rather
than whether. `~/.jobradar/outreach/sent.csv` is an append-only ledger of who
has been written to, and a page export in `~/Desktop/jobs` is read too when one
is there, since the tracker itself lives in `localStorage` where Python cannot
see it. A duplicate inside one paste is reported as "listed twice in this batch"
rather than as already contacted, because those are different things.

**Why the batch is capped at 20.** Twenty personal notes a day from a `.edu`
address is unremarkable. A few hundred near-identical ones in a sitting is a
mail blast: Gmail flags it, recipients recognise it, and a student account is not
worth risking. The alumni directory exists for networking, which is exactly this
use; a mail-merge to everyone in it is not. So nothing here makes the batch
bigger — it makes each note cheap. Ten a day in the first week to warm up.

Batches live under `~/.jobradar/outreach/`, never in the repository. They hold
real names, employers and addresses, this repo is public, and four scheduled
workflows run `git add`, so every path goes through `resume.paths.resolve`, which
raises if a path would land inside the repository tree. A test asserts it.

Drafts are created in Gmail and **never sent programmatically**. That rule is
written into the drafting skill rather than left to a session's judgment.

### Ways into a company

The panel's second mode, **by company**, answers a different question from the
topic search: not who publishes on something, but who can get you a first-round
interview. The company box offers the companies you are tracking and accepts any
other name.

Nothing here is harvested, and that is a limit of what exists rather than
caution. **No ATS exposes a person**: Lever and Greenhouse job payloads carry no
recruiter or hiring-manager field at all. **LinkedIn has no public search API**,
and scraping it would put the scraping account at risk. So every path is a
precisely targeted search you complete by clicking, ranked by how well it
actually converts:

1. **Alumni of your school at the company.** The warmest path. A people
   search, because the alumni tool cannot be deep-linked (above). Until the
   reader gives their school, this row asks for it instead.
2. **The alumni tool, unfiltered**, to filter by hand, when the reader gave
   their school's LinkedIn page. The precise version of the search above.
3. **The same search on Google**, over public profiles. No login, and it does
   not throttle the way LinkedIn's own search does.
4. **The hiring manager**, when a posting named their title. Nine of 101 cached
   descriptions do: "Reporting to the Director of Data Science", "VP, Data
   Analytics". Not a name, but it turns a search returning a hundred people into
   one returning two.
5. **Recruiters at the company.** Lower conversion than a referral, but replying
   is their job.
6. **People already doing the job**, by the reader's own fields (software
   engineers for software, data analysts for data, and so on). A peer referral carries more weight
   internally than a cold recruiter note, and they know what is open before it
   posts.
7. **A published `careers@` address**, where the posting has one. Three of 101.

The panel also lists the roles you are tracking there, so the note can name a
specific req. **Log** prefills the outreach form with the company, pool and hook
and focuses the name box: the name only exists once you have clicked through, and
writing a placeholder row would start inflating the reply rates the
candidate/outreach split exists to protect.

Hiring manager is its own pool rather than being folded into recruiter, because
the two convert differently and per-pool reply rate is the whole point of the
field.

**Accommodation and compliance addresses are excluded by name.** Seven of the
101 descriptions publish one — `candidate_accessibility@`, `usaccommodations@`,
`hiringaccommodations@` — and none publishes a recruiter's address, so without
that guard this feature would mostly surface exactly the wrong thing. They are a
legally-mandated accessibility channel for disability accommodation requests,
not a side door, and a job enquiry sent there reaches people who cannot help.
A test asserts each one is refused.

The two extracted fields are written onto the queue entry when a brief is built,
because that is the only point at which the full description exists: the store
keeps a 400-character snippet, which yields a manager title for 4 of 1,757 jobs.
Reading them back needs the helper running; the other four paths do not.

The school and its LinkedIn slug come from the reader: the Outreach tab on the
page, `school:` in `profile/profile.yaml` for the CLI. Neither can be checked
from here, because LinkedIn refuses automated requests — which is exactly how a
dead `keywords` link once survived as long as it did. If a link lands on the
wrong school or comes back empty, the slug is the thing to correct.

### Reaching the person, and why there is no email column

Each contact carries three ways to find them. The **name** links to their
**ORCID** when OpenAlex has one, which is a profile they curated: employment
history, often a personal site. Coverage runs about two in three. **LinkedIn**
is a prefilled people search on their name and employer, and **Scholar** an
author-profile search, whose page shows a verified institutional email
*domain*. The **paper** link is the thing to open with. A promoted row keeps the
profile link, because after writing to somebody the next thing you want is the
way back to them.

**There is deliberately no email address**, and that is a limit of the data
rather than a choice to do less. OpenAlex carries no emails. Europe PMC's API
returns none for any author and refuses browser requests outright. ORCID public
emails were empty for every author sampled, because almost nobody marks them
public. What remains is parsing corresponding-author lines out of PDFs, which
covers essentially no industry paper and so misses the sector that matters most
here, or generating `firstname.lastname@company.com` permutations and testing
them, which is an email harvester regardless of the intent behind it. The links
above go to places each person chose to publish about themselves. LinkedIn is a
search URL and not a scrape for the same reason: it has no public search API,
and scraping it puts the scraping account at risk.

A test asserts the absence of the field, so if an email column ever appears it
is because somebody decided to add one rather than because it crept in.

When the panel is empty it says why: nothing searched yet, no match for that
topic, helper offline, helper running an older build with no `/api/contacts`
route, no CSVs on disk, or the browser blocking the call. Those used to be one
indistinguishable blank panel, which is how an empty panel became impossible to
debug.

**A candidate is not a contact.** The panel lists people the tool suggested; the
table below lists messages actually sent. They are separate stores on purpose:
if loading a CSV created outreach rows, then "sent this week", the due list and
every per-pool reply rate would be counting messages that were never written,
and those rates are the only reason the pool field exists. **Log it** is the one
place a candidate becomes outreach, and it goes through the same code path as a
hand-typed contact, so the follow-up is scheduled once and in one place.

**Skip** removes somebody for good. Dismissals are stored separately and
permanently, including for promoted rows, because the tool is meant to be re-run
and every run would otherwise resurrect everyone already dealt with.

Each candidate shows the H-1B cap status so you can prioritise without it
deciding for you: **lottery** for a company, **cap-exempt** for a university or
government lab, **check** for a nonprofit, where the exemption depends on it
being a research organisation.



### Security

The helper binds to `127.0.0.1`, which the kernel will not route external packets to, so
it is not reachable from the network. It exits after 30 idle minutes. The only thing that
can reach it is a page in your browser, which is why three checks run on every request:

- **Origin** allowlist. CORS controls who may *read* a response, not who may *send* a
  request, so without this any site you visit could queue jobs.
- **Host** must be loopback, which is what stops a malicious domain pointing its own DNS
  at 127.0.0.1 and being treated as same-origin.
- **Content-Type** must be `application/json` on POST, which forces a preflight so the
  Origin check gets to run before anything executes.

Supporting guards: slugs from a request must match `^[A-Za-z0-9]{1,64}$` before they
reach a filesystem path, `ingest.fetch` refuses non-public addresses and non-http
schemes, and notification text is passed as an argument rather than concatenated into an
AppleScript string.
