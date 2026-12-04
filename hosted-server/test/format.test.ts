import { test } from "node:test";
import assert from "node:assert/strict";
import { plainText, summarize, salaryText, toJobCard, formatJobList, siteSearchUrl } from "../src/format.js";

test("plainText decodes escaped HTML and strips tags", () => {
  const escaped = "&lt;p class=&quot;p1&quot;&gt;Build &amp;amp; ship&lt;/p&gt;\n&lt;ul&gt;&lt;li&gt;Python&lt;/li&gt;&lt;/ul&gt;";
  assert.equal(plainText(escaped), "Build & ship Python");
  assert.equal(plainText("<script>alert(1)</script>Hi"), "Hi");
  assert.equal(plainText(null), "");
});

test("summarize cuts at a word boundary", () => {
  const s = summarize("word ".repeat(100).trim(), 50);
  assert.ok(s.length <= 53, s);
  assert.ok(s.endsWith("..."));
  assert.equal(summarize("short", 50), "short");
});

test("salaryText never renders null", () => {
  assert.equal(salaryText(null, null), "Not listed by employer");
  assert.equal(salaryText(120000, 150000), "$120,000 - $150,000");
  assert.equal(salaryText(120000, null), "from $120,000");
  assert.equal(salaryText(null, "90000"), "up to $90,000");
  assert.equal(salaryText(0, 0), "Not listed by employer");
});

test("toJobCard keeps only job-seeker fields and links to the site", () => {
  const card = toJobCard({
    id: 7030, title: "Data Engineer", company: "Databricks", slug: "data-engineer-databricks-1",
    location: "Dallas, Texas", salaryMin: null, salaryMax: null, jobType: "full-time",
    experienceLevel: "mid", seniorityLevel: "Senior", visaSponsorship: "H1B Sponsor",
    isRemote: false, postedAt: "2026-11-19T21:47:39.000Z", description: "&lt;p&gt;Hello&lt;/p&gt;",
    indexingSubmitted: null, applyUrl: "https://example.com/apply",
  });
  assert.equal(card.url, "https://h1bvisajobs.com/jobs/data-engineer-databricks-1");
  assert.ok(!("posted" in card), "posted_at is sync time for Workday rows; never shown");
  assert.equal(card.summary, "Hello");
  assert.equal(card.seniority, "Senior");
  assert.ok(!("indexingSubmitted" in card));
  for (const v of Object.values(card)) assert.notEqual(v, null);
});

test("toJobCard fills missing fields with readable text", () => {
  const card = toJobCard({ id: 1 });
  assert.equal(card.title, "Untitled role");
  assert.equal(card.company, "Company not listed");
  assert.equal(card.summary, "No description provided.");
});

test("formatJobList shapes a preview response and rejects bad shapes", () => {
  const out = formatJobList(
    { data: [{ id: 1, title: "A", slug: "a-1" }], meta: { page: 1, total: 14, preview: true } },
    { query: "data engineer", location: "Texas", isRemote: true }
  );
  assert.equal(out.total_matches, 14);
  assert.equal(out.showing, 1);
  assert.equal(out.has_more, true);
  assert.ok(out.note);
  assert.equal(out.see_all_on_site, "https://h1bvisajobs.com/jobs?query=data+engineer&location=Texas");
  assert.throws(() => formatJobList({ error: "server_error" }, {}));
});

test("siteSearchUrl ignores empty filters", () => {
  assert.equal(siteSearchUrl({ query: "  ", location: undefined }), "https://h1bvisajobs.com/jobs");
});
