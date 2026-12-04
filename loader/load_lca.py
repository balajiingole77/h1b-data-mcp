#!/usr/bin/env python3
"""
load_lca.py: load U.S. Department of Labor LCA disclosure files (.xlsx) into
a local SQLite database that the local MCP server reads.

    python loader/load_lca.py data/raw/LCA_Disclosure_Data_FY2026_Q4.xlsx
    python loader/load_lca.py data/raw/*.xlsx --db data/h1b.sqlite
    python loader/load_lca.py data/raw/*.xlsx --dry-run

Behaviour you can rely on:

* Safe to re-run. Rows are upserted by case_number. DOL files are cumulative
  within a fiscal year (Q4 contains everything in Q1-Q3, with updated
  statuses), so a row from a newer file replaces the same case from an older
  one, and an older file never overwrites a newer one, whatever order you load
  them in.
* Files already loaded (same name and size, status complete) are skipped.
  Pass --force to reload. A file interrupted mid-load is reloaded from the
  start on the next run; upserts make that harmless.
* Progress is committed and logged every --batch-rows rows.
* Fails loud: missing required columns, or more than 5% of a file's rows
  skipped, stops the run with a non-zero exit code.
* Personal data is never read: point-of-contact, attorney and preparer names,
  emails and phones, employer phones, street addresses and FEIN are not in
  the column map, so they never reach the database.

Supported layouts: the FY2020+ "LCA_Disclosure_Data" files, and the FY2019
"H-1B_Disclosure_Data" file (first worksite only). Older files use different
column names; the loader lists what it could not find instead of guessing.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sqlite3
import sys
import time

try:
    from openpyxl import load_workbook
except ImportError:  # pragma: no cover
    sys.exit("openpyxl is required: pip install -r loader/requirements.txt")

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCHEMA_PATH = os.path.join(ROOT, "schema", "lca.sql")
DEFAULT_DB = os.path.join(ROOT, "data", "h1b.sqlite")

MAX_SKIP_RATE = 0.05
MIN_ANNUAL_WAGE = 15_000
MAX_ANNUAL_WAGE = 2_000_000

# Normalized source header (uppercase, letters and digits only) -> field.
# FY2019 files number their worksite columns (_1 .. _10); we take _1.
ALIASES: dict[str, list[str]] = {
    "case_number": ["CASENUMBER"],
    "case_status": ["CASESTATUS"],
    "received_date": ["RECEIVEDDATE", "CASESUBMITTED"],
    "decision_date": ["DECISIONDATE"],
    "visa_class": ["VISACLASS"],
    "job_title": ["JOBTITLE"],
    "soc_code": ["SOCCODE"],
    "soc_title": ["SOCTITLE"],
    "full_time": ["FULLTIMEPOSITION"],
    "begin_date": ["BEGINDATE", "PERIODOFEMPLOYMENTSTARTDATE"],
    "end_date": ["ENDDATE", "PERIODOFEMPLOYMENTENDDATE"],
    "total_workers": ["TOTALWORKERPOSITIONS"],
    "employer_name": ["EMPLOYERNAME"],
    "employer_city": ["EMPLOYERCITY"],
    "employer_state": ["EMPLOYERSTATE"],
    "naics_code": ["NAICSCODE"],
    "worksite_city": ["WORKSITECITY", "WORKSITECITY1"],
    "worksite_county": ["WORKSITECOUNTY", "WORKSITECOUNTY1"],
    "worksite_state": ["WORKSITESTATE", "WORKSITESTATE1"],
    "worksite_postal_code": ["WORKSITEPOSTALCODE", "WORKSITEPOSTALCODE1"],
    "wage_from": ["WAGERATEOFPAYFROM", "WAGERATEOFPAYFROM1"],
    "wage_to": ["WAGERATEOFPAYTO", "WAGERATEOFPAYTO1"],
    "wage_unit": ["WAGEUNITOFPAY", "WAGEUNITOFPAY1"],
    "prevailing_wage": ["PREVAILINGWAGE", "PREVAILINGWAGE1"],
    "pw_unit": ["PWUNITOFPAY", "PWUNITOFPAY1"],
    "pw_wage_level": ["PWWAGELEVEL", "PWWAGELEVEL1"],
    "h1b_dependent": ["H1BDEPENDENT"],
    "willful_violator": ["WILLFULVIOLATOR"],
    "lawfirm_name": ["LAWFIRMNAMEBUSINESSNAME", "AGENTATTORNEYLAWFIRMBUSINESSNAME"],
}
REQUIRED = ["case_number", "case_status", "employer_name", "job_title", "wage_from", "wage_unit"]

DB_COLUMNS = [
    "case_number", "fiscal_year", "source_rank", "case_status", "received_date",
    "decision_date", "visa_class", "job_title", "soc_code", "soc_title", "full_time",
    "begin_date", "end_date", "total_workers", "employer_name", "employer_key",
    "employer_city", "employer_state", "naics_code", "worksite_city", "worksite_county",
    "worksite_state", "worksite_postal_code", "wage_from", "wage_to", "wage_unit",
    "wage_annual", "prevailing_wage", "pw_unit", "pw_annual", "pw_wage_level",
    "h1b_dependent", "willful_violator", "lawfirm_name", "source_file",
]

UNIT_MULTIPLIER = {"year": 1, "hour": 2080, "month": 12, "week": 52, "bi-weekly": 26, "biweekly": 26}

NAME_SUFFIXES = {
    "INC", "INCORPORATED", "LLC", "CORP", "CORPORATION", "CO", "COMPANY", "LTD",
    "LIMITED", "LP", "LLP", "PC", "PLLC", "PA",
}

UPSERT_SQL = (
    f"INSERT INTO lca_cases ({', '.join(DB_COLUMNS)}) "
    f"VALUES ({', '.join('?' for _ in DB_COLUMNS)}) "
    "ON CONFLICT(case_number) DO UPDATE SET "
    + ", ".join(f"{c} = excluded.{c}" for c in DB_COLUMNS if c != "case_number")
    + " WHERE excluded.source_rank >= lca_cases.source_rank"
)

REBUILD_EMPLOYER_STATS_SQL = """
DELETE FROM employer_stats;
INSERT INTO employer_stats
SELECT a.employer_key, latest.employer_name, latest.employer_state,
       a.filings, a.certified, a.denied, a.withdrawn, a.first_fy, a.last_fy,
       a.h1b_dependent, a.willful_violator
FROM (
  SELECT employer_key,
         COUNT(*) AS filings,
         SUM(case_status = 'Certified') AS certified,
         SUM(case_status = 'Denied') AS denied,
         SUM(case_status LIKE '%Withdrawn%') AS withdrawn,
         MIN(fiscal_year) AS first_fy,
         MAX(fiscal_year) AS last_fy,
         MAX(COALESCE(h1b_dependent, '') = 'Yes') AS h1b_dependent,
         MAX(COALESCE(willful_violator, '') = 'Yes') AS willful_violator
  FROM lca_cases WHERE employer_key IS NOT NULL AND employer_key <> ''
  GROUP BY employer_key
) AS a
JOIN (
  -- Exactly one MAX() here, so SQLite takes the bare columns from that row:
  -- the employer's name and state as written on its most recent filing.
  SELECT employer_key, employer_name, employer_state,
         MAX(source_rank * 100000000 + CAST(COALESCE(REPLACE(decision_date, '-', ''), '0') AS INTEGER))
  FROM lca_cases WHERE employer_key IS NOT NULL AND employer_key <> ''
  GROUP BY employer_key
) AS latest USING (employer_key);
"""

INDEX_SQL = """
CREATE INDEX IF NOT EXISTS idx_cases_employer ON lca_cases(employer_key);
CREATE INDEX IF NOT EXISTS idx_cases_soc ON lca_cases(soc_code);
CREATE INDEX IF NOT EXISTS idx_cases_worksite ON lca_cases(worksite_state, worksite_city);
CREATE INDEX IF NOT EXISTS idx_cases_fy ON lca_cases(fiscal_year);
CREATE INDEX IF NOT EXISTS idx_employer_stats_name ON employer_stats(employer_name);
"""


def log(msg: str) -> None:
    print(f"[load_lca] {msg}", file=sys.stderr, flush=True)


def norm_header(h: object) -> str:
    return re.sub(r"[^A-Z0-9]", "", str(h or "").upper())


def parse_source(filename: str) -> tuple[int, int]:
    """Fiscal year and quarter from a DOL file name. Annual files count as Q4."""
    base = os.path.basename(filename).upper()
    m = re.search(r"FY[\s_-]?(\d{4}|\d{2})(?!\d)", base)
    if not m:
        raise ValueError(f"cannot find a fiscal year (FYyyyy) in file name: {filename}; pass --fiscal-year")
    year = int(m.group(1))
    if year < 100:
        year += 2000
    q = re.search(r"_Q([1-4])(?!\d)", base)
    return year, int(q.group(1)) if q else 4


def clean(v: object) -> str | None:
    if v is None:
        return None
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    s = str(v).strip()
    return s or None


def to_date(v: object) -> str | None:
    if isinstance(v, dt.datetime):
        return v.date().isoformat()
    if isinstance(v, dt.date):
        return v.isoformat()
    s = clean(v)
    if not s:
        return None
    for fmt in ("%Y-%m-%d", "%m/%d/%Y", "%Y-%m-%d %H:%M:%S", "%m/%d/%y"):
        try:
            return dt.datetime.strptime(s, fmt).date().isoformat()
        except ValueError:
            continue
    return None


def to_number(v: object) -> float | None:
    if isinstance(v, (int, float)):
        return float(v)
    s = clean(v)
    if not s:
        return None
    s = re.sub(r"[$,\s]", "", s)
    try:
        return float(s)
    except ValueError:
        return None


def to_int(v: object) -> int | None:
    n = to_number(v)
    return int(n) if n is not None else None


def yes_no(v: object) -> int | None:
    s = (clean(v) or "").upper()
    if s in ("Y", "YES"):
        return 1
    if s in ("N", "NO"):
        return 0
    return None


def norm_yes_no_text(v: object) -> str | None:
    flag = yes_no(v)
    return None if flag is None else ("Yes" if flag else "No")


def annualize(amount: float | None, unit: str | None) -> float | None:
    if amount is None or not unit:
        return None
    mult = UNIT_MULTIPLIER.get(unit.strip().lower())
    return amount * mult if mult else None


def plausible(annual: float | None) -> float | None:
    if annual is None:
        return None
    return annual if MIN_ANNUAL_WAGE <= annual <= MAX_ANNUAL_WAGE else None


def employer_key(name: str | None) -> str | None:
    if not name:
        return None
    s = name.upper().replace("&", " AND ").replace(".", "")
    s = re.sub(r"[^A-Z0-9]+", " ", s).split()
    if s and s[0] == "THE":
        s = s[1:]
    while s and s[-1] in NAME_SUFFIXES:
        s = s[:-1]
    return " ".join(s) or None


def map_headers(header_row: tuple) -> tuple[dict[str, int], list[str]]:
    positions = {norm_header(h): i for i, h in enumerate(header_row) if h is not None}
    mapping: dict[str, int] = {}
    for field, names in ALIASES.items():
        for n in names:
            if n in positions:
                mapping[field] = positions[n]
                break
    missing = [f for f in REQUIRED if f not in mapping]
    return mapping, missing


def build_row(cells: tuple, m: dict[str, int], fy: int, rank: int, source: str) -> tuple | None:
    def g(field: str) -> object:
        i = m.get(field)
        return cells[i] if i is not None and i < len(cells) else None

    case_number = clean(g("case_number"))
    if not case_number:
        return None
    name = clean(g("employer_name"))
    wage_from = to_number(g("wage_from"))
    wage_unit = clean(g("wage_unit"))
    pw = to_number(g("prevailing_wage"))
    pw_unit = clean(g("pw_unit"))
    state = clean(g("worksite_state"))
    values = {
        "case_number": case_number,
        "fiscal_year": fy,
        "source_rank": rank,
        "case_status": clean(g("case_status")),
        "received_date": to_date(g("received_date")),
        "decision_date": to_date(g("decision_date")),
        "visa_class": clean(g("visa_class")),
        "job_title": clean(g("job_title")),
        "soc_code": clean(g("soc_code")),
        "soc_title": clean(g("soc_title")),
        "full_time": yes_no(g("full_time")),
        "begin_date": to_date(g("begin_date")),
        "end_date": to_date(g("end_date")),
        "total_workers": to_int(g("total_workers")),
        "employer_name": name,
        "employer_key": employer_key(name),
        "employer_city": clean(g("employer_city")),
        "employer_state": clean(g("employer_state")),
        "naics_code": clean(g("naics_code")),
        "worksite_city": (clean(g("worksite_city")) or "").title() or None,
        "worksite_county": clean(g("worksite_county")),
        "worksite_state": state.upper() if state else None,
        "worksite_postal_code": clean(g("worksite_postal_code")),
        "wage_from": wage_from,
        "wage_to": to_number(g("wage_to")),
        "wage_unit": wage_unit,
        "wage_annual": plausible(annualize(wage_from, wage_unit)),
        "prevailing_wage": pw,
        "pw_unit": pw_unit,
        "pw_annual": plausible(annualize(pw, pw_unit)),
        "pw_wage_level": clean(g("pw_wage_level")),
        "h1b_dependent": norm_yes_no_text(g("h1b_dependent")),
        "willful_violator": norm_yes_no_text(g("willful_violator")),
        "lawfirm_name": clean(g("lawfirm_name")),
        "source_file": source,
    }
    return tuple(values[c] for c in DB_COLUMNS)


def open_db(path: str) -> sqlite3.Connection:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    conn = sqlite3.connect(path)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    with open(SCHEMA_PATH, encoding="utf-8") as f:
        conn.executescript(f.read())
    return conn


def now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")


def load_file(conn: sqlite3.Connection | None, path: str, args: argparse.Namespace) -> dict:
    source = os.path.basename(path)
    size = os.path.getsize(path)
    fy, quarter = (args.fiscal_year, 4) if args.fiscal_year else parse_source(source)
    rank = fy * 10 + quarter

    if conn is not None and not args.force:
        row = conn.execute(
            "SELECT status, file_size FROM load_manifest WHERE source_file = ?", (source,)
        ).fetchone()
        if row and row[0] == "complete" and row[1] == size:
            log(f"skip {source}: already loaded (use --force to reload)")
            return {"file": source, "status": "skipped_already_loaded"}

    log(f"open {source} (FY{fy} Q{quarter}, {size / 1e6:.0f} MB); large files take a few minutes")
    wb = load_workbook(path, read_only=True, data_only=True)
    try:
        rows = wb.worksheets[0].iter_rows(values_only=True)
        header = next(rows, None)
        if header is None:
            raise SystemExit(f"FAIL {source}: empty workbook")
        mapping, missing = map_headers(header)
        if missing:
            raise SystemExit(
                f"FAIL {source}: required columns not found: {', '.join(missing)}. "
                "This layout is not supported (see README, 'Supported files')."
            )
        log(f"{source}: mapped {len(mapping)} of {len(ALIASES)} fields")

        stats = {"rows_read": 0, "rows_written": 0, "rows_skipped": 0, "wage_nulled": 0}
        reasons: dict[str, int] = {}

        if conn is not None:
            conn.execute(
                "INSERT INTO load_manifest (source_file, fiscal_year, source_rank, file_size, status, started_at) "
                "VALUES (?, ?, ?, ?, 'in_progress', ?) ON CONFLICT(source_file) DO UPDATE SET "
                "fiscal_year=excluded.fiscal_year, source_rank=excluded.source_rank, file_size=excluded.file_size, "
                "status='in_progress', rows_read=0, rows_upserted=0, rows_skipped=0, wage_nulled=0, "
                "skip_reasons='{}', started_at=excluded.started_at, finished_at=NULL",
                (source, fy, rank, size, now()),
            )
            conn.commit()

        batch: list[tuple] = []
        started = time.time()
        wage_idx = DB_COLUMNS.index("wage_annual")
        from_idx = DB_COLUMNS.index("wage_from")

        def flush() -> None:
            if conn is None or not batch:
                batch.clear()
                return
            before = conn.total_changes
            conn.executemany(UPSERT_SQL, batch)
            stats["rows_written"] += conn.total_changes - before
            batch.clear()
            conn.execute(
                "UPDATE load_manifest SET rows_read=?, rows_upserted=?, rows_skipped=?, wage_nulled=?, "
                "skip_reasons=? WHERE source_file=?",
                (stats["rows_read"], stats["rows_written"], stats["rows_skipped"], stats["wage_nulled"],
                 json.dumps(reasons), source),
            )
            conn.commit()

        for cells in rows:
            if cells is None or all(c is None for c in cells):
                continue
            stats["rows_read"] += 1
            built = build_row(cells, mapping, fy, rank, source)
            if built is None:
                stats["rows_skipped"] += 1
                reasons["missing_case_number"] = reasons.get("missing_case_number", 0) + 1
            else:
                if built[wage_idx] is None and built[from_idx] is not None:
                    stats["wage_nulled"] += 1
                batch.append(built)
            if args.dry_run and stats["rows_read"] >= args.dry_run_rows:
                break
            if len(batch) >= args.batch_rows:
                flush()
                rate = stats["rows_read"] / max(time.time() - started, 0.001)
                log(f"{source}: {stats['rows_read']:,} rows ({rate:,.0f}/s)")
        flush()
    finally:
        wb.close()

    read = stats["rows_read"]
    skip_rate = stats["rows_skipped"] / read if read else 1.0
    status = "complete"
    if read == 0 or skip_rate > MAX_SKIP_RATE:
        status = "failed"
    if conn is not None:
        conn.execute(
            "UPDATE load_manifest SET status=?, finished_at=? WHERE source_file=?",
            ("complete" if status == "complete" else "in_progress", now(), source),
        )
        conn.commit()

    result = {
        "file": source, "fiscal_year": fy, "quarter": quarter, "status": status,
        **stats, "skip_reasons": reasons, "seconds": round(time.time() - started, 1),
    }
    if args.dry_run:
        result["status"] = "dry_run"
        result["mapped_fields"] = sorted(mapping)
    return result


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Load DOL LCA disclosure .xlsx files into SQLite.")
    p.add_argument("files", nargs="+", help="LCA_Disclosure_Data_FY*.xlsx files")
    p.add_argument("--db", default=os.environ.get("H1B_DB_PATH", DEFAULT_DB), help=f"SQLite path (default {DEFAULT_DB})")
    p.add_argument("--force", action="store_true", help="reload files already marked complete")
    p.add_argument("--dry-run", action="store_true", help="check columns and parse rows without writing")
    p.add_argument("--dry-run-rows", type=int, default=2000)
    p.add_argument("--batch-rows", type=int, default=20000, help="rows per commit/checkpoint")
    p.add_argument("--fiscal-year", type=int, help="override the fiscal year parsed from the file name (one file only)")
    args = p.parse_args(argv)

    if args.fiscal_year and len(args.files) > 1:
        p.error("--fiscal-year can only be used with one file")
    for f in args.files:
        if not os.path.isfile(f):
            p.error(f"not a file: {f}")

    conn = None if args.dry_run else open_db(args.db)
    results = []
    failed = False
    try:
        for f in args.files:
            r = load_file(conn, f, args)
            results.append(r)
            if r["status"] == "failed":
                failed = True
                log(f"FAIL {r['file']}: {r['rows_skipped']:,} of {r['rows_read']:,} rows skipped "
                    f"(limit {MAX_SKIP_RATE:.0%}); stopping")
                break
        if conn is not None and any(r["status"] == "complete" for r in results):
            log("rebuilding employer_stats and indexes")
            conn.executescript(REBUILD_EMPLOYER_STATS_SQL)
            conn.executescript(INDEX_SQL)
            conn.commit()
    finally:
        if conn is not None:
            conn.close()

    summary = {
        "db": None if args.dry_run else os.path.abspath(args.db),
        "files_attempted": len(results),
        "files_loaded": sum(r["status"] == "complete" for r in results),
        "files_skipped": sum(r["status"] == "skipped_already_loaded" for r in results),
        "files_failed": sum(r["status"] == "failed" for r in results),
        "files_not_attempted": len(args.files) - len(results),
        "results": results,
    }
    print(json.dumps(summary, indent=2))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
