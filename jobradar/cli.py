"""JobRadar command line.

Usage:
  python -m jobradar refresh [--source NAME] [--token SLUG] [--limit N]
  python -m jobradar publish
  python -m jobradar stats [--histogram]
  python -m jobradar discover --from-lca [--top N] [--apply]
  python -m jobradar crawl [--limit N] [--apply]
  python -m jobradar tailor brief --find "intel data analyst"
  python -m jobradar tailor render --slug IntelDataAnalyst
  python -m jobradar sponsorship [--years N] [--row-limit N] [--keep-xlsx]
  python -m jobradar contacts --topic "clinical information extraction"
  python -m jobradar outreach batch < alumni.txt
  python -m jobradar verify-boards

Discovery and anything that rewrites a seed file is a dry run until --apply.
"""

from __future__ import annotations

import argparse
import collections
import csv
import datetime as _dt
import pathlib
import sys

from . import config, publish as publish_mod, refresh as refresh_mod, store


def _log(message: str) -> None:
    print(message, flush=True)


def cmd_refresh(args: argparse.Namespace) -> int:
    jobs, report = refresh_mod.run(
        only_source=args.source, only_token=args.token,
        limit_boards=args.limit, progress=_log if args.verbose else None,
    )
    store.save(jobs)
    total, open_ = publish_mod.publish(jobs, report)

    _log("")
    _log(f"boards      {report.boards_ok} ok, {report.boards_failed} failed "
         f"of {report.boards_total}")
    _log(f"postings    {report.postings_seen} seen, {report.new} new")
    _log(f"kept        {report.kept}")
    _log(f"closed      {report.closed}")
    _log(f"pruned      {report.pruned}")
    if report.dropped:
        parts = ", ".join(f"{k} {v}" for k, v in sorted(report.dropped.items()))
        _log(f"filtered    {parts}")
    _log(f"published   {total} cards, {open_} open")
    _log("store       " + ", ".join(f"{name} {size / 1e6:.1f}MB" for name, size in store.sizes()))
    for error in report.errors:
        _log(f"  ! {error}")
    return 0


def cmd_publish(args: argparse.Namespace) -> int:
    total, open_ = publish_mod.publish(list(store.load().values()))
    _log(f"published {total} cards, {open_} open")
    return 0


def cmd_stats(args: argparse.Namespace) -> int:
    jobs = list(store.load().values())
    if not jobs:
        _log("No data. Run `python -m jobradar refresh` first.")
        return 0
    open_jobs = [j for j in jobs if j["status"] == "open"]
    _log(f"{len(jobs)} records: {len(open_jobs)} open, "
         f"{sum(1 for j in jobs if j['status'] == 'dropped')} filtered, "
         f"{sum(1 for j in jobs if j['status'] == 'closed')} closed")

    reasons = collections.Counter(
        j["drop_reason"].split(":")[0] for j in jobs if j.get("drop_reason")
    )
    if reasons:
        _log("filtered by: " + ", ".join(f"{k} {v}" for k, v in reasons.most_common()))

    signals = collections.Counter(j["sponsorship"]["signal"] for j in open_jobs)
    _log("sponsorship: " + ", ".join(f"{k} {v}" for k, v in signals.most_common()))

    sources = collections.Counter(j["source"] for j in open_jobs)
    _log("sources:     " + ", ".join(f"{k} {v}" for k, v in sources.most_common()))

    if args.histogram:
        # The tuning tool for config.SKILL_SATURATION. A spike at the top of the
        # skills band means the constant is too low and everything saturates.
        _log("")
        buckets = collections.Counter((j["score"] // 5) * 5 for j in open_jobs)
        peak = max(buckets.values()) if buckets else 1
        for bucket in sorted(buckets):
            bar = "#" * max(1, round(40 * buckets[bucket] / peak))
            _log(f"  {bucket:3}-{bucket+4:<3} {bar} {buckets[bucket]}")
        scores = sorted(j["score"] for j in open_jobs)
        if scores:
            _log(f"  median {scores[len(scores)//2]}, max {scores[-1]}")
    return 0


def cmd_discover(args: argparse.Namespace) -> int:
    from . import sponsorship
    from .discovery import discover, save_probes, write_discovered

    employers = sponsorship.employer_table()
    if not employers:
        _log("No sponsorship data. Run `python -m jobradar sponsorship` first.")
        return 1

    # Every STEM field now, so rank by all H-1B filings, not analyst ones.
    ranked = sorted(employers.values(), key=lambda e: -e.certified)
    companies = [e.display_name for e in ranked[:args.top]]
    _log(f"probing {len(companies)} top H-1B sponsors")

    found, probes = discover(
        companies, max_probes=args.max_probes,
        progress=_log if args.verbose else None,
    )
    save_probes(probes)
    _log(f"\n{len(found)} boards found from {len(probes)} probes on record")
    for row in found[:40]:
        _log(f"  {row['company'][:34]:34} {row['source']}/{row['token']}")
    if args.apply:
        total = write_discovered(found)
        _log(f"\nwrote seeds/discovered.csv, {total} boards total")
    else:
        _log("\nDry run. Pass --apply to write seeds/discovered.csv.")
    return 0


def cmd_sponsorship(args: argparse.Namespace) -> int:
    from . import lca

    files = lca.latest_per_year(lca.find_lca_files(), years=args.years)
    if not files:
        _log("No LCA files found on the DOL performance page.")
        return 1
    _log("ingesting one file per fiscal year (the quarterly files are cumulative):")
    paths = []
    for name, url in files:
        _log(f"  {name}")
        paths.append(lca.download(url, name, progress=_log))

    totals = lca.ingest(paths, progress=_log, row_limit=args.row_limit)

    # Green card (PERM) history, folded into the same employers. Optional: a
    # PERM file DOL has moved must not cost the H-1B table.
    perm_files = lca.latest_per_year(lca.find_lca_files("PERM"), years=args.years)
    if perm_files:
        _log("ingesting PERM (green card) files:")
        for name, url in perm_files:
            _log(f"  {name}")
            paths.append(path := lca.download(url, name, progress=_log))
            lca.ingest([path], progress=_log, row_limit=args.row_limit, totals=totals, perm=True)
    else:
        _log("no PERM files found on the DOL performance page; skipping green card history")
    _log("")
    lca.verify(totals, progress=_log)
    written = lca.write_table(totals)
    size = config.SPONSORS_CSV_GZ.stat().st_size
    _log(f"\nwrote {config.SPONSORS_CSV_GZ.name}: {written:,} employers, {size >> 10} KB")

    if not args.keep_xlsx:
        for path in paths:
            path.unlink(missing_ok=True)
        _log("removed the source workbooks")
    return 0


def cmd_outreach(args: argparse.Namespace) -> int:
    """Prepare a batch of alumni to write to, or log one that has been drafted."""
    from . import outreach as O

    if args.action == "template":
        _log(O.sheet_template().strip())
        _log("")
        _log("Those exact names, in that order. A heading reading \"Email Address\" "
             "is understood too, but a name the contract does not know is ignored "
             "rather than guessed at.")
        return 0

    if args.action == "batch":
        if args.sheet:
            try:
                people = O.read_sheet(args.sheet)
            except (OSError, ValueError) as exc:
                _log(f"could not read {args.sheet}: {exc}")
                return 1
            text = None
        elif args.paste:
            text = pathlib.Path(args.paste).read_text(encoding="utf-8")
        else:
            _log("Paste the alumni rows, then press Ctrl-D:")
            text = sys.stdin.read()
        if text is not None:
            people = O.parse_paste(text)
        if not people:
            _log("Nothing parsed. Paste name/title/company rows, tab- or "
                 "comma-separated, or one field per line.")
            return 1
        people = O.enrich(people, skip_contacted=not args.include_contacted)
        drafting = [p for p in people if not p.skip]

        # The cap is the point of the design, not a limitation of it. Twenty
        # personal notes a day from a .edu address is unremarkable; a few
        # hundred near-identical ones is a mail blast that Gmail flags and
        # recipients recognise.
        if len(drafting) > args.limit:
            _log(f"{len(drafting)} people parsed; keeping the first {args.limit}. "
                 f"Paste the rest into tomorrow's batch.")
            for extra in drafting[args.limit:]:
                extra.skip = "over today's limit"
            drafting = drafting[:args.limit]

        path = O.write_batch(people)
        _log(f"\n{len(drafting)} to draft, {sum(1 for p in people if p.skip)} skipped")
        with_hook = sum(1 for p in drafting if p.open_roles or p.certified is not None)
        _log(f"{with_hook} of {len(drafting)} have an employer hook "
             f"(open roles or a filing record)")
        _log(f"\nwrote {path}")
        _log("next: open a Claude session and run /outreach to draft them")
        return 0

    if args.action == "log":
        path = pathlib.Path(args.batch) if args.batch else O.resolve(
            "outreach", f"batch-{_dt.date.today().isoformat()}.md")
        if not path.exists():
            _log(f"no batch at {path}")
            return 1
        rows = O.read_batch(path)
        drafted = [(p, d, n) for p, d, n in rows if d]
        missing = [p for p, d, _ in rows if not d]
        if not drafted:
            _log("No drafts written in that batch yet.")
            return 1
        people = [p for p, _, _ in drafted]
        O.append_ledger(people, batch=path.name)
        out = pathlib.Path(args.csv) if args.csv else (
            config.CONTACTS_DIR / f"outreach-{_dt.date.today().isoformat()}.csv")
        O.to_candidates_csv(people, out)
        _log(f"logged {len(people)} to the ledger")
        if missing:
            _log(f"{len(missing)} left undrafted: "
                 + ", ".join(p.name for p in missing[:6]))
        _log(f"wrote {out}")
        _log(f"follow-ups fall due {O.followup_date()}")
        _log("next: load that CSV in the Outreach tab with Choose CSV")
        return 0

    if args.action == "targets":
        if not O.school()[0]:
            _log("Set your school first, in profile/profile.yaml:\n"
                 "  school:\n    name: Example State\n    linkedin_slug: example-state-university")
            return 1
        rows = O.target_companies(limit=args.limit, min_score=args.min_score)
        if not rows:
            _log("No targets. Refresh the job feed first.")
            return 1
        strong = sum(1 for r in rows if r["sponsors_analysts"])
        _log(f"{len(rows)} employers with an open role you would apply for AND a "
             f"filing record; {strong} of them clearly sponsor analysts.\n")
        for r in rows:
            mark = "*" if r["sponsors_analysts"] else " "
            _log(f"{mark} {r['company'][:24]:26s} {r['open_roles']:2d} roles  "
                 f"{r['certified']:5d} cert {r['analyst_certified']:4d} analyst")
            _log(f"    {r['linkedin_search']}")
        out = pathlib.Path(args.csv) if args.csv else (
            config.CONTACTS_DIR / f"alumni-targets-{_dt.date.today().isoformat()}.csv")
        out.parent.mkdir(parents=True, exist_ok=True)
        with out.open("w", newline="") as handle:
            writer = csv.writer(handle)
            writer.writerow(O.TARGET_COLUMNS)
            for r in rows:
                writer.writerow([r.get(c, "") for c in O.TARGET_COLUMNS])
        _log(f"\nwrote {out}")
        if O.alumni_tool_url():
            _log(f"\nThe alumni tool itself is not deep-linkable, so those are "
                 f"people searches.\nFor the precise version, open "
                 f"{O.alumni_tool_url()}\nand type the employer into its own "
                 f'"Where they work" box.')
        return 0

    if args.action == "ledger":
        seen = O.load_ledger()
        _log(f"{len(seen)} people written to")
        for row in list(seen.values())[-args.limit:]:
            _log(f"  {row.get('sent','')}  {row.get('name','')[:26]:28s} "
                 f"{row.get('company','')[:24]}")
        return 0

    _log(f"unknown action {args.action}")
    return 1


def cmd_contacts(args: argparse.Namespace) -> int:
    """Named people to write to, joined to whether their employer sponsors."""
    from . import contacts as contacts_mod

    topics = [t.strip() for t in args.topic if t.strip()]
    if not topics:
        _log("Give at least one --topic.")
        return 1

    sectors = [s.strip() for s in (args.sector or "").split(",") if s.strip()] \
        or list(contacts_mod.DEFAULT_SECTORS)
    unknown = [s for s in sectors if s != "any" and s not in contacts_mod.SECTOR_TYPES]
    if unknown:
        _log(f"Unknown sector: {', '.join(unknown)}. "
             f"Choose from {', '.join(contacts_mod.SECTOR_TYPES)}, any.")
        return 1
    _log(f"since {args.since or 'eighteen months ago'}, US {'/'.join(sectors)}, "
         f"{'PIs and first authors' if args.position == 'both' else args.position + 's'} only")
    positions = {"both": ("last", "first"), "pi": ("last",), "first": ("first",)}[args.position]
    rows = contacts_mod.find(
        topics, since=args.since, pages=args.pages, min_filings=args.min_filings,
        positions=positions, limit=args.limit, sectors=sectors,
        per_institution=args.per_institution, progress=_log)

    if not rows:
        _log("\nNothing matched. Try a broader topic, an earlier --since, "
             "or --min-filings 0 to include institutions with no filing record.")
        return 0

    _log("")
    for c in rows:
        _log(f"{c.person}  [{c.position}]")
        cap = {"subject": "H-1B lottery", "exempt": "cap-exempt",
               "check": "cap-exempt if a research nonprofit"}[c.cap]
        _log(f"  {c.institution} - {c.certified} certified, "
             f"{c.analyst_certified} in analyst roles - {cap}")
        if c.merged_from.count(";"):
            # The audit trail for the merge. One record where you expected
            # several can mean the institution abbreviates its own name; see
            # resolve_institution on why that is not guessed at.
            _log(f"  counted from {c.merged_from}")
        _log(f"  hook: {c.paper[:96]}{'...' if len(c.paper) > 96 else ''}")
        _log(f"  {c.link}")
        _log("")

    out = args.csv or (config.CONTACTS_DIR / f"contacts-{_dt.date.today().isoformat()}.csv")
    written = contacts_mod.write_csv(rows, pathlib.Path(out))
    _log(f"wrote {out}: {written} contacts, in the outreach tracker's columns")
    return 0


def cmd_crawl(args: argparse.Namespace) -> int:
    """Find boards from the Common Crawl index, keep the ones hiring analysts.

    The two halves are separable on purpose. Enumeration reads Common Crawl,
    which throttles cloud IPs hard enough that a GitHub runner gets 503 where a
    laptop sails through. Validation reads the ATS APIs, which do not care where
    the request comes from. So enumeration runs locally and commits its token
    list, and the long validation pass runs on the runner.
    """
    import csv as _csv

    from . import crawl

    if args.from_file:
        candidates = _read_tokens(config.CC_TOKENS_CSV)
        if not candidates:
            _log(f"No tokens in {config.CC_TOKENS_CSV}. Run `crawl --enumerate` first.")
            return 1
        _log(f"loaded {sum(len(v) for v in candidates.values())} tokens from "
             f"{config.CC_TOKENS_CSV.name}")
        return _validate(candidates, args)

    # Several indexes, not one. Which ATS hosts a given monthly crawl contains
    # varies enormously, and reading only the newest is why whole sources came
    # back nearly empty.
    if args.index:
        index_ids = [args.index]
    else:
        index_ids = crawl.recent_indexes(args.cc_indexes)
    _log(f"reading board tokens from {len(index_ids)} Common Crawl index(es): "
         f"{', '.join(index_ids)}")
    sources = [s for s in (args.sources.split(",") if args.sources
                           else crawl.DEFAULT_SOURCES) if s.strip()]
    candidates = {}
    for source in sources:
        try:
            candidates[source] = crawl.tokens_for(
                source, index_ids, progress=_log if args.verbose else None)
        except crawl.CrawlError as exc:
            # One throttled source must not end the run, but it must not look
            # like a clean zero either.
            _log(f"  ! {source}: {exc}")
            continue
        _log(f"  {source}: {len(candidates[source])} tokens")
    if not candidates:
        _log("")
        _log("Read no board tokens at all. Common Crawl throttles cloud IPs "
             "hard, so a runner often gets 503 where a laptop does not. "
             "Re-run, or run it locally with `python -m jobradar crawl --apply`.")
        return 1
    if args.limit:
        candidates = {s: set(sorted(t)[:args.limit]) for s, t in candidates.items()}

    if args.enumerate_only:
        config.CC_TOKENS_CSV.parent.mkdir(parents=True, exist_ok=True)
        with config.CC_TOKENS_CSV.open("w", newline="", encoding="utf-8") as fh:
            writer = _csv.writer(fh)
            writer.writerow(["source", "token"])
            for source in sorted(candidates):
                for token in sorted(candidates[source]):
                    writer.writerow([source, token])
        total = sum(len(t) for t in candidates.values())
        _log(f"wrote {config.CC_TOKENS_CSV}, {total} tokens")
        return 0

    return _validate(candidates, args)


def _read_tokens(path) -> dict[str, set[str]]:
    import csv as _csv
    if not path.exists():
        return {}
    out: dict[str, set[str]] = {}
    with path.open(newline="", encoding="utf-8") as fh:
        for row in _csv.DictReader(fh):
            out.setdefault(row["source"], set()).add(row["token"])
    return out


def _validate(candidates: dict, args: argparse.Namespace) -> int:
    import csv as _csv

    from . import crawl

    known = set()
    for path in (config.BOARDS_CSV, config.SEEDS_DIR / "discovered.csv"):
        if path.exists():
            with path.open(newline="", encoding="utf-8") as fh:
                known.update((r["source"], r["token"]) for r in _csv.DictReader(fh))
    total = sum(len(t) for t in candidates.values())
    _log("")
    _log(f"checking {total} candidates against {len(known)} already known")

    kept = crawl.live_boards(candidates, known=known, workers=args.workers,
                             progress=_log)
    kept.sort(key=lambda r: -r["hits"])
    _log("")
    _log(f"{len(kept)} boards carry at least one target role")
    for row in kept[:30]:
        _log(f"  {row['hits']:3} of {row['total']:4}  {row['company'][:30]:30} "
             f"{row['source']}/{row['token']}")

    if args.apply:
        from .discovery import write_discovered
        written = write_discovered([{k: r[k] for k in
                                     ("company", "source", "token", "site", "wd_num")}
                                    for r in kept])
        _log(f"wrote seeds/discovered.csv, {written} boards total")
    else:
        _log("Dry run. Pass --apply to write seeds/discovered.csv.")
    return 0


def cmd_verify_boards(args: argparse.Namespace) -> int:
    """Probe every seeded board. A seed file full of dead tokens costs a failed
    board every run and teaches you to ignore the error log."""
    from concurrent.futures import ThreadPoolExecutor

    from .sources import build_sources, http

    sources = build_sources()
    rows = [r for r in csv.DictReader(config.BOARDS_CSV.open(newline="", encoding="utf-8"))
            if r["source"] != "workday"]

    def probe(row):
        try:
            return row, sources[row["source"]].probe(row["token"], row["company"]).verdict
        except Exception as exc:                      # noqa: BLE001
            return row, f"error:{type(exc).__name__}"

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(probe, rows))
    http.close()

    bad = [(r, v) for r, v in results if v != "confirmed"]
    _log(f"{len(results) - len(bad)}/{len(results)} boards confirmed")
    for row, verdict in bad:
        _log(f"  {verdict:16} {row['company']} -> {row['source']}/{row['token']}")
    return 1 if bad else 0


def cmd_serve(args: argparse.Namespace) -> int:
    from .serve import run
    return run(port=args.port, verbose=args.verbose)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="jobradar", description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("-v", "--verbose", action="store_true", help="per-board progress")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("refresh", help="pull boards, score, publish")
    p.add_argument("--source", help="only this ATS")
    p.add_argument("--token", help="only this board slug")
    p.add_argument("--limit", type=int, help="only the first N boards")
    p.set_defaults(func=cmd_refresh)

    p = sub.add_parser("publish", help="rewrite docs/data from the store")
    p.set_defaults(func=cmd_publish)

    p = sub.add_parser("stats", help="what is in the store")
    p.add_argument("--histogram", action="store_true", help="score distribution")
    p.set_defaults(func=cmd_stats)

    p = sub.add_parser("discover", help="probe for new boards")
    p.add_argument("--from-lca", action="store_true", default=True)
    # 300 was 0.5% of the employers on file and the cut-off cost real boards:
    # a firm ranked 1246th had an ordinary Greenhouse board whose correct slug
    # was the first candidate generated for it. Probes are cached forever, so
    # depth is paid for once.
    p.add_argument("--top", type=int, default=2000, help="top N sponsors to probe")
    p.add_argument("--max-probes", type=int, default=25000)
    p.add_argument("--apply", action="store_true", help="write seeds/discovered.csv")
    p.set_defaults(func=cmd_discover)

    p = sub.add_parser("sponsorship", help="ingest DOL H-1B filing data")
    p.add_argument("--years", type=int, default=2, help="fiscal years to ingest")
    p.add_argument("--row-limit", type=int, help="stop early, for a smoke test")
    p.add_argument("--keep-xlsx", action="store_true", help="keep the 252MB source files")
    p.set_defaults(func=cmd_sponsorship)

    from .resume.cli import add_parser as _add_tailor
    _add_tailor(sub)

    p = sub.add_parser("crawl", help="find every board via the Common Crawl index")
    p.add_argument("--index", help="a single Common Crawl index id")
    p.add_argument("--cc-indexes", type=int, default=6,
                   help="how many recent Common Crawl indexes to union (default 6)")
    p.add_argument("--sources", help="comma separated, default all crawlable")
    p.add_argument("--limit", type=int, help="only the first N tokens per source")
    p.add_argument("--workers", type=int, default=8)
    p.add_argument("--enumerate", dest="enumerate_only", action="store_true",
                   help="only read tokens from Common Crawl, write data/cc_tokens.csv")
    p.add_argument("--from-file", action="store_true",
                   help="validate the tokens in data/cc_tokens.csv (skips Common Crawl)")
    p.add_argument("--apply", action="store_true", help="write seeds/discovered.csv")
    p.set_defaults(func=cmd_crawl)

    p = sub.add_parser("serve", help="local helper the page's Tailor button talks to")
    p.add_argument("--port", type=int, default=config.HELPER_PORT)
    p.set_defaults(func=cmd_serve)

    p = sub.add_parser("outreach", help="prepare and log batches of alumni outreach")
    p.add_argument("action", choices=["batch", "log", "ledger", "template", "targets"],
                   help="batch: enrich a sheet or a pasted list; log: record a drafted "
                        "batch; ledger: who has been written to; template: the sheet's "
                        "column names")
    p.add_argument("--sheet", help="a CSV or .xlsx in the column contract "
                                   "(see `outreach template`)")
    p.add_argument("--paste", help="file holding the pasted rows (default: stdin)")
    p.add_argument("--batch", help="the batch file to log (default: today's)")
    p.add_argument("--csv", help="where to write the CSV for the Outreach tab")
    p.add_argument("--limit", type=int, default=20,
                   help="people per batch (default 20; see the module docstring "
                        "on why this is capped)")
    p.add_argument("--min-score", type=int, default=55,
                   help="lowest job score that counts as a role worth applying for "
                        "(default 55, matching the page)")
    p.add_argument("--include-contacted", action="store_true",
                   help="keep people already in the ledger, normally skipped")
    p.set_defaults(func=cmd_outreach)

    p = sub.add_parser("contacts", help="named people to write to, with their employer's filing record")
    p.add_argument("--topic", action="append", default=[], required=True,
                   help="what they publish on; repeatable")
    p.add_argument("--since", help="earliest publication date, YYYY-MM-DD (default: 18 months ago)")
    p.add_argument("--position", choices=["both", "pi", "first"], default="both",
                   help="PI (last author), first author, or both (default)")
    p.add_argument("--min-filings", type=int, default=1,
                   help="skip institutions with fewer certified petitions (default 1; 0 to include all)")
    p.add_argument("--sector", default="industry,nonprofit",
                   help="comma list of industry, nonprofit, academic, government, or any "
                        "(default: industry,nonprofit)")
    p.add_argument("--pages", type=int, default=2, help="pages of 100 results per topic (default 2)")
    p.add_argument("--limit", type=int, default=40, help="contacts to keep (default 40)")
    p.add_argument("--per-institution", type=int, default=2,
                   help="contacts per institution before spreading to others (default 2; 0 for no cap)")
    p.add_argument("--csv", help="where to write the CSV")
    p.set_defaults(func=cmd_contacts)

    p = sub.add_parser("verify-boards", help="probe every seeded board")
    p.set_defaults(func=cmd_verify_boards)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
