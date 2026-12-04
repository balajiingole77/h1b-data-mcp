/**
 * format.ts — turns raw /v1 job rows into compact "job cards" for an AI model.
 *
 * Why: /v1/jobs returns every column, including the full job description as
 * HTML-escaped HTML (about 10 KB per job) and internal fields like
 * indexingSubmitted. Five jobs came to ~55 KB, which floods the model's
 * context and buries the facts a job seeker needs. A card keeps only those
 * facts, a short plain-text summary, and the h1bvisajobs.com link where the
 * person can read the full listing and apply.
 *
 * No posted date: jobs.posted_at is the sync time for Workday rows, not the
 * real posting date, so it would mislead.
 *
 * Pure functions, no I/O, so they are unit-tested in format.test.ts.
 */

export const SITE = "https://h1bvisajobs.com";

export interface JobCard {
  id: number;
  title: string;
  company: string;
  location: string;
  remote: boolean;
  salary: string;
  seniority: string;
  jobType: string;
  sponsorship: string;
  url: string;
  summary: string;
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", rsquo: "'", lsquo: "'",
  rdquo: '"', ldquo: '"', ndash: "-", mdash: "-", hellip: "...", bull: "-",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, code: string) => {
    const lower = code.toLowerCase();
    if (lower in ENTITIES) return ENTITIES[lower];
    if (lower.startsWith("#x")) return String.fromCodePoint(parseInt(lower.slice(2), 16) || 32);
    if (lower.startsWith("#")) return String.fromCodePoint(parseInt(lower.slice(1), 10) || 32);
    return m;
  });
}

/** HTML (possibly entity-escaped once or twice) to one line of plain text. */
export function plainText(html: unknown): string {
  if (typeof html !== "string" || !html) return "";
  // Descriptions arrive escaped ("&lt;p&gt;"), so decode first, then strip
  // tags, then decode again for entities that were inside the markup.
  let s = decodeEntities(html);
  s = s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ");
  s = decodeEntities(s);
  return s.replace(/\s+/g, " ").trim();
}

/** First ~maxLen chars of text, cut at a word boundary. */
export function summarize(text: string, maxLen = 280): string {
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > maxLen * 0.6 ? cut.slice(0, lastSpace) : cut).trim()}...`;
}

function money(n: unknown): string | null {
  const v = typeof n === "number" ? n : typeof n === "string" ? Number(n) : NaN;
  if (!Number.isFinite(v) || v <= 0) return null;
  return `$${Math.round(v).toLocaleString("en-US")}`;
}

export function salaryText(min: unknown, max: unknown): string {
  const lo = money(min);
  const hi = money(max);
  if (lo && hi) return lo === hi ? lo : `${lo} - ${hi}`;
  if (lo) return `from ${lo}`;
  if (hi) return `up to ${hi}`;
  return "Not listed by employer";
}

function str(v: unknown, fallback: string): string {
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

export function toJobCard(job: Record<string, any>): JobCard {
  const slug = str(job.slug, String(job.id ?? ""));
  return {
    id: Number(job.id),
    title: str(job.title, "Untitled role"),
    company: str(job.company, "Company not listed"),
    location: str(job.location, job.isRemote ? "Remote" : "Location not listed"),
    remote: job.isRemote === true,
    salary: salaryText(job.salaryMin, job.salaryMax),
    seniority: str(job.seniorityLevel, str(job.experienceLevel, "Not specified")),
    jobType: str(job.jobType, "Not specified"),
    sponsorship: str(job.visaSponsorship, "H1B Sponsor"),
    url: `${SITE}/jobs/${encodeURIComponent(slug)}`,
    summary: summarize(plainText(job.description)) || "No description provided.",
  };
}

/** Site search URL so the person can see every match, not just this page. */
export function siteSearchUrl(filters: Record<string, unknown>): string {
  const url = new URL(`${SITE}/jobs`);
  for (const key of ["query", "location", "jobType", "category"]) {
    const v = filters[key];
    if (typeof v === "string" && v.trim()) url.searchParams.set(key, v.trim());
  }
  return url.toString();
}

/**
 * Shapes a /v1 job-list response ({ data: Job[], meta }) for the model.
 * Rejects anything that is not that shape: an unexpected upstream response is
 * never passed on to the model.
 */
export function formatJobList(raw: unknown, filters: Record<string, unknown>) {
  const body = raw as { data?: unknown; meta?: Record<string, any> | null };
  if (!body || !Array.isArray(body.data)) {
    throw new Error("Unexpected response from H1BVisaJobs API (no data array).");
  }
  const jobs = body.data.map((j) => toJobCard(j as Record<string, any>));
  const meta = body.meta ?? {};
  const total = typeof meta.total === "number" ? meta.total : jobs.length;
  return {
    total_matches: total,
    showing: jobs.length,
    page: typeof meta.page === "number" ? meta.page : 1,
    has_more: meta.has_more === true || total > jobs.length,
    see_all_on_site: siteSearchUrl(filters),
    ...(meta.preview ? { note: "Keyless preview: at most 5 jobs per search. Open see_all_on_site for every match." } : {}),
    jobs,
  };
}
