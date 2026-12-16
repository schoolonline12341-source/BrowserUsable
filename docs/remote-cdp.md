# Remote CDP Setup Guide

BrowserUsable's raw CDP client (`packages/core/src/cdp.ts`) works on **both Node 20 and Node 22+**:

- **Node 22+**: uses native global `WebSocket` automatically (falls back to `ws` when `BROWSERUSABLE_CDP_HEADERS` is set, since standard `WebSocket` does not accept custom handshake headers).
- **Node 20**: falls back automatically to the `ws` dependency bundled with `@browserusable/core`.

> **Scope note**: `BROWSERUSABLE_CDP_URL` supports both **read-only `scrape`** (JS-rendered HTML and screenshots) and **persistent interactive CDP sessions** (`backend: "cdp"` or `backend: "auto"` on `InteractService`, REST `/api/v1/session`, MCP `browserusable_interact`, and the Web Playground selector). Use `backend: "auto"` / `"cdp"` for dynamic JavaScript web apps (React/Next/Vue, SSO, Stripe/OOPIFs); reserve the default zero-dep `backend: "virtual-dom"` for fast static HTML/form workflows. `GET /api/v1/doctor` reports `interactBackend: "cdp+http-virtual-dom"` when a valid CDP endpoint is configured (otherwise `"http-virtual-dom"`).

## Interactive CDP Sessions (`backend: "cdp"` / `"auto"`)

- **One persistent WebSocket per session**: serialized via a per-session async mutex so concurrent actions never scramble element refs (`data-bu-ref`).
- **Multi-tab support**: `tabAction: "new" | "switch" | "close" | "list"` maps 1:1 to `Target.createTarget`, `Target.attachToTarget({ flatten: true })`, and `Target.closeTarget`, with per-tab `Fetch.enable` SSRF/domain-policy interception respecting `BROWSERUSABLE_CDP_INTERCEPT`.
- **Real DOM & input dispatch**: snapshots visible interactive elements across document + open Shadow DOM (masking password values strictly as `[masked]`), dispatches `Input.dispatchMouseEvent`, `Input.insertText`, `Input.dispatchKeyEvent`, `Page.getNavigationHistory`, and `Page.captureScreenshot`.
- **Cross-origin iframes (OOPIFs)**: `Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: false, flatten: true })` automatically enables `Runtime`/`DOM`/`Network` and per-child `Fetch.enable` SSRF/domain-policy guards on attached iframe targets, merges their elements into the tab's unified integer `refMap`, dispatches clicks/typing directly to the iframe's flattened `sessionId`, and checks `fill_secret` origin stability + domain policy against the **iframe's own live `location.href`**.
- **Single-page `/devtools/page/...` fallback**: when connected to a page-scoped WebSocket (or when `Target.createTarget` is unsupported), BrowserUsable attaches in single-tab mode (`owned: false`), refuses `tabAction: "new"` with HTTP `400`, and calls `Fetch.disable` on teardown without closing the externally owned tab.
- **Anti-ref-spoofing, downloads & smart SPA settle**: prefers `backendDOMNodeId` (`DOM.describeNode` / `DOM.resolveNode` / `DOM.scrollIntoViewIfNeeded`) so sites cannot forge `data-bu-ref`, auto-dismisses JS dialogs (`Page.javascriptDialogOpening` → `warnings`), tracks downloads into a jailed per-session temp dir (`Browser.setDownloadBehavior` → `downloadedFiles`), and waits for `Network.loadingFinished` / `Page.frameStoppedLoading` idle settle (150ms quiet window, max 2.5s) after navigation/click/submit/Enter/history navigation.
- **Opt-in remote cookies & jailed file upload**: `cookieAction: "summary"` returns cookie metadata only (never values); `"import"` filters against `session.policy` before `Storage.setCookies`; `"export"` requires **both** `BROWSERUSABLE_ALLOW_COOKIE_EXPORT=true` and `includeCookieValues: true`. `action.type: "upload"` uses `DOM.setFileInputFiles` gated by `BROWSERUSABLE_ALLOW_LOCAL_FILES=true` and jailed inside `allowedFileRoot` via `realpathSync`.
- **Observability**: `GET /api/v1/sessions` returns redacted summaries of active CDP sessions (`sessionId`, `mode`, `singlePageMode`, `tabCount`, `activeUrl`, `lastActiveAt`, `expiresInMs`), and `GET /api/v1/doctor` includes `activeCdpSessions` / `maxCdpSessions`.
- **Secret safety**: `fill_secret` checks origin stability since the last snapshot, resolves strictly via `resolveScopedSecret()` against live `location.href`, and sends plaintext only via `Input.insertText` (never persisted or written to `actionLog` or snapshots). `evaluate` is **disabled by default** (`BROWSERUSABLE_ALLOW_CDP_EVAL=false`) and permanently blocked on any session that has received `fill_secret` or password input.
- **Resource & policy bounds**: concurrent CDP sessions and tabs per session are capped (`BROWSERUSABLE_MAX_CDP_SESSIONS=4`, `BROWSERUSABLE_MAX_CDP_TABS=8`; REST returns HTTP `429` when exceeded). Session `prohibitedDomains` are sticky across follow-up calls, and `Fetch.requestPaused` reads live `domainPolicy` dynamically on every request.
- **External DNS pinning deployment note**: pre-launched remote Chrome cannot retroactively receive `--proxy-server` / `--host-resolver-rules` over CDP. For self-hosted remote Chrome, enforce private-IP egress blocks at the browser launcher (`startPinnedBrowserProxy`) or Docker/Kubernetes network level (`NetworkPolicy` / `iptables` / Squid blocking RFC1918 + `169.254.169.254`). Do **not** intercept CDP requests with Node's `fetch()` — that breaks TLS fingerprints, cookies, HTTP/2, and CORS semantics.

---

## Safe Installation (No Unpinned `curl | bash`)

Always clone from the repository and install with `npm ci` (or pin a specific commit SHA):

```bash
node -v   # >= 20 supported; >= 22 recommended for built-in node:sqlite
git clone https://github.com/schoolonline12341-source/BrowserUsable.git
cd BrowserUsable
# Optional: pin to a reviewed commit SHA
# git checkout <commit-sha>
npm ci
npm run build
```

---

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `BROWSERUSABLE_CDP_URL` | unset | Direct `wss://` session URL or `https://` HTTP CDP base URL (`ws://`/`http://` allowed on loopback only) |
| `BROWSERUSABLE_CDP_HEADERS` | unset | Extra auth headers for `/json/list`, `/json/new`, and WebSocket upgrades (JSON object or comma-separated `Key:Value` pairs) |
| `BROWSERUSABLE_CDP_INTERCEPT` | `all` | `all` (full SSRF + domain policy via `Fetch.enable`), `document` (`Document` navigations only — cuts remote WS latency), or `off` (explicit operator opt-out) |
| `BROWSERUSABLE_ALLOW_INSECURE_CDP` | `false` | Allow non-loopback `ws://` or `http://` CDP URLs (trusted private networks only) |
| `BROWSERUSABLE_CDP_CLOSE_REMOTE` | `false` | Send `Browser.close` on disconnect; leave `false` to detach cleanly without killing externally owned browsers |
| `BROWSERUSABLE_CDP_STOP_URL` | unset | Optional HTTP POST teardown hook (supports `{sessionId}` placeholder) to release billed cloud browser sessions on `deleteSession()` |
| `BROWSERUSABLE_ALLOW_CDP_EVAL` | `false` | Allow `action.type: "evaluate"` on CDP sessions (still blocked on any session that received `fill_secret` or password input) |
| `BROWSERUSABLE_ALLOW_COOKIE_EXPORT` | `false` | Allow `cookieAction: "export"` with `includeCookieValues: true` (metadata-only `"summary"` is always allowed) |
| `BROWSERUSABLE_MAX_CDP_SESSIONS` | `4` | Maximum concurrent persistent CDP sessions (`429` via REST when exceeded) |
| `BROWSERUSABLE_MAX_CDP_TABS` | `8` | Maximum open tabs per persistent CDP session (`429` via REST when exceeded) |
| `BROWSERUSABLE_RATE_LIMIT_PER_MINUTE` | `0` | Optional per-API-key/IP sliding-window rate limit for `/api/v1/*` and `/mcp` (`0` = unlimited) |

Secret redaction: `redactUrlSecrets()` masks URL userinfo (`[redacted]@`), sensitive query parameters on HTTP(S), and **all** query values on `ws://`/`wss://` URLs across `detectBrowser().note`, `GET /api/v1/doctor`, the Web Playground `UsageView`, scrape warnings, and CDP error messages.

---

## Option 1: Cloud CDP Provider (`wss://` Session URL)

```bash
export BROWSERUSABLE_CDP_URL="wss://provider.example/connect?token=<session-token>"
export BROWSERUSABLE_CDP_INTERCEPT="document"   # optional: reduce remote WS round-trips
npm start
```

- Browser-root URLs (`/devtools/browser...`) automatically create a page target via `Target.createTarget` and attach with `flatten: true`, then detach and close only that created target on teardown.
- **Billing note**: closing the WebSocket client does **not** terminate billed cloud browser sessions unless `BROWSERUSABLE_CDP_CLOSE_REMOTE=true` (and supported by the provider). Always stop cloud sessions via the provider's REST stop API or configure a session TTL.

---

## Option 2: Authenticated Tunnel to Local Chrome

Never expose an unauthenticated CDP port publicly. Use an authenticated tunnel or reverse proxy and launch Chrome 136+ with a **fresh `--user-data-dir`** (default profiles ignore `--remote-debugging-port`):

```bash
# 1. Start Chrome with a dedicated profile directory
google-chrome \
  --headless=new \
  --remote-debugging-port=9222 \
  --user-data-dir=/tmp/bu-chrome-profile
```

### Cloudflare Tunnel (`cloudflared`)

Rewrite the `Host` header to `127.0.0.1:9222` (Chrome rejects non-loopback `Host` headers on `/json/list`) and enforce Cloudflare Access / service token authentication:

```yaml
# ~/.cloudflared/config.yml
ingress:
  - hostname: cdp.example.com
    service: http://127.0.0.1:9222
    originRequest:
      httpHostHeader: 127.0.0.1:9222
  - service: http_status:404
```

### ngrok

```bash
ngrok http 127.0.0.1:9222 --host-header="127.0.0.1:9222" --basic-auth="user:strong-random-password"
```

### Connect BrowserUsable

```bash
export BROWSERUSABLE_CDP_URL="https://cdp.example.com"
export BROWSERUSABLE_CDP_HEADERS='{"Authorization":"Bearer <proxy-token>"}'
# or comma-separated:
# export BROWSERUSABLE_CDP_HEADERS="CF-Access-Client-Id:<id>,CF-Access-Client-Secret:<secret>"
npm start
```

BrowserUsable automatically:
1. Rewrites loopback `webSocketDebuggerUrl` values from `/json/list` or `/json/new` (`ws://127.0.0.1:9222/devtools/page/...`) to match your endpoint's scheme (`wss:`), host, and port.
2. Falls back to `wss://<host>/devtools/browser` if `/json/list` returns `404` or empty (e.g., Chrome 136+ `chrome://inspect/#remote-debugging`).
3. Surfaces any CDP connection failure in `result.warnings` / `result.metadata.warnings` instead of falling back silently.

---

## Security Guardrails

- Non-loopback `ws://` and `http://` endpoints are refused unless `BROWSERUSABLE_ALLOW_INSECURE_CDP=true`.
- Local Chromium launches still route through `startPinnedBrowserProxy` with `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1`; external pre-launched browsers resolve DNS internally and rely on `Fetch.enable` (`BROWSERUSABLE_CDP_INTERCEPT=all` or `document`).
- Installed packages and background processes persist only inside the active runtime environment/sandbox.
