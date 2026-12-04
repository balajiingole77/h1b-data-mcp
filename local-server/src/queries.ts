/**
 * queries.ts: read-only questions over the SQLite database built by
 * loader/load_lca.py (schema in schema/lca.sql). Pure functions of a
 * DatabaseSync handle so they can be tested against a temporary database.
 *
 * Every answer carries `source` and `caveats` so an AI assistant repeats
 * what the numbers are (and are not) instead of overstating them.
 */

import type { DatabaseSync, SQLInputValue } from "node:sqlite";

export const SOURCE =
  "U.S. Department of Labor, Office of Foreign Labor Certification (OFLC), LCA disclosure data " +
  "(https://www.dol.gov/agencies/eta/foreign-labor/performance), loaded locally.";

export const CAVEATS = [
  "An LCA (Labor Condition Application) is filed before an H-1B petition. 'Certified' means DOL certified the LCA, not that USCIS approved a visa, and one LCA can cover several workers or none.",
  "Wages are the employer's stated offered wage (the low end when a range is given), converted to a yearly figure. Rows with implausible yearly values (under $15,000 or over $2,000,000, usually an hourly rate labelled as yearly) are left out of wage statistics.",
  "Only the primary worksite of each filing is included.",
];

const SMALL_SAMPLE = 30;

// Keep in step with employer_key() in loader/load_lca.py.
const NAME_SUFFIXES = new Set([
  "INC", "INCORPORATED", "LLC", "CORP", "CORPORATION", "CO", "COMPANY", "LTD",
  "LIMITED", "LP", "LLP", "PC", "PLLC", "PA",
]);

export function employerKey(name: string): string {
  let parts = name.toUpperCase().replace(/&/g, " AND ").replace(/\./g, "").replace(/[^A-Z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  if (parts[0] === "THE") parts = parts.slice(1);
  while (parts.length && NAME_SUFFIXES.has(parts[parts.length - 1])) parts.pop();
  return parts.join(" ");
}

function like(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** Linear-interpolated quantile of an ascending array. */
export function quantile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

export function usd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "not reported";
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

function text(v: unknown, fallback = "not reported"): string {
  return typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : fallback;
}

function pct(part: number, whole: number): string {
  return whole ? `${((100 * part) / whole).toFixed(1)}%` : "n/a";
}

function hasData(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT EXISTS (SELECT 1 FROM lca_cases) AS ok").get() as { ok: number };
  return row.ok === 1;
}

const EMPTY_DB_MESSAGE =
  "The database has no LCA rows yet. Download a DOL LCA disclosure file and run loader/load_lca.py (see README).";

// ---------------------------------------------------------------- filters

export interface SliceFilters {
  jobTitle?: string;
  socCode?: string;
  employer?: string;
  state?: string;
  city?: string;
  fiscalYearFrom?: number;
  fiscalYearTo?: number;
}

function sliceWhere(f: SliceFilters): { sql: string; params: SQLInputValue[]; described: Record<string, string> } {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  const described: Record<string, string> = {};
  if (f.jobTitle?.trim()) {
    clauses.push("job_title LIKE ? ESCAPE '\\'");
    params.push(like(f.jobTitle.trim()));
    described.job_title_contains = f.jobTitle.trim();
  }
  if (f.socCode?.trim()) {
    clauses.push("soc_code LIKE ? ESCAPE '\\'");
    params.push(`${f.socCode.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    described.soc_code = f.socCode.trim();
  }
  if (f.employer?.trim()) {
    clauses.push("employer_key LIKE ? ESCAPE '\\'");
    params.push(like(employerKey(f.employer)));
    described.employer_contains = f.employer.trim();
  }
  if (f.state?.trim()) {
    clauses.push("worksite_state = ?");
    params.push(f.state.trim().toUpperCase());
    described.worksite_state = f.state.trim().toUpperCase();
  }
  if (f.city?.trim()) {
    clauses.push("worksite_city = ? COLLATE NOCASE");
    params.push(f.city.trim());
    described.worksite_city = f.city.trim();
  }
  if (f.fiscalYearFrom) {
    clauses.push("fiscal_year >= ?");
    params.push(f.fiscalYearFrom);
    described.fiscal_year_from = String(f.fiscalYearFrom);
  }
  if (f.fiscalYearTo) {
    clauses.push("fiscal_year <= ?");
    params.push(f.fiscalYearTo);
    described.fiscal_year_to = String(f.fiscalYearTo);
  }
  return { sql: clauses.length ? clauses.join(" AND ") : "1=1", params, described };
}

// ---------------------------------------------------------------- tools

export function datasetInfo(db: DatabaseSync) {
  const files = db
    .prepare(
      "SELECT source_file, fiscal_year, status, rows_read, rows_upserted, rows_skipped, wage_nulled, finished_at " +
        "FROM load_manifest ORDER BY source_rank"
    )
    .all();
  const totals = db
    .prepare("SELECT COUNT(*) AS cases, MIN(fiscal_year) AS first_fy, MAX(fiscal_year) AS last_fy, MAX(decision_date) AS latest_decision FROM lca_cases")
    .get() as { cases: number; first_fy: number | null; last_fy: number | null; latest_decision: string | null };
  const employers = (db.prepare("SELECT COUNT(*) AS n FROM employer_stats").get() as { n: number }).n;
  return {
    cases: totals.cases,
    employers,
    fiscal_years: totals.first_fy ? `FY${totals.first_fy} to FY${totals.last_fy}` : "none loaded",
    latest_decision_date: text(totals.latest_decision),
    files,
    ...(totals.cases ? {} : { message: EMPTY_DB_MESSAGE }),
    source: SOURCE,
    caveats: CAVEATS,
  };
}

export function searchSponsors(db: DatabaseSync, a: { name?: string; state?: string; minFilings?: number; limit?: number }) {
  if (!hasData(db)) return { message: EMPTY_DB_MESSAGE };
  const clauses: string[] = ["filings >= ?"];
  const params: SQLInputValue[] = [a.minFilings ?? 1];
  if (a.name?.trim()) {
    clauses.push("employer_key LIKE ? ESCAPE '\\'");
    params.push(like(employerKey(a.name)));
  }
  if (a.state?.trim()) {
    clauses.push("hq_state = ?");
    params.push(a.state.trim().toUpperCase());
  }
  const limit = Math.min(Math.max(a.limit ?? 20, 1), 100);
  const rows = db
    .prepare(`SELECT * FROM employer_stats WHERE ${clauses.join(" AND ")} ORDER BY filings DESC LIMIT ?`)
    .all(...params, limit) as Record<string, any>[];
  return {
    showing: rows.length,
    sponsors: rows.map((r) => ({
      employer: r.employer_name,
      hq_state: text(r.hq_state),
      lca_filings: r.filings,
      certified: r.certified,
      denied: r.denied,
      withdrawn: r.withdrawn,
      certified_share: pct(r.certified, r.filings),
      fiscal_years: r.first_fy === r.last_fy ? `FY${r.first_fy}` : `FY${r.first_fy} to FY${r.last_fy}`,
      h1b_dependent: r.h1b_dependent ? "Yes, on at least one filing" : "No",
      willful_violator: r.willful_violator ? "Yes, on at least one filing" : "No",
    })),
    source: SOURCE,
    caveats: CAVEATS,
  };
}

export function getSponsor(db: DatabaseSync, a: { name: string; fiscalYearFrom?: number }) {
  if (!hasData(db)) return { message: EMPTY_DB_MESSAGE };
  const key = employerKey(a.name);
  if (!key) throw new Error("Give an employer name.");
  let match = db.prepare("SELECT * FROM employer_stats WHERE employer_key = ?").get(key) as Record<string, any> | undefined;
  if (!match) {
    const candidates = db
      .prepare("SELECT employer_key, employer_name, hq_state, filings FROM employer_stats WHERE employer_key LIKE ? ESCAPE '\\' ORDER BY filings DESC LIMIT 10")
      .all(like(key)) as Record<string, any>[];
    if (candidates.length === 0) return { message: `No employer matching "${a.name}" in the loaded data.` };
    if (candidates.length > 1) {
      return {
        message: `Several employers match "${a.name}". Call get_sponsor again with the exact name of one of these.`,
        candidates: candidates.map((c) => ({ employer: c.employer_name, hq_state: text(c.hq_state), lca_filings: c.filings })),
      };
    }
    match = db.prepare("SELECT * FROM employer_stats WHERE employer_key = ?").get(candidates[0].employer_key) as Record<string, any>;
  }

  const fy = a.fiscalYearFrom ?? 0;
  const byYear = db
    .prepare(
      "SELECT fiscal_year, COUNT(*) AS filings, SUM(case_status = 'Certified') AS certified, SUM(COALESCE(total_workers, 0)) AS workers " +
        "FROM lca_cases WHERE employer_key = ? AND fiscal_year >= ? GROUP BY fiscal_year ORDER BY fiscal_year"
    )
    .all(match.employer_key, fy);

  const wageRows = db
    .prepare(
      "SELECT job_title, wage_annual FROM lca_cases WHERE employer_key = ? AND fiscal_year >= ? " +
        "AND case_status = 'Certified' AND wage_annual IS NOT NULL ORDER BY wage_annual"
    )
    .all(match.employer_key, fy) as { job_title: string | null; wage_annual: number }[];
  const byTitle = new Map<string, number[]>();
  for (const r of wageRows) {
    const t = (r.job_title ?? "Untitled").toUpperCase();
    (byTitle.get(t) ?? byTitle.set(t, []).get(t)!).push(r.wage_annual);
  }
  const topTitles = [...byTitle.entries()]
    .sort((x, y) => y[1].length - x[1].length)
    .slice(0, 15)
    .map(([title, wages]) => ({ job_title: title, certified_filings: wages.length, median_wage: usd(quantile(wages, 0.5)) }));

  const worksites = db
    .prepare(
      "SELECT worksite_city AS city, worksite_state AS state, COUNT(*) AS filings FROM lca_cases " +
        "WHERE employer_key = ? AND fiscal_year >= ? GROUP BY worksite_city, worksite_state ORDER BY filings DESC LIMIT 10"
    )
    .all(match.employer_key, fy) as Record<string, any>[];
  const levels = db
    .prepare(
      "SELECT COALESCE(pw_wage_level, 'not reported') AS level, COUNT(*) AS filings FROM lca_cases " +
        "WHERE employer_key = ? AND fiscal_year >= ? GROUP BY level ORDER BY level"
    )
    .all(match.employer_key, fy);

  return {
    employer: match.employer_name,
    hq_state: text(match.hq_state),
    lca_filings: match.filings,
    certified_share: pct(match.certified, match.filings),
    h1b_dependent: match.h1b_dependent ? "Yes, on at least one filing" : "No",
    willful_violator: match.willful_violator ? "Yes, on at least one filing" : "No",
    by_fiscal_year: byYear,
    median_offered_wage_all_certified: usd(quantile(wageRows.map((r) => r.wage_annual), 0.5)),
    top_job_titles: topTitles,
    top_worksites: worksites.map((w) => ({ worksite: `${text(w.city)}, ${text(w.state)}`, filings: w.filings })),
    prevailing_wage_levels: levels,
    source: SOURCE,
    caveats: CAVEATS,
  };
}

function wageSlice(db: DatabaseSync, f: SliceFilters & { fullTimeOnly?: boolean }) {
  if (!f.jobTitle?.trim() && !f.socCode?.trim() && !f.employer?.trim()) {
    throw new Error("Give at least one of job_title, soc_code or employer.");
  }
  const w = sliceWhere(f);
  const fullTime = f.fullTimeOnly === false ? "" : " AND full_time = 1";
  const rows = db
    .prepare(
      `SELECT wage_annual, pw_annual, pw_wage_level FROM lca_cases WHERE ${w.sql} ` +
        `AND case_status = 'Certified' AND wage_annual IS NOT NULL${fullTime} ORDER BY wage_annual`
    )
    .all(...w.params) as { wage_annual: number; pw_annual: number | null; pw_wage_level: string | null }[];
  const wages = rows.map((r) => r.wage_annual);

  const pwByLevel = new Map<string, number[]>();
  for (const r of rows) {
    if (r.pw_annual === null || !r.pw_wage_level) continue;
    (pwByLevel.get(r.pw_wage_level) ?? pwByLevel.set(r.pw_wage_level, []).get(r.pw_wage_level)!).push(r.pw_annual);
  }
  const prevailingByLevel = [...pwByLevel.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([level, v]) => {
      v.sort((x, y) => x - y);
      return { level, filings: v.length, median_prevailing_wage: usd(quantile(v, 0.5)) };
    });

  const topEmployers = db
    .prepare(
      `SELECT employer_name, COUNT(*) AS filings FROM lca_cases WHERE ${w.sql} AND case_status = 'Certified' ` +
        "GROUP BY employer_key ORDER BY filings DESC LIMIT 10"
    )
    .all(...w.params) as { employer_name: string; filings: number }[];

  return { w, wages, prevailingByLevel, topEmployers, fullTimeOnly: f.fullTimeOnly !== false };
}

export function wageStats(db: DatabaseSync, f: SliceFilters & { fullTimeOnly?: boolean }) {
  if (!hasData(db)) return { message: EMPTY_DB_MESSAGE };
  const s = wageSlice(db, f);
  const n = s.wages.length;
  return {
    filters: { ...s.w.described, full_time_only: String(s.fullTimeOnly), status: "Certified" },
    certified_filings_with_wage: n,
    ...(n === 0
      ? { message: "No certified filings with a usable wage match these filters. Try a broader job title or drop the city." }
      : {
          offered_wage: {
            p10: usd(quantile(s.wages, 0.1)),
            p25: usd(quantile(s.wages, 0.25)),
            median: usd(quantile(s.wages, 0.5)),
            p75: usd(quantile(s.wages, 0.75)),
            p90: usd(quantile(s.wages, 0.9)),
          },
        }),
    ...(n > 0 && n < SMALL_SAMPLE ? { warning: `Small sample (${n} filings): treat these figures as rough.` } : {}),
    prevailing_wage_by_level: s.prevailingByLevel,
    top_employers: s.topEmployers.map((e) => ({ employer: e.employer_name, certified_filings: e.filings })),
    source: SOURCE,
    caveats: CAVEATS,
  };
}

export function compareSalary(db: DatabaseSync, a: SliceFilters & { salary: number; fullTimeOnly?: boolean }) {
  if (!hasData(db)) return { message: EMPTY_DB_MESSAGE };
  if (!(a.salary > 0)) throw new Error("salary must be a positive yearly amount in USD.");
  const s = wageSlice(db, a);
  const n = s.wages.length;
  if (n === 0) {
    return { message: "No certified filings with a usable wage match these filters, so there is nothing to compare against. Broaden the job title or location." };
  }
  let below = 0;
  for (const w of s.wages) if (w < a.salary) below++;
  const percentile = Math.round((100 * below) / n);
  return {
    filters: { ...s.w.described, full_time_only: String(s.fullTimeOnly), status: "Certified" },
    your_salary: usd(a.salary),
    percentile,
    summary: `${usd(a.salary)} is higher than ${percentile}% of ${n.toLocaleString("en-US")} comparable certified LCA filings.`,
    offered_wage: {
      p25: usd(quantile(s.wages, 0.25)),
      median: usd(quantile(s.wages, 0.5)),
      p75: usd(quantile(s.wages, 0.75)),
    },
    ...(n < SMALL_SAMPLE ? { warning: `Small sample (${n} filings): treat this comparison as rough.` } : {}),
    prevailing_wage_by_level: s.prevailingByLevel,
    source: SOURCE,
    caveats: [
      ...CAVEATS,
      "This compares a salary with what employers wrote on LCAs. It is not legal advice and says nothing about whether a specific petition will be approved.",
    ],
  };
}

export function searchCases(db: DatabaseSync, f: SliceFilters & { status?: string; minWage?: number; limit?: number }) {
  if (!hasData(db)) return { message: EMPTY_DB_MESSAGE };
  const w = sliceWhere(f);
  let sql = w.sql;
  const params = [...w.params];
  if (f.status?.trim()) {
    sql += " AND case_status = ?";
    params.push(f.status.trim());
  }
  if (f.minWage) {
    sql += " AND wage_annual >= ?";
    params.push(f.minWage);
  }
  if (sql === "1=1") throw new Error("Give at least one filter (employer, job_title, soc_code, state or city).");
  const limit = Math.min(Math.max(f.limit ?? 20, 1), 50);
  const rows = db
    .prepare(`SELECT * FROM lca_cases WHERE ${sql} ORDER BY decision_date DESC LIMIT ?`)
    .all(...params, limit) as Record<string, any>[];
  return {
    showing: rows.length,
    cases: rows.map((r) => ({
      case_number: r.case_number,
      status: text(r.case_status),
      decision_date: text(r.decision_date),
      fiscal_year: r.fiscal_year,
      visa_class: text(r.visa_class),
      employer: text(r.employer_name),
      job_title: text(r.job_title),
      soc: r.soc_code ? `${r.soc_code} ${text(r.soc_title, "")}`.trim() : "not reported",
      worksite: `${text(r.worksite_city)}, ${text(r.worksite_state)}`,
      offered_wage: r.wage_from === null ? "not reported" : `${usd(r.wage_from)}${r.wage_to ? ` to ${usd(r.wage_to)}` : ""} per ${text(r.wage_unit, "unit not reported").toLowerCase()}`,
      offered_wage_yearly: usd(r.wage_annual),
      prevailing_wage_level: text(r.pw_wage_level),
      full_time: r.full_time === 1 ? "Yes" : r.full_time === 0 ? "No" : "not reported",
      workers: r.total_workers ?? "not reported",
    })),
    source: SOURCE,
    caveats: CAVEATS,
  };
}
