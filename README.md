# BrowserUsable

**100% free, zero-API-key, local-first recreation of [Firecrawl](https://github.com/firecrawl/firecrawl) and [Firecrawl MCP Server](https://github.com/firecrawl/firecrawl-mcp-server)** — rebuilt in clean MIT-licensed TypeScript with an interactive Web Playground, Firecrawl v2-compatible REST API, full 33-tool MCP server (`stdio`, Streamable HTTP, and SSE), CLI, and drop-in JS/Python SDKs.

No Redis. No Postgres. No Docker required. No account. No credit limits. `$0.00`.

---

## Why BrowserUsable?

| Feature | Firecrawl Cloud / Keyless | Firecrawl Local + Self-Hosted | **BrowserUsable (MIT)** |
| --- | --- | --- | --- |
| License | Cloud / AGPL-3.0 | Rust binary / AGPL-3.0 + Docker | **MIT** |
| API key / signup | Required for full tools (keyless = 3 tools) | Cloud required for Search/Agent/Interact/Monitor | **Never required** |
| Infrastructure | Managed cloud | Redis + Postgres + Playwright containers | **Single Node 22+ process (embedded SQLite)** |
| Scrape (Markdown, HTML, Links, Images, Metadata) | Credits | Local | **Free, unlimited, cached** |
| Branding extraction (`colors`, `fonts`, `logo`, `cssVariables`) | Cloud | Cloud | **Free & local** |
| Extractive Summary & Token Savings Telemetry | Limited | — | **Built-in (`~%` tokens saved)** |
| Crawl & Map (sitemap `.xml`/`.gz`, RSS/Atom, SimHash dedup) | Credits | Local | **Free + live SSE progress stream** |
| Document Parse (PDF, DOCX, CSV, TSV, JSON, XML/RSS, HTML) | Credits / uploads | Partial | **Free (URL, file, or multipart upload)** |
| Structured JSON Extraction | Paid LLM | Cloud | **Free heuristics + optional Ollama/OpenAI/Anthropic** |
| Web Search | Credits | Cloud | **Free multi-provider RRF (DDG, Wikipedia, HN, GitHub + optional SearXNG/Brave/Serper/Tavily)** |
| Developer / Gov / Research / UniProt Protein Tools | Credits / Alexandria | Cloud | **Free open APIs (GitHub, npm, SO, Federal Register, OpenAlex, arXiv, UniProtKB)** |
| Stateful `interact` Sessions | Cloud browser | — | **Built-in Virtual DOM + auto Playwright** |
| Autonomous Research `agent` | Credits | — | **Free extractive mode + optional LLM upgrade** |
| Page Change `monitor_*` + Unified Diffs | Credits | — | **Built-in scheduler + persistent unified diff history** |
| Full MCP Server (`stdio`, Streamable HTTP, SSE) | 3 tools keyless / 34 w/ key | Proxies cloud | **33 tools + Resources + Prompts, all local & free** |
| Interactive Web Playground UI | Cloud dashboard | — | **Built-in at `http://localhost:3002/`** |
| Drop-in SDKs | JS / Python | Set `api_url` | **JS + zero-dep Python (`Firecrawl` alias included)** |

---

## Quick Start

**Requirements:** Node.js `>= 22.0.0`

```bash
npm install
npm run build
npm start
```

That launches everything on port **3002**:

- **Web Playground & Dashboard:** `http://localhost:3002/`
- **REST API (Firecrawl v2 + v1 aliases):** `http://localhost:3002/v2/scrape`
- **OpenAPI 3.1 Spec:** `http://localhost:3002/v2/openapi.json`
- **Embedded MCP Streamable HTTP:** `http://localhost:3002/mcp` (and `/v2/mcp`)
- **Embedded MCP SSE:** `http://localhost:3002/sse`

Run the automated test suites:

```bash
npm test            # Core, security, REST API, SSE, JS SDK, MCP HTTP & stdio, live GitHub/npm smoke test
npm run test:python # Zero-dependency Python SDK tests
```

---

## MCP Server (34 Tools, Zero API Key)

### Auto-Configure Claude Desktop, Cursor, Windsurf, or VS Code

```bash
node packages/cli/dist/index.js init --client all
```

*(Automatically creates `.bak` backups before updating client config files.)*

### Manual Config (`stdio`)

```json
{
  "mcpServers": {
    "browserusable-mcp": {
      "command": "node",
      "args": [
        "--disable-warning=ExperimentalWarning",
        "/absolute/path/to/BrowserUsable/packages/mcp/dist/index.js"
      ]
    }
  }
}
```

### Manual Config (`Streamable HTTP`)

When `npm start` is running:

```json
{
  "mcpServers": {
    "browserusable": {
      "url": "http://localhost:3002/mcp"
    }
  }
}
```

### Profiles

Select a smaller tool surface with `--profile full|core|search` (or `BROWSERUSABLE_MCP_PROFILE`):

- **`full`** (default): all 34 tools (`firecrawl_scrape`, `firecrawl_batch_scrape`, `firecrawl_map`, `firecrawl_crawl`, `firecrawl_check_crawl_status`, `firecrawl_cancel_crawl`, `firecrawl_parse`, `firecrawl_extract`, `firecrawl_search`, `firecrawl_developer_search`, `firecrawl_gov_search`, `firecrawl_research_*`, `firecrawl_interact`, `firecrawl_browser_state`, `firecrawl_interact_stop`, `firecrawl_agent`, `firecrawl_agent_status`, `firecrawl_monitor_*`, `firecrawl_credit_usage`, `firecrawl_save_skill`, `firecrawl_list_skills`, feedback tools).

## Phase 2 Enhancements (Inspired by `browser-use`)

- **Zero-Playwright Raw CDP Client (`BROWSERUSABLE_CDP_URL`)**: attaches directly to any Chrome/Chromium debugging endpoint via Node 22 native `WebSocket` (or launches local Chrome `--headless=new --remote-debugging-port=0`) for full JS rendering, AX tree capture, and screenshots without installing Playwright.
- **Compact Indexed AX Tree (`formats: ["ax"]` & `firecrawl_browser_state`)**: renders pages as numbered interactive elements (`[1] link`, `[2] searchbox`, `[3] button`) for unambiguous, low-token agent targeting and semantic `stateDiff` after each action.
- **Domain Allow/Prohibit Policies (`allowedDomains` / `prohibitedDomains`)**: enforces host/subdomain/port/scheme/path glob policies across `scrape`, `map`, `crawl`, `agent`, and `interact` (including redirects and form submissions).
- **Domain-Scoped Secrets Vault & Redaction**: pass `secrets: { "https://*.example.com": { password: "..." } }` with `fill_secret` or `<secret:password>` tokens — refused on non-matching domains and redacted to `<secret:name>` in outputs, markdown, AX trees, warnings, and action logs.
- **Multi-Tab Sessions, Replayable Action Log & Persistent Cookie Profiles**: open/switch/close tabs in `interact`, inspect `actionLog`, and reuse named SQLite/JSON cookie profiles (`/v2/profiles`).
- **`/llms.txt` & `/llms-full.txt` Auto-Discovery**: `map` automatically discovers and parses AI-friendly site indexes alongside `robots.txt`, `sitemap.xml`, and RSS/Atom feeds.
- **Safety Hardening**: global 5 MB JSON body-size cap (complementing the 25 MB multipart limit on `/v2/parse`) and no unsandboxed arbitrary host code execution.
- **`core`**: scrape, batch scrape, map, crawl, parse, extract, search, developer/gov search, interact.
- **`search`**: web search, developer search, gov search, research papers, and UniProt protein lookup.

Also exposes **MCP Resources** (`browserusable://usage`, `browserusable://monitors`, `browserusable://doctor`) and **MCP Prompts** (`research-topic`, `audit-site`).

---

## CLI Usage

```bash
# Scrape clean Markdown (with optional formats, frontmatter, or JSON Schema)
node packages/cli/dist/index.js scrape https://github.com/firecrawl/firecrawl
node packages/cli/dist/index.js scrape https://example.com --format markdown,summary,branding,links

# Discover site URLs ranked by keyword
node packages/cli/dist/index.js map https://docs.example.com --search pricing --limit 100

# Crawl and save one Markdown file per page
node packages/cli/dist/index.js crawl https://docs.example.com --limit 25 --out ./pages

# Batch scrape
node packages/cli/dist/index.js batch https://a.com https://b.com

# Free multi-provider search (with optional full-page scrape)
node packages/cli/dist/index.js search "model context protocol" --limit 5 --scrape

# Parse PDF, DOCX, CSV, TSV, JSON, XML/RSS/Atom, HTML, Markdown
node packages/cli/dist/index.js parse ./report.pdf

# Structured extraction & autonomous research agent
node packages/cli/dist/index.js extract https://example.com --schema schema.json
node packages/cli/dist/index.js agent "Summarize key features of BrowserUsable" --url https://github.com/schoolonline12341-source/BrowserUsable

# Page-change monitors, diagnostics & usage
node packages/cli/dist/index.js monitor create https://example.com/pricing --name Pricing --interval 3600
node packages/cli/dist/index.js doctor
node packages/cli/dist/index.js usage
```

---

## Drop-In SDKs

### JavaScript / TypeScript (`@browserusable/sdk`)

```ts
import { BrowserUsable } from '@browserusable/sdk';
// Or drop-in migration alias: import { Firecrawl } from '@browserusable/sdk';

const app = new BrowserUsable({ apiUrl: 'http://localhost:3002' });

const doc = await app.scrape('https://github.com/firecrawl/firecrawl', {
  formats: ['markdown', 'summary', 'branding', 'links'],
});
console.log(doc.markdown);
console.log(doc.metadata.tokenSavingsPercent);
```

### Python (`sdk/python`, zero external dependencies)

```python
from browserusable import BrowserUsable  # or: from browserusable import Firecrawl

app = BrowserUsable(api_url="http://localhost:3002")

doc = app.scrape("https://github.com/firecrawl/firecrawl", formats=["markdown"])
print(doc["markdown"])

crawl = app.crawl("https://docs.example.com", limit=10)
print(crawl["completed"], "pages crawled")
```

---

## REST API Overview

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health`, `/v2/health` | Health check |
| `POST` | `/v2/scrape` (`/v1/scrape`) | Scrape a single URL |
| `POST` | `/v2/batch/scrape` | Start concurrent batch scrape (`GET`/`DELETE /:id`) |
| `POST` | `/v2/map` (`/v1/map`) | Discover and rank URLs |
| `POST` | `/v2/crawl` (`/v1/crawl`) | Start crawl (`GET`/`DELETE /:id`, `GET /:id/stream` SSE) |
| `POST` | `/v2/search` (`/v1/search`) | Multi-provider free search + optional scraping |
| `POST` | `/v2/parse` | Parse URL, base64, local file, or `multipart/form-data` upload |
| `POST` | `/v2/extract` | Schema-driven structured extraction |
| `POST` | `/v2/agent` | Start autonomous research agent (`GET /:id`) |
| `POST` | `/v2/interact` | Stateful session (`POST`/`DELETE /v2/scrape/:scrapeId/interact`) |
| `POST` | `/v2/developer/search` | GitHub repos/issues, npm, Stack Overflow, HN |
| `POST` | `/v2/gov/search` | US Federal Register regulatory search |
| `POST` | `/v2/research/search`, `/paper`, `/read`, `/related`, `/protein` | OpenAlex, arXiv & UniProtKB |
| `CRUD` | `/v2/monitors` | Create/list/update/delete, `POST /:id/run`, `GET /:id/checks` |
| `GET` | `/v2/team/credit-usage`, `/v2/usage` | Local usage, cache hit rate & token savings |
| `GET/DELETE` | `/v2/cache` | Cache stats & purge |
| `GET` | `/v2/doctor`, `/v2/mcp-tools`, `/v2/openapi.json` | Diagnostics, tool catalog & OpenAPI 3.1 |
| `ALL/GET` | `/mcp`, `/v2/mcp`, `/sse`, `/messages` | Embedded MCP transports |

---

## Optional Free & Cloud Upgrades (All Off by Default)

BrowserUsable works out of the box with zero configuration. Set environment variables only if you want upgrades:

- **Headless browser rendering & screenshots:** Install system Chrome/Chromium and optional `npm install playwright-core`. Auto-detected on startup!
- **LLM extraction & agent synthesis:** `OLLAMA_URL=http://localhost:11434` (free local!) or `OPENAI_API_KEY` / `OPENAI_BASE_URL` or `ANTHROPIC_API_KEY`.
- **Extra search backends:** `SEARXNG_URL` (free self-hosted!) or `BRAVE_API_KEY` / `SERPER_API_KEY` / `TAVILY_API_KEY`.
- **Auth (optional):** Set `BROWSERUSABLE_API_KEY` to require `Authorization: Bearer <key>` on `/v2/*`.
- **Storage path:** `BROWSERUSABLE_DATA_DIR` (defaults to `./.browserusable`). Uses Node 22 built-in `node:sqlite` with automatic JSON persistence fallback (`BROWSERUSABLE_STORE=json`).
- **Docker:** `docker compose up --build` (single service; add `--profile search` for SearXNG or `--profile llm` for Ollama).

---

## Security Defaults

- **SSRF Protection:** Blocks loopback, RFC1918 private networks, link-local, cloud metadata (`169.254.169.254`), embedded credentials, and non-HTTP schemes on every request, redirect hop, and webhook. Override only for trusted local testing via `BROWSERUSABLE_ALLOW_PRIVATE_NETWORK=true`.
- **Robots.txt:** Respected by default (`BROWSERUSABLE_RESPECT_ROBOTS=true`).
- **Safe Static & File Serving:** Path-traversal and symlink-escape guards on both `/v2/parse` local files and the Web Playground static file server.
- **No Unbounded Secrets:** API keys never leave the server and are completely optional.

---

## Repository Layout

```
BrowserUsable/
├── packages/
│   ├── core/    # Scraping, crawling, mapping, parsing, search, sources, interact, monitor, agent, SQLite store
│   ├── mcp/     # 33-tool MCP server (stdio, Streamable HTTP, SSE)
│   ├── api/     # Hono REST API v2 + SSE + OpenAPI 3.1 + embedded MCP + static UI host
│   ├── cli/     # Unified CLI (scrape, map, crawl, batch, search, parse, extract, agent, monitor, serve, mcp, init, doctor, usage)
│   └── web/     # React 19 + Vite interactive Web Playground & Dashboard
├── sdk/
│   ├── js/      # Zero-dep JS/TS SDK (@browserusable/sdk)
│   └── python/  # Zero-dep Python SDK (browserusable)
└── tests/       # End-to-end Vitest integration suite
```

## License

[MIT](./LICENSE)
