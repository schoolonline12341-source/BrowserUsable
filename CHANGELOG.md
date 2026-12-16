# Changelog

## Unreleased

### Added
- Replaced hand-rolled HTTP cookie jar with `tough-cookie` (`rejectPublicSuffixes: true`, RFC 6265 domain/path/expiry/Secure semantics).
- Added `PRAGMA busy_timeout = 5000` for `node:sqlite` plus concurrent write stress test (`tests/unit/store-concurrency.test.ts`).
- Replaced fixed `400ms` post-navigation sleep in `CdpInteractManager.navigateTab()` with `waitForSettle()` network/frame idle quiet-window waiting.
- Added jailed per-session CDP download tracking (`Browser.setDownloadBehavior` + `Browser.downloadWillBegin`/`downloadProgress` → `downloadedFiles`).
- Added optional `BROWSERUSABLE_CDP_STOP_URL` teardown hook for releasing billed cloud browser sessions on `deleteSession()`.
- Added optional sliding-window rate limiter (`BROWSERUSABLE_RATE_LIMIT_PER_MINUTE`) on `/api/v1/*` and `/mcp`, plus loud startup warning when binding non-loopback without `BROWSERUSABLE_API_KEY`.
- Exported `wrapUntrustedContent()` prompt-injection delimiter helper from `@browserusable/mcp`.
- Hardened `Dockerfile` (multi-stage build, non-root `USER node`, `HEALTHCHECK`) and expanded `docker-compose.yml` with isolated Chromium sidecar example.
- Added `SECURITY.md` and `CHANGELOG.md`.

### Fixed
- `tests/browserusable.test.ts`: passed `useBrowser: 'never'` in the SPA hydration test so globally configured Chrome does not trigger false failures.
- `renderWithRawCdp()` and `CdpInteractManager.navigateTab()` now reject `chrome-error://` / `about:neterror` and empty HTML instead of returning HTTP `200` (`697d4f0`).
- Restored `includeScreenshot` and `timeout` parsing in `packages/api/src/routes/sessions.ts` (`697d4f0`).
- `tests/e2e/chrome-e2e.test.ts` honors `BROWSERUSABLE_CHROME_PATH` and self-launches Chromium with a cross-origin OOPIF iframe (`697d4f0`).

## 1.0.0 (`72587bc`, `d5fec9b`, `527437a`, `2506c1d`, `4d37d76`)
- Modular persistent multi-tab CDP backend (`packages/core/src/cdp-interact/`) with OOPIF auto-attach, child `Fetch.enable` SSRF guards, iframe-origin `fill_secret`, single-page `/devtools/page/...` fallback, `backendDOMNodeId` ref resolution, JS dialog auto-dismiss, opt-in cookie summary/import/export, jailed `upload`, gated `evaluate`, sticky `prohibitedDomains`, `GET /api/v1/sessions`, and Node 22 Chromium E2E CI job.
- Node 20/22 remote CDP client with `ws` fallback, `BROWSERUSABLE_CDP_HEADERS`, `BROWSERUSABLE_CDP_INTERCEPT`, `BROWSERUSABLE_ALLOW_INSECURE_CDP`, `BROWSERUSABLE_CDP_CLOSE_REMOTE`, and `[redacted]` URL secret masking.
- Local-first REST API (`/api/v1/*`), 34-tool MCP server (Streamable HTTP, SSE, stdio), JS & Python SDKs, Web Playground, CLI, SQLite/JSON storage, and SSRF-hardened fetcher/browser proxy.
