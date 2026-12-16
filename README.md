# BrowserUsable

**Independent, 100% free, zero-API-key, local-first web scraping, search, crawling, extraction, monitoring, and multi-tab browser workbench** — built in MIT-licensed TypeScript with an interactive Web Playground, BrowserUsable REST API (`/api/v1`), 34-tool MCP server (`stdio`, Streamable HTTP, and SSE), CLI, and zero-dependency JS/Python SDKs.

No required API keys. No credit limits. No Redis, Postgres, or Docker required.

## Highlights

| Capability | BrowserUsable (MIT, Local-First) |
| --- | --- |
| License & Cost | **MIT · $0 forever · Unlimited local usage** |
| External Infra | **None** (`node:sqlite` + JSON fallback) |
| REST API | **`/api/v1/*`** + OpenAPI 3.1 (`/api/v1/openapi.json`) + SSE crawl stream |
| Scrape Formats | `markdown`, **`ax`** (compact indexed accessibility tree), `html`, `rawHtml`, `links`, `images`, `summary`, `branding`, `json`, `screenshot` |
| Site Discovery (`map`) | **`/llms.txt` & `/llms-full.txt`**, `robots.txt`, `sitemap.xml` (incl. `.gz`), RSS/Atom feeds, HTML links |
| Crawling & Batch | Concurrent BFS crawl, path include/exclude, **SimHash near-duplicate skip**, live SSE progress |
| Document Parser | Local PDF, DOCX, CSV/TSV, JSON, XML/RSS/Atom, HTML, Markdown, text (URL, file, or 25 MB multipart upload) |
| Structured Extraction | Free heuristic extractor (JSON-LD, tables, meta, regex); optional Ollama / OpenAI / Anthropic upgrade |
| Multi-Source Search | Free fusion: web, developer (GitHub, npm, Stack Overflow, HN), US Federal Register, OpenAlex, arXiv, UniProtKB |
| Interactive Sessions | Multi-tab stateful sessions, numeric **`[N]`** indexed actions, `stateDiff`, replayable `actionLog`, persistent cookie profiles (`/api/v1/profiles`) |
| Browser Engines | Zero-dep HTTP + SPA hydration + Virtual DOM by default; **raw CDP client** (`BROWSERUSABLE_CDP_URL` or local Chrome via Node 22 native `WebSocket`); optional Playwright |
| Security & Guardrails | SSRF blocking, `robots.txt`, `allowedDomains`/`prohibitedDomains` globs, domain-scoped `secrets` vault with `<secret:name>` redaction, 5 MB JSON / 25 MB upload limits |
| MCP Server | **34 `browserusable_*` tools** + 3 resources + 2 prompts (`stdio`, Streamable HTTP `/mcp`, SSE `/sse`) |
| SDKs & CLI | Zero-dep JS/TS & Python `BrowserUsable` clients + `browserusable` / `bu` CLI |
| Web Playground | 9-view React + Vite dashboard served at `/` |

## Quick Start

Requires **Node.js >= 20** (Node 22+ automatically enables built-in `node:sqlite` and native `WebSocket` for raw CDP; Node 20 uses the JSON storage fallback). No Python or Docker required to run the server.

```bash
node -v   # >= 22 recommended for built-in node:sqlite + native WebSocket (raw CDP)
git clone https://github.com/schoolonline12341-source/BrowserUsable.git
cd BrowserUsable
npm ci
npm run build
npm start
```

Open:
- **Web Playground:** `http://localhost:3002/`
- **REST API:** `http://localhost:3002/api/v1/scrape`
- **OpenAPI 3.1 Spec:** `http://localhost:3002/api/v1/openapi.json`
- **MCP Streamable HTTP:** `http://localhost:3002/mcp`
- **MCP SSE:** `http://localhost:3002/sse`
- **Health:** `http://localhost:3002/health`

*(If running behind a TLS-inspecting proxy, set `NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt`.)*

## MCP Server (34 `browserusable_*` Tools)

Run standalone over `stdio`, Streamable HTTP, or SSE — or use the embedded `/mcp` and `/sse` endpoints inside `browserusable serve`.

```bash
# Auto-configure Claude Desktop, Cursor, Windsurf, or VS Code (creates .bak backup)
node packages/cli/dist/index.js init --client all

# Or run standalone
node packages/mcp/dist/index.js                      # stdio (default)
node packages/mcp/dist/index.js --transport http --port 3003
node packages/mcp/dist/index.js --transport sse --port 3003
```

Profiles (`--profile` / `BROWSERUSABLE_MCP_PROFILE`):
- **`full`** (default): all 34 tools:
  - Core: `browserusable_scrape`, `browserusable_batch`, `browserusable_map`, `browserusable_crawl`, `browserusable_crawl_status`, `browserusable_crawl_cancel`, `browserusable_parse`, `browserusable_extract`
  - Search & Research: `browserusable_search`, `browserusable_dev_search`, `browserusable_gov_search`, `browserusable_papers_search`, `browserusable_paper_inspect`, `browserusable_paper_read`, `browserusable_paper_related`, `browserusable_protein_lookup`
  - Browser Sessions: `browserusable_session`, `browserusable_state`, `browserusable_session_close`
  - Agent & Monitors: `browserusable_agent`, `browserusable_agent_status`, `browserusable_monitor_create`, `browserusable_monitor_list`, `browserusable_monitor_get`, `browserusable_monitor_update`, `browserusable_monitor_delete`, `browserusable_monitor_run`, `browserusable_monitor_checks`, `browserusable_monitor_check`
  - Meta: `browserusable_usage`, `browserusable_skill_save`, `browserusable_skill_list`, `browserusable_search_feedback`, `browserusable_feedback`
- **`core`**: core + search + session tools
- **`search`**: search + research tools only

Resources: `browserusable://usage`, `browserusable://monitors`, `browserusable://doctor`.  
Prompts: `research-topic`, `audit-site`.

## CLI

```bash
node packages/cli/dist/index.js scrape https://example.com
node packages/cli/dist/index.js scrape https://example.com -f ax --allow-domains example.com
node packages/cli/dist/index.js map https://example.com --search docs
node packages/cli/dist/index.js crawl https://example.com --limit 10 -o ./out
node packages/cli/dist/index.js search "model context protocol" --limit 5
node packages/cli/dist/index.js parse ./report.pdf
node packages/cli/dist/index.js agent "Summarize Model Context Protocol transports"
node packages/cli/dist/index.js monitor create https://example.com --interval 3600
node packages/cli/dist/index.js doctor
node packages/cli/dist/index.js usage
```

## REST API (`/api/v1`)

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health`, `/api/v1/health` | Health check (`quotaMode: "unlimited"`) |
| `POST` | `/api/v1/scrape` | Scrape URL (`markdown`, `ax`, `html`, `links`, `branding`, `summary`, `json`, `screenshot`) |
| `POST` | `/api/v1/batch` | Start concurrent batch scrape job |
| `GET` / `DELETE` | `/api/v1/batch/:id` | Check or cancel batch job |
| `POST` | `/api/v1/map` | Discover URLs (`/llms.txt`, `robots.txt`, `sitemap.xml`, feeds, HTML) |
| `POST` | `/api/v1/crawl` | Start async crawl job with SimHash dedup |
| `GET` | `/api/v1/crawl/:id/stream` | Live SSE crawl progress stream |
| `POST` | `/api/v1/search` | Free multi-provider web search |
| `POST` | `/api/v1/parse` | Parse document (JSON body or 25 MB multipart upload) |
| `POST` | `/api/v1/extract` | Structured schema extraction |
| `POST` / `GET` | `/api/v1/agent`, `/api/v1/agent/:id` | Autonomous multi-step research agent |
| `POST` / `GET` / `DELETE` | `/api/v1/session`, `/api/v1/session/:sessionId` | Multi-tab interactive session (indexed `[N]`, secrets redaction, profiles, `stateDiff`) |
| `GET` / `DELETE` | `/api/v1/profiles`, `/api/v1/profiles/:name` | Manage persistent cookie profiles |
| `POST` | `/api/v1/sources/developer` | GitHub, npm, Stack Overflow, Hacker News search |
| `POST` | `/api/v1/sources/gov` | US Federal Register search |
| `POST` | `/api/v1/sources/papers` | OpenAlex + arXiv search (plus `/paper`, `/paper/read`, `/paper/related`) |
| `POST` | `/api/v1/sources/protein` | UniProtKB lookup |
| `GET` / `POST` / `PATCH` / `DELETE` | `/api/v1/monitors`, `/api/v1/monitors/:id` | Manage page-change monitors & unified diffs |
| `GET` | `/api/v1/usage` | Local usage, cache hit rate & token savings |
| `GET` | `/api/v1/doctor` | System, browser/CDP, LLM & provider diagnostics |
| `GET` | `/api/v1/mcp-tools` | Live 34-tool MCP catalog |

## SDKs

### JavaScript / TypeScript (`@browserusable/sdk`)

```ts
import { BrowserUsable } from '@browserusable/sdk';

const app = new BrowserUsable({ apiUrl: 'http://localhost:3002' });

const doc = await app.scrape('https://example.com', {
  formats: ['markdown', 'ax', 'summary'],
  allowedDomains: ['example.com'],
});
console.log(doc.markdown);

const sess = await app.session('https://example.com', { profile: 'research-bot' });
console.log(sess.axState);
```

### Python (`sdk/python`, zero external dependencies)

```python
from browserusable import BrowserUsable

app = BrowserUsable(api_url="http://localhost:3002")

doc = app.scrape("https://example.com", formats=["markdown", "ax"])
print(doc["markdown"])

results = app.search("model context protocol", limit=5)
print(results)
```

## Optional Enhancements (Zero Required)

| Env Var | Effect |
| --- | --- |
| `BROWSERUSABLE_CDP_URL` | Attach to a remote Chrome/Chromium CDP endpoint (Node 20 via `ws` fallback or Node 22+ native `WebSocket`; `scrape` + opt-in `interact` `backend: "cdp"` / `"auto"`). See [`docs/remote-cdp.md`](docs/remote-cdp.md) |
| `BROWSERUSABLE_CDP_HEADERS` | Optional auth headers for remote CDP `/json/list` & WebSocket upgrades (JSON object or comma-separated `Key:Value`) |
| `BROWSERUSABLE_CDP_INTERCEPT` | `all` (default) \| `document` (fewer remote WS round-trips) \| `off` (explicit operator opt-out) |
| `BROWSERUSABLE_ALLOW_INSECURE_CDP` | Set `true` only on trusted private networks to allow non-loopback `ws://` / `http://` CDP URLs (default `false`) |
| `BROWSERUSABLE_CDP_CLOSE_REMOTE` | Set `true` to send `Browser.close` on disconnect (default `false`: detach cleanly without killing external sessions) |
| `BROWSERUSABLE_CDP_STOP_URL` | Optional teardown webhook (`POST`, supports `{sessionId}`) to release billed cloud browser sessions on `deleteSession()` |
| `BROWSERUSABLE_CDP_STOP_HEADERS` | Optional headers (JSON or `K: V,...`) for `BROWSERUSABLE_CDP_STOP_URL` (otherwise `cdpHeaders` are only sent when origin/TLS family matches) |
| `BROWSERUSABLE_CHROME_PATH` | Explicit path to local Chrome/Chromium executable |
| `BROWSERUSABLE_DATA_DIR` | Custom SQLite/JSON storage directory (default `.browserusable`) |
| `BROWSERUSABLE_API_KEY` | Enable optional Bearer / `x-api-key` auth on `/api/v1/*`, `/mcp`, `/sse`, `/messages` (recommended when binding beyond loopback) |
| `BROWSERUSABLE_RATE_LIMIT_PER_MINUTE` | Optional shared per-API-key/IP sliding-window rate limit across `/api/v1/*` and `/mcp` (`0` = disabled) |
| `BROWSERUSABLE_TRUST_PROXY` | Set `true` only behind a trusted reverse proxy that strips/overwrites client-supplied `X-Forwarded-For` (default `false`: socket IP) |
| `BROWSERUSABLE_CORS_ORIGINS` | Comma-separated allowlist for cross-origin browser access on REST and MCP endpoints (empty by default: same-origin only) |
| `BROWSERUSABLE_ALLOW_PRIVATE_NETWORK=true` | Allow scraping localhost / private IPs (disabled by default for SSRF safety) |
| `OLLAMA_URL` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | Optional LLM upgrade for schema extraction & agent synthesis |
| `SEARXNG_URL` / `BRAVE_API_KEY` / `SERPER_API_KEY` / `TAVILY_API_KEY` | Optional extra search providers |

## Security & Runtime Boundaries

- **DNS pinning & SSRF protection**: Direct HTTP fetches use `pinnedNodeFetch` (resolves DNS once, rejects private/internal IPv4/IPv6 ranges, and connects directly to the validated IP). Locally launched Playwright and raw-CDP Chromium browsers route all HTTP(S) traffic (including loopback via `<-loopback>`) through an ephemeral loopback DNS-pinning proxy (`startPinnedBrowserProxy`) with `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1` in addition to request interception (`page.route` / `Fetch.requestPaused`). If you attach to a pre-launched external browser via `BROWSERUSABLE_CDP_URL`, `--proxy-server` cannot be injected retroactively, so that remote browser resolves DNS internally while `Fetch.requestPaused` still guards every request and redirect.
- **Remote CDP limits & secret redaction (`BROWSERUSABLE_CDP_URL`)**: See [`docs/remote-cdp.md`](docs/remote-cdp.md) for verified setup steps (cloud `wss://` sessions, `cloudflared` `originRequest.httpHostHeader: 127.0.0.1:9222`, `ngrok --host-header="127.0.0.1:9222"`, Chrome 136+ fresh `--user-data-dir`, and tunnel auth). Key behaviors:
  - Works on **Node 20 (`ws` fallback) and Node 22+ (native `WebSocket`)**; custom `BROWSERUSABLE_CDP_HEADERS` also route through `ws`. Non-loopback `ws://`/`http://` endpoints are rejected unless `BROWSERUSABLE_ALLOW_INSECURE_CDP=true`.
  - Supports both **read-only `scrape`** and **opt-in persistent multi-tab CDP sessions** (`backend: "cdp"` / `"auto"`; default stays `"virtual-dom"`). `GET /api/v1/doctor` reports `interactBackend: "cdp+http-virtual-dom"` when CDP is available, or `"http-virtual-dom"` otherwise.
  - Interactive CDP sessions are modularized under `packages/core/src/cdp-interact/` with per-session serialization, live DOM + open Shadow DOM + OOPIF iframe auto-attach (`Target.setAutoAttach` with child `Fetch.enable` SSRF guards and iframe-origin `fill_secret` checks), single-page `/devtools/page/...` fallback, `backendDOMNodeId` ref resolution, JS dialog auto-dismiss, network-idle settle wait, opt-in remote cookie summary/import/export (`BROWSERUSABLE_ALLOW_COOKIE_EXPORT=false`), `allowedFileRoot`-jailed `upload`, `evaluate` disabled by default (`BROWSERUSABLE_ALLOW_CDP_EVAL=false`) and blocked after `fill_secret`/password input, bounded sessions/tabs (`BROWSERUSABLE_MAX_CDP_SESSIONS=4`, `BROWSERUSABLE_MAX_CDP_TABS=8`), sticky `prohibitedDomains`, `GET /api/v1/sessions` observability, 10-minute idle TTL cleanup, and a Node 22 real-Chromium CI job (`RUN_CHROME_E2E=1`). Pre-launched external browsers resolve DNS internally (enforce egress blocks at the browser/VPC layer).
  - `redactUrlSecrets()` masks URL userinfo (`[redacted]@`), sensitive HTTP(S) query params, and all `ws://`/`wss://` query values across `/api/v1/doctor`, `detectBrowser().note`, `UsageView`, scrape warnings, and CDP errors.
  - Loopback `webSocketDebuggerUrl` values from tunneled `/json/list` or `/json/new` are rewritten to the public endpoint scheme/host/port; `404` or empty `/json/list` falls back to `/devtools/browser` with automatic `Target.createTarget` + `Target.attachToTarget` (`flatten: true`) and clean detach (unless `BROWSERUSABLE_CDP_CLOSE_REMOTE=true`).
  - `BROWSERUSABLE_CDP_INTERCEPT=document` limits `Fetch.enable` to `Document` requests to avoid per-subresource remote WS round-trips (`off` requires explicit opt-in). Closing the WS client does not end billed cloud sessions — use the provider's REST stop API or TTL.
- **MCP CORS**: `/mcp`, `/sse`, and `/messages` emit no cross-origin CORS headers by default (safe for local CLI/desktop MCP clients). Set `BROWSERUSABLE_CORS_ORIGINS` to explicitly opt in browser-based MCP clients to `OPTIONS` preflight and cross-origin access.
- **Storage backends**: Uses Node's built-in SQLite (`node:sqlite`) on Node 22+ and automatically falls back to atomic JSON storage on Node 20. CI exercises both (`BROWSERUSABLE_STORE=json` on Node 20 and `sqlite` on Node 22).
- **Supply-chain note**: Install from the repository with `npm ci` (never pipe unpinned remote scripts into `bash`). Packages and background processes persist only inside the active runtime environment/sandbox.
- **Backend guidance & docs**: Prefer `backend: "auto"` or `"cdp"` for dynamic JS web apps (React/Next/Vue, SSO, OOPIFs) and reserve zero-dep `backend: "virtual-dom"` for fast static HTML/form workflows. HTTP cookies are managed by `tough-cookie` (`rejectPublicSuffixes: true`). `@browserusable/mcp` wraps markdown `browserusable_scrape` responses with `wrapUntrustedContent()` (and exports the helper for callers that want to frame raw JSON fields, which stay unescaped JSON). See [`SECURITY.md`](SECURITY.md) and [`CHANGELOG.md`](CHANGELOG.md).

## Testing

```bash
npm run build
npm test
npm run test:python
```

## Docker

```bash
docker compose up --build                                # single-service default
docker compose --profile search --profile llm up --build # optional SearXNG + Ollama
```

## License

MIT © 2026 ace
