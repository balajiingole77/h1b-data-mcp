#!/usr/bin/env node
/**
 * index.ts: local stdio MCP server over the LCA SQLite database.
 *
 * Runs on your machine, opens the database read-only, and makes no network
 * calls. stdout carries the MCP protocol, so every log line goes to stderr.
 *
 * Database path: H1B_DB_PATH, else the first CLI argument, else
 * <repo>/data/h1b.sqlite.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { compareSalary, datasetInfo, getSponsor, searchCases, searchSponsors, wageStats } from "./queries.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const dbPath = path.resolve(process.env.H1B_DB_PATH ?? process.argv[2] ?? path.join(here, "..", "..", "data", "h1b.sqlite"));

if (!existsSync(dbPath)) {
  console.error(
    `[h1b-lca-mcp] database not found: ${dbPath}\n` +
      "Build it first: download a DOL LCA disclosure file and run\n" +
      "  python loader/load_lca.py data/raw/LCA_Disclosure_Data_FY2026_Q4.xlsx\n" +
      "or point H1B_DB_PATH at an existing database. See README.md."
  );
  process.exit(1);
}

const db = new DatabaseSync(dbPath, { readOnly: true });

const slice = {
  job_title: z.string().optional().describe("Words in the job title as filed, e.g. 'data engineer'. Matched as a substring, case-insensitive."),
  soc_code: z.string().optional().describe("SOC occupation code or prefix, e.g. '15-1252' (Software Developers)"),
  employer: z.string().optional().describe("Employer name or part of it"),
  state: z.string().length(2).optional().describe("2-letter worksite state, e.g. 'TX'"),
  city: z.string().optional().describe("Worksite city, exact name, e.g. 'Austin'"),
  fiscal_year_from: z.number().int().optional().describe("First federal fiscal year to include (FY runs Oct 1 to Sep 30)"),
  fiscal_year_to: z.number().int().optional().describe("Last fiscal year to include"),
};

type Args = Record<string, any>;
const sliceArgs = (a: Args) => ({
  jobTitle: a.job_title, socCode: a.soc_code, employer: a.employer, state: a.state, city: a.city,
  fiscalYearFrom: a.fiscal_year_from, fiscalYearTo: a.fiscal_year_to,
});

const tools: { name: string; description: string; input: Record<string, z.ZodType>; run: (a: Args) => unknown }[] = [
  {
    name: "dataset_info",
    description: "What data is loaded: fiscal years, number of LCA filings and employers, source files and when they were loaded. Call this first when unsure how fresh the data is.",
    input: {},
    run: () => datasetInfo(db),
  },
  {
    name: "search_sponsors",
    description: "Find employers that filed H-1B/H-1B1/E-3 Labor Condition Applications, by name and/or headquarters state, ranked by number of filings. Use to answer 'does X sponsor H-1B?' or 'top sponsors in Texas'.",
    input: {
      name: z.string().optional().describe("Employer name or part of it"),
      state: z.string().length(2).optional().describe("2-letter headquarters state"),
      min_filings: z.number().int().min(1).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    run: (a) => searchSponsors(db, { name: a.name, state: a.state, minFilings: a.min_filings, limit: a.limit }),
  },
  {
    name: "get_sponsor",
    description: "One employer's LCA history: filings and certified share by fiscal year, top job titles with median offered wage, top worksites, prevailing-wage levels, H-1B-dependent and willful-violator flags.",
    input: {
      name: z.string().describe("Employer name; if several match, the tool returns candidates to choose from"),
      fiscal_year_from: z.number().int().optional(),
    },
    run: (a) => getSponsor(db, { name: a.name, fiscalYearFrom: a.fiscal_year_from }),
  },
  {
    name: "wage_stats",
    description: "Offered-wage percentiles (p10 to p90) from certified LCAs for a job title, SOC code and/or employer, optionally by worksite state, city and fiscal year, plus the median prevailing wage at each DOL wage level and the top employers in that slice.",
    input: { ...slice, full_time_only: z.boolean().optional().describe("Default true") },
    run: (a) => wageStats(db, { ...sliceArgs(a), fullTimeOnly: a.full_time_only }),
  },
  {
    name: "compare_salary",
    description: "Where a yearly salary falls among certified LCA offered wages for the same job title/SOC code and location. Use for 'is a $140k offer for a data engineer in Austin low?'.",
    input: { salary: z.number().positive().describe("Yearly salary in USD"), ...slice, full_time_only: z.boolean().optional() },
    run: (a) => compareSalary(db, { ...sliceArgs(a), salary: a.salary, fullTimeOnly: a.full_time_only }),
  },
  {
    name: "search_cases",
    description: "Individual LCA filings (newest first) matching employer, job title, SOC code, worksite state/city, fiscal year, status or minimum yearly wage. Contains no personal contact data.",
    input: {
      ...slice,
      status: z.enum(["Certified", "Certified - Withdrawn", "Withdrawn", "Denied"]).optional(),
      min_wage: z.number().positive().optional().describe("Minimum yearly offered wage in USD"),
      limit: z.number().int().min(1).max(50).optional(),
    },
    run: (a) => searchCases(db, { ...sliceArgs(a), status: a.status, minWage: a.min_wage, limit: a.limit }),
  },
];

const server = new McpServer({ name: "h1b-lca", version: "0.1.0" });
for (const tool of tools) {
  server.registerTool(tool.name, { description: tool.description, inputSchema: z.object(tool.input) }, async (args: Args) => {
    const started = Date.now();
    try {
      const result = tool.run(args ?? {});
      console.error(`[h1b-lca-mcp] ${tool.name} ok in ${Date.now() - started} ms`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    } catch (err: any) {
      console.error(`[h1b-lca-mcp] ${tool.name} failed: ${err?.message ?? err}`);
      return { content: [{ type: "text" as const, text: `Error: ${err?.message ?? String(err)}` }], isError: true };
    }
  });
}

await server.connect(new StdioServerTransport());
console.error(`[h1b-lca-mcp] ready, database ${dbPath}`);
