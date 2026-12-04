/**
 * tools.ts — MCP tool definitions, one per /v1 endpoint in
 * the H1BVisaJobs public API (https://h1bvisajobs.com/api-docs). Kept 1:1 on purpose: this
 * server has no business logic of its own, only a typed, documented
 * surface for MCP clients.
 */

import * as z from "zod/v4";
import { callUpstream, callUpstreamPublic } from "./upstream.js";
import { formatJobList, toJobCard, plainText } from "./format.js";

function textResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

/** Per-request facts about the end user, read by index.ts off the inbound request. */
export interface ToolContext {
  clientIp?: string;
}

// Shared shape for the tool registration callback expected by
// McpServer#registerTool — kept local so index.ts just iterates this array.
export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, z.ZodType>;
  handler: (authHeader: string | undefined, args: Record<string, any>, ctx: ToolContext) => Promise<unknown>;
}

const ROLE_SLUGS = [
  "software-engineer", "data-scientist", "machine-learning-engineer", "product-manager",
  "devops-engineer", "cloud-architect", "financial-analyst", "registered-nurse",
  "pharmacist", "mechanical-engineer", "physician", "data-engineer",
  "cybersecurity-engineer", "business-analyst", "network-engineer",
] as const;

export const tools: ToolDef[] = [
  {
    name: "search_jobs",
    description:
      "Search live job listings from employers that sponsor H-1B visas (requires the caller's H1BVisaJobs " +
      "API key; use search_jobs_preview when there is none). Filter by keyword, location, job type, category, " +
      "remote, minimum salary, seniority, or company. Returns compact job cards; always show the person each " +
      "job's url, where they can read the full listing and apply.",
    inputSchema: {
      query: z.string().optional().describe("Free-text search across job title/description"),
      location: z.string().optional().describe("City, state, or region"),
      jobType: z.string().optional().describe("e.g. full-time, contract"),
      category: z.string().optional().describe("Job category, e.g. Engineering, Finance"),
      isRemote: z.boolean().optional().describe("Only remote jobs when true"),
      salaryMin: z.number().int().optional().describe("Minimum annual salary in USD"),
      seniorityLevel: z.string().optional().describe("e.g. Mid, Senior, Director+"),
      companySlug: z.string().optional().describe("Filter to one employer's slug"),
      source: z.string().optional(),
      page: z.number().int().min(1).max(10000).optional().default(1),
      limit: z.number().int().min(1).max(100).optional().default(20),
    },
    handler: async (auth, a) =>
      formatJobList(
        await callUpstream(auth, "/v1/jobs", {
          query: a.query, location: a.location, jobType: a.jobType, category: a.category,
          isRemote: a.isRemote === undefined ? undefined : String(a.isRemote),
          salaryMin: a.salaryMin, seniorityLevel: a.seniorityLevel, companySlug: a.companySlug,
          source: a.source, page: a.page, limit: a.limit,
        }),
        a
      ),
  },
  {
    name: "search_jobs_preview",
    description:
      "Find live job listings from employers that sponsor H-1B visas. Works with NO API key. " +
      "Use this for questions like 'find H-1B sponsoring data engineer jobs in Texas'. Returns up to 5 " +
      "compact job cards (title, company, location, salary, seniority, short summary, url) plus the " +
      "total number of matches and a see_all_on_site link listing every match. Always give the person " +
      "each job's url and the see_all_on_site link. If the caller has an H1BVisaJobs API key, " +
      "search_jobs returns more results per page.",
    inputSchema: {
      query: z.string().optional().describe("Free-text search across job title/description"),
      location: z.string().optional().describe("City, state, or region"),
      jobType: z.string().optional().describe("e.g. full-time, contract"),
      category: z.string().optional().describe("Job category, e.g. Engineering, Finance"),
      isRemote: z.boolean().optional().describe("Only remote jobs when true"),
      salaryMin: z.number().int().optional().describe("Minimum annual salary in USD"),
      seniorityLevel: z.string().optional().describe("e.g. Mid, Senior, Director+"),
      companySlug: z.string().optional().describe("Filter to one employer's slug"),
      source: z.string().optional(),
    },
    handler: async (_auth, a, ctx) =>
      formatJobList(
        await callUpstreamPublic(
          "/v1/public/jobs-preview",
          {
            query: a.query, location: a.location, jobType: a.jobType, category: a.category,
            isRemote: a.isRemote === undefined ? undefined : String(a.isRemote),
            salaryMin: a.salaryMin, seniorityLevel: a.seniorityLevel, companySlug: a.companySlug,
            source: a.source,
          },
          ctx.clientIp
        ),
        a
      ),
  },
  {
    name: "get_job",
    description:
      "Fetch one H-1B-sponsor job listing by numeric id or slug (requires an API key): the job card plus " +
      "the full description as plain text.",
    inputSchema: { id: z.string().describe("Numeric job id or slug") },
    handler: async (auth, a) => {
      const raw = (await callUpstream(auth, `/v1/jobs/${encodeURIComponent(a.id)}`)) as { data?: unknown };
      const job = raw?.data;
      if (!job || typeof job !== "object" || Array.isArray(job)) {
        throw new Error("Unexpected response from H1BVisaJobs API (no job object).");
      }
      const full = plainText((job as Record<string, any>).description);
      return {
        ...toJobCard(job as Record<string, any>),
        description: full.length > 6000 ? `${full.slice(0, 6000)}... (truncated, see url)` : full || "No description provided.",
      };
    },
  },
  {
    name: "search_employers",
    description: "Search employers listed on H1BVisaJobs by name.",
    inputSchema: {
      search: z.string().optional(),
      page: z.number().int().min(1).max(10000).optional().default(1),
      limit: z.number().int().min(1).max(100).optional().default(20),
    },
    handler: (auth, a) => callUpstream(auth, "/v1/employers", { search: a.search, page: a.page, limit: a.limit }),
  },
  {
    name: "get_employer",
    description: "Fetch one employer profile by numeric id or slug.",
    inputSchema: { slug: z.string().describe("Numeric employer id or slug") },
    handler: (auth, a) => callUpstream(auth, `/v1/employers/${encodeURIComponent(a.slug)}`),
  },
  {
    name: "search_sponsors",
    description:
      "Search the 100K+ record DOL LCA H1B sponsor dataset by employer name and/or state. Returns " +
      "filing counts, approval rate, wage range, job titles, and H1B-dependent/willful-violator flags.",
    inputSchema: {
      q: z.string().optional().describe("Employer name search"),
      state: z.string().length(2).optional().describe("2-letter US state code"),
      page: z.number().int().min(1).max(10000).optional().default(1),
      limit: z.number().int().min(1).max(100).optional().default(20),
    },
    handler: (auth, a) => callUpstream(auth, "/v1/sponsors", { q: a.q, state: a.state, page: a.page, limit: a.limit }),
  },
  {
    name: "get_sponsor",
    description: "Fetch full LCA sponsor detail by its DOL-assigned sponsor_id.",
    inputSchema: { id: z.string().describe("sponsor_id") },
    handler: (auth, a) => callUpstream(auth, `/v1/sponsors/${encodeURIComponent(a.id)}`),
  },
  {
    name: "get_sponsor_cases",
    description: "List recent individual LCA case filings for one sponsor (by sponsor_id).",
    inputSchema: {
      id: z.string().describe("sponsor_id"),
      page: z.number().int().min(1).max(1000).optional().default(1),
      limit: z.number().int().min(1).max(100).optional().default(20),
    },
    handler: (auth, a) =>
      callUpstream(auth, `/v1/sponsors/${encodeURIComponent(a.id)}/cases`, { page: a.page, limit: a.limit }),
  },
  {
    name: "get_role_wage_stats",
    description:
      "Aggregate LCA wage statistics for a known job role: average/median/p25/p75 wage, prevailing-wage-level " +
      `breakdown, top-paying states, top employers, and yearly trend. Supported role slugs: ${ROLE_SLUGS.join(", ")}.`,
    inputSchema: { slug: z.enum(ROLE_SLUGS) },
    handler: (auth, a) => callUpstream(auth, `/v1/lca/roles/${encodeURIComponent(a.slug)}`),
  },
  {
    name: "get_api_usage",
    description: "Check the caller's own H1BVisaJobs API key: plan, monthly limit, requests used, and reset date.",
    inputSchema: {},
    handler: (auth) => callUpstream(auth, "/v1/usage"),
  },
];

export { textResult };
