# Security Policy

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities. Report suspected issues privately via GitHub Security Advisories for this repository, including reproduction steps, affected commit/version, and impact. We aim to acknowledge reports within 72 hours.

## Security Model & Defaults

BrowserUsable is local-first and ships with strict defaults designed to prevent SSRF, secret leakage, and excessive agency:

- **SSRF protection**: Private/loopback/link-local/metadata IP ranges (including IPv4-mapped IPv6 and trailing-dot hostnames) are blocked by default (`BROWSERUSABLE_ALLOW_PRIVATE_NETWORK=false`). HTTP fetches use pinned DNS resolution (`pinnedNodeFetch`), local Chromium launches route through `startPinnedBrowserProxy` with `--host-resolver-rules`, and remote CDP tabs + OOPIF child iframes enforce live `Fetch.enable` guards.
- **External remote CDP DNS note**: Pre-launched remote browsers cannot retroactively accept `--proxy-server` or `--host-resolver-rules` over CDP. Enforce private-IP egress blocking (`RFC1918`, `127.0.0.0/8`, `169.254.169.254`, `::1`, `fc00::/7`) at the Docker/VPC/firewall layer for self-hosted remote Chromium.
- **Secret isolation**:
  - `fill_secret` checks frame-local origin stability against the target frame (main page or OOPIF) and resolves credentials strictly via `resolveScopedSecret()`.
  - `redactSecrets()` and `redactUrlSecrets()` mask URL userinfo, WS query values, sensitive HTTP(S) query parameters, snapshot fields (`el.name`, `el.options`, `forms[].fields[]`, `title`, `href`), `actionsExecuted`, `actionLog`, and persisted session metadata.
  - Password `<input type="password">` values are masked strictly as `[masked]` in snapshots and action traces.
- **Default-off dangerous capabilities**:
  - `BROWSERUSABLE_ALLOW_CDP_EVAL=false` — arbitrary JS `evaluate` is off by default and permanently blocked on sessions that received `fill_secret` or password input.
  - `BROWSERUSABLE_ALLOW_COOKIE_EXPORT=false` — cookie value export is off by default (`cookieAction: "summary"` returns metadata only).
  - `BROWSERUSABLE_ALLOW_LOCAL_FILES=false` — local file parsing and CDP `upload` are off by default and jailed inside `BROWSERUSABLE_FILE_ROOT` via `fs.realpathSync()`.
  - `BROWSERUSABLE_ALLOW_INSECURE_CDP=false` — non-loopback `ws://` / `http://` CDP endpoints are refused unless explicitly opted in.
  - `BROWSERUSABLE_CDP_CLOSE_REMOTE=false` — teardown detaches cleanly without killing externally owned browsers.
- **Resource bounds & network hosting**:
  - Concurrent CDP sessions (`BROWSERUSABLE_MAX_CDP_SESSIONS=4`) and tabs per session (`BROWSERUSABLE_MAX_CDP_TABS=8`) are capped (HTTP `429` when exceeded).
  - Set `BROWSERUSABLE_API_KEY` and `BROWSERUSABLE_RATE_LIMIT_PER_MINUTE` before binding beyond loopback (`startApiServer()` logs a startup warning when binding non-loopback without an API key).
- **Cookies**: HTTP Virtual DOM cookie jar is backed by `tough-cookie` with `rejectPublicSuffixes: true` and RFC 6265 domain/path/secure/expiry enforcement.
- **Prompt-injection boundary**: `@browserusable/mcp` exports `wrapUntrustedContent()` to frame scraped external web content as untrusted data for downstream LLM agents.
- **Dependencies**: Production dependency tree is maintained at `0` known `npm audit --omit=dev` vulnerabilities.
