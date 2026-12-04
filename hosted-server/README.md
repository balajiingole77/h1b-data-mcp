# H1BVisaJobs hosted MCP server

> **Not deployed yet.** The public endpoint `https://mcp.h1bvisajobs.com/mcp` described below is not live. The code is here so you can read it or self-host it.

The code for the planned endpoint at `https://mcp.h1bvisajobs.com/mcp`. It lets an AI assistant search live job listings from employers that sponsor H-1B visas.

It is a **thin, stateless proxy**: every tool call becomes one HTTPS request to the [H1BVisaJobs public API](https://h1bvisajobs.com/api-docs) (`/v1/*`). It has no database, no business logic and no credentials of its own. The caller's own API key is read from the incoming request and forwarded unchanged, so rate limits and plan limits are enforced by the API, not here.

## Tools

| Tool | API endpoint | Key needed |
|---|---|---|
| `search_jobs_preview` | `GET /v1/public/jobs-preview` | No. 5 results, page 1, 30 requests/hour |
| `search_jobs` | `GET /v1/jobs` | Yes |
| `get_job` | `GET /v1/jobs/:id` | Yes |
| `search_employers` | `GET /v1/employers` | Yes |
| `get_employer` | `GET /v1/employers/:slug` | Yes |
| `search_sponsors` | `GET /v1/sponsors` | Yes |
| `get_sponsor` | `GET /v1/sponsors/:id` | Yes |
| `get_sponsor_cases` | `GET /v1/sponsors/:id/cases` | Yes |
| `get_role_wage_stats` | `GET /v1/lca/roles/:slug` | Yes |
| `get_api_usage` | `GET /v1/usage` | Yes |

Job tools return compact **job cards** (`src/format.ts`): title, company, location, remote, salary, seniority, job type, a ~280-character plain-text summary, and a link to the full listing. Missing values become readable text, never `null`. There is deliberately no posted date, because for some sources the stored date is the sync time, not the real posting date.

## Connect

Get a key at <https://h1bvisajobs.com/api-docs> if you want more than the preview. Each person should use their own key.

**Claude Code**

```bash
claude mcp add --transport http h1bvisajobs https://mcp.h1bvisajobs.com/mcp \
  --header "Authorization: Bearer YOUR_KEY"
```

Leave out `--header` to use only the keyless preview.

**Claude Desktop / claude.ai:** Settings, Connectors, Add custom connector, URL `https://mcp.h1bvisajobs.com/mcp`. To use a key, add a request header `authorization: Bearer YOUR_KEY` if your plan offers request headers for custom connectors; otherwise use the preview or Claude Code.

**ChatGPT:** custom MCP connectors need Developer mode (paid plans). Settings, Connectors, Create, URL `https://mcp.h1bvisajobs.com/mcp`.

**Gemini CLI**

```bash
gemini mcp add --transport http --header "Authorization: Bearer YOUR_KEY" \
  h1bvisajobs https://mcp.h1bvisajobs.com/mcp
```

## Run it yourself

```bash
cd hosted-server
npm install
cp env.example .env      # set HOST=127.0.0.1 for local-only testing
npm run dev
```

```bash
curl -s http://127.0.0.1:8080/healthz

curl -s -X POST http://127.0.0.1:8080/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_jobs_preview","arguments":{"query":"data engineer","location":"Texas"}}}'
```

Environment variables (see `env.example`):

| Variable | Purpose |
|---|---|
| `PORT`, `HOST` | Listen address (default `0.0.0.0:8080`) |
| `MCP_ALLOWED_HOSTS` | Comma-separated public hostnames. Required in production: it is the DNS-rebinding guard. |
| `H1B_API_BASE_URL` | Upstream API (default `https://h1bvisajobs.com`) |
| `MCP_PROXY_SECRET` | Operators of h1bvisajobs.com only. Lets the API rate-limit the keyless preview per end user instead of per proxy IP. Leave unset otherwise. |

`railway.json` deploys it as a separate Railway service with health check `GET /healthz`. Any Node 20+ host works.

## Security

- No API key is stored or logged. It is read from each request and forwarded.
- Set `MCP_ALLOWED_HOSTS` in production.
- Anyone holding your API key can use it through this server exactly as against the API directly. Revoke it from your H1BVisaJobs account if it leaks.
