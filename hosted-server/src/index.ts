/**
 * index.ts — Remote MCP server entry point.
 *
 * One stateless HTTP endpoint (`POST /mcp`) exposing the H1BVisaJobs public
 * API as MCP tools. A fresh McpServer is built per request (per the SDK's
 * documented per-request-factory model), and the caller's own
 * Authorization/X-API-Key header — whatever their MCP client sent when
 * connecting to *this* server — is read straight off the inbound request and
 * forwarded to the upstream API unverified. This server never authenticates
 * or stores credentials itself; the upstream /v1 API is the single source of
 * truth for whether a key is valid, active, and within its plan limits.
 */

import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { tools, textResult } from "./tools.js";

const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? "0.0.0.0";

const allowedHosts = (process.env.MCP_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((h) => h.trim())
  .filter(Boolean);

if (HOST === "0.0.0.0" && allowedHosts.length === 0) {
  console.warn(
    "[h1bvisajobs-mcp] WARNING: HOST=0.0.0.0 with no MCP_ALLOWED_HOSTS set. " +
      "Set MCP_ALLOWED_HOSTS to your public hostname (e.g. mcp.h1bvisajobs.com) " +
      "before exposing this service — see README.md."
  );
}

function extractAuthHeader(req: Request): string | undefined {
  return req.headers.get("authorization") ?? req.headers.get("x-api-key") ?? undefined;
}

const IP_LIKE = /^[0-9a-fA-F:.]{2,64}$/;

/**
 * The end user's IP, as appended by Railway's edge: the LAST X-Forwarded-For
 * entry (earlier entries are client-supplied and spoofable). Same one-hop
 * trust as Express `app.set("trust proxy", 1)` behind one proxy.
 */
function extractClientIp(req: Request): string | undefined {
  const xff = req.headers.get("x-forwarded-for");
  const last = xff?.split(",").map((s) => s.trim()).filter(Boolean).pop();
  return last && IP_LIKE.test(last) ? last : undefined;
}

if (!process.env.MCP_PROXY_SECRET) {
  console.warn(
    "[h1bvisajobs-mcp] WARNING: MCP_PROXY_SECRET not set. All keyless users will share one " +
      "30 requests/hour preview limit. Operators only; see README.md."
  );
}

const handler = createMcpHandler(({ requestInfo }) => {
  const server = new McpServer({ name: "h1bvisajobs", version: "1.1.0" });
  const authHeader = requestInfo ? extractAuthHeader(requestInfo) : undefined;
  const ctx = { clientIp: requestInfo ? extractClientIp(requestInfo) : undefined };

  for (const tool of tools) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: z.object(tool.inputSchema) },
      async (args: Record<string, any>) => {
        try {
          const data = await tool.handler(authHeader, args ?? {}, ctx);
          return textResult(data);
        } catch (err: any) {
          return {
            content: [{ type: "text" as const, text: `Error: ${err?.message ?? String(err)}` }],
            isError: true,
          };
        }
      }
    );
  }

  return server;
});

const app = createMcpExpressApp(
  allowedHosts.length ? { host: HOST, allowedHosts } : { host: HOST }
);

const nodeHandler = toNodeHandler(handler);
app.all("/mcp", (req, res) => void nodeHandler(req, res, req.body));

app.get("/healthz", (_req, res) => {
  res.status(200).json({ ok: true, service: "h1bvisajobs-mcp-server" });
});

app.listen(PORT, HOST, () => {
  console.log(`[h1bvisajobs-mcp] listening on ${HOST}:${PORT} — POST /mcp, GET /healthz`);
});

async function shutdown() {
  await handler.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
