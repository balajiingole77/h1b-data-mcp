/**
 * upstream.ts — thin, faithful client for the H1BVisaJobs public API (/v1/*).
 *
 * This MCP server does not talk to the database or reimplement any business
 * logic. Every tool call turns into exactly one HTTP request against the
 * already-live, already-authenticated API documented at
 * https://h1bvisajobs.com/api-docs. The caller's own API key (passed to this MCP
 * server as an Authorization/X-API-Key header when they configure their MCP
 * client) is forwarded as-is, so rate limiting, plan limits, and usage
 * tracking all continue to be enforced by the existing apiAuth middleware —
 * this server has no credentials of its own and stores none.
 */

const BASE_URL = (process.env.H1B_API_BASE_URL ?? "https://h1bvisajobs.com").replace(/\/$/, "");
const TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 3;

export class UpstreamAuthError extends Error {}
export class UpstreamError extends Error {
  constructor(message: string, readonly status: number, readonly body: unknown) {
    super(message);
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Calls one /v1 endpoint, forwarding the caller's own credential.
 *
 * @param authHeader  The raw `Authorization` (or `X-API-Key`) header value the
 *                    MCP client sent to *this* server, forwarded verbatim.
 * @param path        e.g. "/v1/jobs"
 * @param query       Query params; undefined values are dropped.
 */
export async function callUpstream(
  authHeader: string | undefined,
  path: string,
  query: Record<string, string | number | boolean | undefined> = {}
): Promise<unknown> {
  if (!authHeader) {
    throw new UpstreamAuthError(
      "No H1BVisaJobs API key was supplied. Configure this MCP connection with an " +
        "Authorization: Bearer <key> (or X-API-Key) header — get a key at https://h1bvisajobs.com/api-docs."
    );
  }

  return requestJson(path, query, {
    Authorization: authHeader.startsWith("Bearer ") || authHeader.includes(" ")
      ? authHeader
      : `Bearer ${authHeader}`,
  });
}

/**
 * Calls a public, zero-auth /v1/public/* endpoint — no key required or sent.
 * Used only for the handful of tools deliberately designed to work for an
 * agent with no H1BVisaJobs key at all (capped previews). Everything else
 * goes through callUpstream, which requires and forwards the caller's key.
 */
export async function callUpstreamPublic(
  path: string,
  query: Record<string, string | number | boolean | undefined> = {},
  clientIp?: string
): Promise<unknown> {
  // The public preview is rate-limited per IP. Every MCP user reaches it from
  // this server's one egress IP, so without this all of them would share one
  // bucket. When the operator of h1bvisajobs.com shares MCP_PROXY_SECRET with
  // this server, the API keys the limit on the end user's IP instead. Anyone
  // else running this server leaves it unset; the preview still works.
  const secret = process.env.MCP_PROXY_SECRET;
  const headers: Record<string, string> = {};
  if (secret) {
    headers["X-MCP-Proxy-Secret"] = secret;
    if (clientIp) headers["X-MCP-Client-IP"] = clientIp;
  }
  return requestJson(path, query, headers);
}

async function requestJson(
  path: string,
  query: Record<string, string | number | boolean | undefined>,
  extraHeaders: Record<string, string>
): Promise<unknown> {
  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
  }

  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: "GET",
        headers: { ...extraHeaders, Accept: "application/json" },
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.status === 401 || res.status === 403) {
        const body = await res.json().catch(() => ({}));
        throw new UpstreamAuthError(
          (body as any)?.message ?? "H1BVisaJobs API key was rejected (401/403). Check the key is active."
        );
      }

      if (res.status === 429) {
        // Plan limit hit — this is a real, expected outcome, not a transient
        // fault. Fail loud immediately rather than retrying.
        const body = await res.json().catch(() => ({}));
        throw new UpstreamError(
          (body as any)?.message ?? "Monthly API request limit reached.",
          429,
          body
        );
      }

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (res.status >= 500 && attempt < MAX_ATTEMPTS) {
          lastErr = new UpstreamError(`Upstream ${res.status}`, res.status, body);
          await sleep(300 * attempt);
          continue;
        }
        throw new UpstreamError(
          (body as any)?.message ?? `Upstream request failed with ${res.status}`,
          res.status,
          body
        );
      }

      return await res.json();
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof UpstreamAuthError || err instanceof UpstreamError) throw err;
      // Network error / timeout — retry with backoff, then fail loud.
      lastErr = err;
      if (attempt < MAX_ATTEMPTS) {
        await sleep(300 * attempt);
        continue;
      }
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error("Upstream request failed after retries");
}
