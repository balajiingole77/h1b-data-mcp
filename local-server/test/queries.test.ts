import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { compareSalary, datasetInfo, employerKey, getSponsor, quantile, searchCases, searchSponsors, usd, wageStats } from "../src/queries.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = readFileSync(path.join(here, "..", "..", "schema", "lca.sql"), "utf8");

function makeDb(withRows = true) {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  if (!withRows) return db;
  const ins = db.prepare(
    "INSERT INTO lca_cases (case_number, fiscal_year, source_rank, case_status, decision_date, job_title, soc_code, soc_title, " +
      "full_time, total_workers, employer_name, employer_key, employer_state, worksite_city, worksite_state, wage_from, wage_unit, " +
      "wage_annual, pw_annual, pw_wage_level, source_file) VALUES (?, ?, ?, ?, ?, ?, '15-1252.00', 'Software Developers', 1, 1, ?, ?, 'WA', ?, ?, ?, 'Year', ?, ?, ?, 'f.xlsx')"
  );
  const rows: [string, number, string, string, string, string, string, number, string][] = [
    ["A1", 2025, "Certified", "Data Engineer", "Acme Widgets, Inc.", "Austin", "TX", 100000, "II"],
    ["A2", 2026, "Certified", "Senior Data Engineer", "Acme Widgets, Inc.", "Austin", "TX", 140000, "III"],
    ["A3", 2026, "Denied", "Data Engineer", "Acme Widgets, Inc.", "Austin", "TX", 90000, "I"],
    ["B1", 2026, "Certified", "Data Engineer", "Beta 100% Labs LLC", "Seattle", "WA", 160000, "II"],
    ["B2", 2026, "Certified", "Software Engineer", "Beta 100% Labs LLC", "Seattle", "WA", 180000, "II"],
  ];
  for (const [id, fy, status, title, name, city, state, wage, level] of rows) {
    ins.run(id, fy, fy * 10 + 4, status, `${fy}-01-01`, title, name, employerKey(name), city, state, wage, wage, wage * 0.9, level);
  }
  db.exec(`INSERT INTO employer_stats VALUES
    ('ACME WIDGETS', 'Acme Widgets, Inc.', 'TX', 3, 2, 1, 0, 2025, 2026, 0, 0),
    ('BETA 100 LABS', 'Beta 100% Labs LLC', 'WA', 2, 2, 0, 0, 2026, 2026, 1, 0)`);
  db.exec("INSERT INTO load_manifest (source_file, fiscal_year, source_rank, file_size, status, rows_read, started_at) VALUES ('f.xlsx', 2026, 20264, 1, 'complete', 5, '2026-12-01')");
  return db;
}

function noNulls(value: unknown, where = "result") {
  if (value === null || value === undefined) assert.fail(`null/undefined at ${where}`);
  if (typeof value === "object") for (const [k, v] of Object.entries(value as object)) noNulls(v, `${where}.${k}`);
}

test("employerKey matches the Python loader's normalization", () => {
  assert.equal(employerKey("Acme Widgets, Inc."), "ACME WIDGETS");
  assert.equal(employerKey("The A & B Co. L.L.C."), "A AND B");
});

test("quantile interpolates and usd never prints null", () => {
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(quantile([10], 0.9), 10);
  assert.equal(usd(null), "not reported");
  assert.equal(usd(123456.7), "$123,457");
});

test("empty database explains how to load data", () => {
  const db = makeDb(false);
  assert.match(String(datasetInfo(db).message), /load_lca\.py/);
  assert.match(String((searchSponsors(db, { name: "x" }) as any).message), /load_lca\.py/);
});

test("dataset_info reports what is loaded", () => {
  const info = datasetInfo(makeDb());
  assert.equal(info.cases, 5);
  assert.equal(info.fiscal_years, "FY2025 to FY2026");
  assert.equal(info.employers, 2);
});

test("search_sponsors matches names with special characters and ranks by filings", () => {
  const db = makeDb();
  const all = searchSponsors(db, {}) as any;
  assert.deepEqual(all.sponsors.map((s: any) => s.employer), ["Acme Widgets, Inc.", "Beta 100% Labs LLC"]);
  const beta = searchSponsors(db, { name: "beta 100%" }) as any;
  assert.equal(beta.sponsors.length, 1);
  assert.equal(beta.sponsors[0].h1b_dependent, "Yes, on at least one filing");
  noNulls(all);
});

test("get_sponsor returns history and candidates when ambiguous", () => {
  const db = makeDb();
  const acme = getSponsor(db, { name: "acme widgets inc" }) as any;
  assert.equal(acme.employer, "Acme Widgets, Inc.");
  assert.equal(acme.by_fiscal_year.length, 2);
  assert.equal(acme.median_offered_wage_all_certified, "$120,000");
  noNulls(acme);
  db.exec("INSERT INTO employer_stats VALUES ('ACME WIDGETS EAST', 'Acme Widgets East', 'NY', 1, 1, 0, 0, 2026, 2026, 0, 0)");
  const ambiguous = getSponsor(db, { name: "acme widg" }) as any;
  assert.equal(ambiguous.candidates.length, 2);
  assert.match(String((getSponsor(db, { name: "nobody" }) as any).message), /No employer/);
});

test("wage_stats uses only certified full-time filings with a wage", () => {
  const db = makeDb();
  const r = wageStats(db, { jobTitle: "data engineer" }) as any;
  assert.equal(r.certified_filings_with_wage, 3, "denied filing excluded");
  assert.equal(r.offered_wage.median, "$140,000");
  assert.match(r.warning, /Small sample/);
  noNulls(r);
  const tx = wageStats(db, { jobTitle: "data engineer", state: "tx" }) as any;
  assert.equal(tx.certified_filings_with_wage, 2);
  assert.throws(() => wageStats(db, { state: "TX" }), /at least one/);
  assert.equal((wageStats(db, { jobTitle: "%" }) as any).certified_filings_with_wage, 0, "LIKE wildcards are escaped");
  assert.equal((wageStats(db, { jobTitle: "data_engineer" }) as any).certified_filings_with_wage, 0, "underscore is literal");
  const none = wageStats(db, { jobTitle: "astronaut" }) as any;
  assert.equal(none.certified_filings_with_wage, 0);
  assert.ok(none.message);
});

test("compare_salary gives a percentile", () => {
  const db = makeDb();
  const r = compareSalary(db, { salary: 150000, jobTitle: "data engineer" }) as any;
  assert.equal(r.percentile, 67);
  assert.match(r.summary, /higher than 67% of 3/);
  assert.throws(() => compareSalary(db, { salary: 0, jobTitle: "x" }));
});

test("search_cases filters and needs at least one filter", () => {
  const db = makeDb();
  const r = searchCases(db, { employer: "acme", status: "Denied" }) as any;
  assert.equal(r.showing, 1);
  assert.equal(r.cases[0].case_number, "A3");
  assert.equal(r.cases[0].offered_wage, "$90,000 per year");
  noNulls(r);
  assert.throws(() => searchCases(db, {}), /at least one filter/);
});
