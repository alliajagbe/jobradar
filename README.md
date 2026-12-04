# JobRadar

A free job board for students and new graduates in STEM, built for anyone on an
F-1 visa and just as useful if you are a US citizen. It collects entry-level
postings straight from company career pages every day, shows which employers
have actually sponsored visas before, and keeps your whole search in one place.

**Open it:** https://alliajagbe.github.io/jobradar

No account, no sign-up, no cost. Everything you enter stays in your browser.

## Why it exists

Job searching is hard enough. On a student visa it has an extra trap: the
costly mistake is often not a weak application but a strong one sent to a
company that has never sponsored anyone. JobRadar puts each employer's public
sponsorship history beside every posting, so you can spend your effort where it
has a chance.

## Getting started

The first visit asks three questions:

1. **Do you need visa sponsorship?** F-1 (student, OPT or STEM OPT), another
   visa, or a US citizen or green card holder. This decides what you see:
   citizens see roles that require citizenship or a clearance and no visa
   details; F-1 students see sponsorship history and visa dates, and roles that
   rule out sponsorship are set aside.
2. **Which fields?** Data and analytics, software, machine learning and AI,
   quant and finance, IT and security, electrical and hardware, mechanical,
   civil and industrial, science and research, product and design. Pick as
   many as you like.
3. **Where?** Cities you would move to, and whether remote counts.

Change your answers any time with the profile pill beside the search box.

## What each tab does

**Jobs.** Every matching posting as a card, newest first, or sorted by how well
it matches your fields. Narrow it with the pills under the search box (job
type, field, how recently it was posted, location) and **Filters** for the
rest. Each card has a status (Interested, Applied, Interviewing, Offer,
Rejected, Hidden), a **Tailor Resume** button, and **View Details**, which shows
the full posting summary and why it scored as it did.

**Tracker.** Every job you gave a status, in one table: counts at the top,
filters by company, role, city, resume or status, and a CSV export.

**Outreach.** Find people to write to at the companies you track (alumni of
your school, or people in the team you want), get a drafting prompt for a short
first note, and log who you wrote to. It counts replies by approach, so you
learn what works.

**Resume.** Paste your resume once. Pick a job, copy the prompt into any AI
assistant (ChatGPT, Claude, Gemini or another), paste its reply back, and the
page sets it in a clean one-page layout, checks it against strict rules
(nothing invented, no bullet over two lines, and so on), and saves it as a PDF.
The same works for cover letters. No API key is needed: you use the assistant
you already have.

**Visa dates.** For F-1 students. Enter your program end date and OPT dates,
and see your OPT filing window, your unemployment days used, your STEM OPT
extension window, and this year's H-1B timeline. Every rule links to the
official USCIS, DHS or Federal Register page it comes from. **Export to
calendar** adds the deadlines to Google, Apple or Outlook calendar.

## Reading the sponsorship signal

| Label | Means |
|---|---|
| Sponsors often | 25 or more certified H-1B filings, at least 3 in the field |
| Has sponsored | At least one certified filing |
| Posting offers sponsorship | The posting itself says so |
| Never filed | Found in the data, no certified filings |
| No filing record | Not matched to any employer in the data |
| No sponsorship | The posting rules it out |
| No lottery | A university or research employer that can file H-1B petitions year-round |

This history comes from the Department of Labor's public H-1B and PERM (green
card) disclosure data. It tells you what an employer has done, not what it will
do for a particular role. Each job's details show how the employer's name was
matched, so you can judge a loose match for yourself.

## Your data stays with you

Your answers, statuses, notes, resume and outreach log are saved in this
browser only. Nothing is sent to a server, and the people who run this site
cannot see it.

That also means:

- **Clearing your browser data erases it.** Use **Export / Import** to download
  a backup now and then.
- **It does not follow you between devices.** Export on one, import on the
  other.
- **A private or incognito window forgets everything** when you close it.

## Visa information is not legal advice

The visa dates and rules here are general information, checked against official
sources on the date shown on the page. Rules change, and your situation may
have details this page cannot know. Confirm anything that matters with your
school's DSO (Designated School Official) or an immigration attorney.

## Keyboard

`/` search · `j` `k` next and previous · `Enter` details · `o` open the posting ·
`s` interested · `a` applied · `x` hide · `Esc` close · `?` all keys

## What it does not cover

- **Only five hiring systems.** Postings come from Greenhouse, Lever, Ashby,
  SmartRecruiters and Workday career pages, about 1,700 companies. A company
  that posts only on LinkedIn or its own custom site will not appear. You can
  add any posting by its link under **Filters**, and it is tracked like the
  rest.
- **US roles only.**
- **E-Verify** is shown only when a posting mentions it. There is no public
  list to check against, so confirm on the official E-Verify site before
  relying on it for STEM OPT.

## Questions, bugs and ideas

Open an issue on GitHub. If a company is missing, a posting is mislabeled, or a
visa rule looks out of date, say which one and link the source; that is often
all it takes to fix it.

Want to help build it? See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT; see [LICENSE](LICENSE). The fonts keep their own license, below.

## Credits

Sponsorship history: US Department of Labor, Office of Foreign Labor
Certification disclosure data. Type: Geist and Geist Mono, and Computer Modern
for resumes, all under the SIL Open Font License (`docs/fonts/OFL.txt`,
`docs/resume/fonts/OFL.txt`).
