import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { startPinnedBrowserProxy, type PinnedBrowserProxy } from './browser-proxy.js';
import { isUrlAllowedByPolicy, matchesDomainPattern, type DomainPolicy } from './domains.js';
import { assertSafeUrl, redactUrlSecrets } from './security.js';
import type { ScrapeAction } from './types.js';

export interface BrowserInfo {
  available: boolean;
  kind?: 'playwright' | 'cdp' | 'chrome';
  executablePath?: string;
  cdpUrl?: string;
  playwrightModule?: string;
  note: string;
}

const CANDIDATE_BINARIES = [
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
  'brave-browser',
  'microsoft-edge',
];

const CANDIDATE_PATHS = [
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

let cachedDetection: BrowserInfo | null = null;
let cachedDetectionKey = '';

function findSystemChrome(explicitPath?: string): string | undefined {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath;
  for (const p of CANDIDATE_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  for (const bin of CANDIDATE_BINARIES) {
    try {
      const cmd = process.platform === 'win32' ? 'where' : 'which';
      const out = execFileSync(cmd, [bin], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 })
        .toString()
        .trim()
        .split(/\r?\n/)[0];
      if (out && fs.existsSync(out)) return out;
    } catch {
      // not found
    }
  }
  return undefined;
}

async function tryImportPlaywright(): Promise<{ mod: Record<string, unknown>; name: string } | null> {
  for (const pkg of ['playwright', 'playwright-core']) {
    try {
      // Dynamic import kept indirect so TypeScript doesn't require optional dep
      const mod = (await import(/* @vite-ignore */ pkg)) as Record<string, unknown>;
      if (mod && mod.chromium) return { mod, name: pkg };
    } catch {
      // Optional dependency not installed
    }
  }
  return null;
}

export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

const ALLOWED_CDP_PROTOCOLS = new Set(['ws:', 'wss:', 'http:', 'https:']);

export function isInsecureRemoteCdpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (!ALLOWED_CDP_PROTOCOLS.has(u.protocol)) return true;
    if (isLoopbackHostname(u.hostname)) return false;
    return u.protocol === 'ws:' || u.protocol === 'http:';
  } catch {
    return true;
  }
}

export async function detectBrowser(
  explicitChromePath?: string,
  forceRefresh = false,
  cdpUrl?: string,
  options: { allowInsecureCdp?: boolean } = {}
): Promise<BrowserInfo> {
  const allowInsecure = Boolean(options.allowInsecureCdp);
  const cacheKey = `${explicitChromePath ?? ''}|${cdpUrl ?? ''}|${allowInsecure}`;
  if (cachedDetection && cachedDetectionKey === cacheKey && !forceRefresh) return cachedDetection;

  if (cdpUrl) {
    const safeCdpUrl = redactUrlSecrets(cdpUrl);
    if (isInsecureRemoteCdpUrl(cdpUrl) && !allowInsecure) {
      cachedDetectionKey = cacheKey;
      cachedDetection = {
        available: false,
        kind: 'cdp',
        cdpUrl: safeCdpUrl,
        note: `Refusing insecure remote BROWSERUSABLE_CDP_URL (${safeCdpUrl}). Use wss:// or https://, or set BROWSERUSABLE_ALLOW_INSECURE_CDP=true for a trusted private network.`,
      };
      return cachedDetection;
    }
    cachedDetectionKey = cacheKey;
    cachedDetection = {
      available: true,
      kind: 'cdp',
      cdpUrl: safeCdpUrl,
      note: `Connected to raw CDP browser endpoint at ${safeCdpUrl} (supports scrape + opt-in interact backend: "cdp" / "auto").`,
    };
    return cachedDetection;
  }

  const chromePath = findSystemChrome(explicitChromePath);
  const pw = await tryImportPlaywright();

  if (pw) {
    cachedDetectionKey = cacheKey;
    cachedDetection = {
      available: true,
      kind: 'playwright',
      executablePath: chromePath,
      playwrightModule: pw.name,
      note: chromePath
        ? `Using ${pw.name} with Chromium at ${chromePath}`
        : `Using ${pw.name} managed browser`,
    };
    return cachedDetection;
  }

  if (chromePath) {
    cachedDetectionKey = cacheKey;
    cachedDetection = {
      available: true,
      kind: 'cdp',
      executablePath: chromePath,
      note: `Detected Chrome/Chromium at ${chromePath} — using built-in zero-dep raw CDP client (no Playwright required)!`,
    };
    return cachedDetection;
  }

  cachedDetectionKey = cacheKey;
  cachedDetection = {
    available: false,
    note: 'No local Chrome/Chromium or BROWSERUSABLE_CDP_URL detected. Using fast HTTP + SPA hydration + Indexed AX Virtual DOM engine (zero-dep mode). Install Chrome or set BROWSERUSABLE_CDP_URL to enable raw CDP JS rendering & screenshots.',
  };
  return cachedDetection;
}

export interface BrowserRenderResult {
  html: string;
  url: string;
  statusCode: number;
  screenshotBase64?: string;
  actionsExecuted: string[];
}

export async function renderWithBrowser(options: {
  url: string;
  chromePath?: string;
  timeoutMs?: number;
  waitFor?: number;
  userAgent?: string;
  headers?: Record<string, string>;
  actions?: ScrapeAction[];
  wantScreenshot?: boolean;
  mobile?: boolean;
  allowPrivateNetwork?: boolean;
  domainPolicy?: DomainPolicy;
}): Promise<BrowserRenderResult | null> {
  const pw = await tryImportPlaywright();
  if (!pw) return null;

  const chromePath = findSystemChrome(options.chromePath);
  const chromium = pw.mod.chromium as {
    launch(opts: Record<string, unknown>): Promise<{
      newContext(opts: Record<string, unknown>): Promise<{
        newPage(): Promise<PlaywrightPage>;
        close(): Promise<void>;
      }>;
      close(): Promise<void>;
    }>;
  };

  interface PlaywrightPage {
    route(
      pattern: string,
      handler: (route: {
        request(): { url(): string; resourceType?(): string };
        continue(): Promise<void>;
        abort(reason?: string): Promise<void>;
      }) => Promise<void>
    ): Promise<void>;
    setExtraHTTPHeaders(headers: Record<string, string>): Promise<void>;
    goto(url: string, opts: Record<string, unknown>): Promise<{ status(): number } | null>;
    waitForTimeout(ms: number): Promise<void>;
    click(selector: string, opts?: Record<string, unknown>): Promise<void>;
    fill(selector: string, value: string, opts?: Record<string, unknown>): Promise<void>;
    type(selector: string, text: string, opts?: Record<string, unknown>): Promise<void>;
    press(selector: string, key: string): Promise<void>;
    evaluate<T>(fn: string | ((arg: unknown) => T), arg?: unknown): Promise<T>;
    content(): Promise<string>;
    url(): string;
    screenshot(opts: Record<string, unknown>): Promise<Buffer>;
  }

  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  let pinnedProxy: PinnedBrowserProxy | null = null;
  const actionsExecuted: string[] = [];

  try {
    pinnedProxy = await startPinnedBrowserProxy({
      allowPrivateNetwork: options.allowPrivateNetwork,
      domainPolicy: options.domainPolicy,
      connectTimeoutMs: options.timeoutMs ?? 25_000,
    });
    browser = await chromium.launch({
      headless: true,
      ...(chromePath ? { executablePath: chromePath } : {}),
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
      ],
    });
    const context = await browser.newContext({
      viewport: options.mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      userAgent: options.userAgent,
      ignoreHTTPSErrors: false,
      // Route all HTTP(S) traffic (including loopback via <-loopback>) through the DNS-pinning proxy
      proxy: { server: pinnedProxy.url, bypass: '<-loopback>' },
    });
    const page = await context.newPage();
    const policy = options.domainPolicy;
    const prohibited = policy?.prohibitedDomains?.filter((p) => p.trim().length > 0) ?? [];
    // Intercept every HTTP(S) navigation, redirect, and subrequest before Chromium sends it;
    // combined with the DNS-pinning loopback proxy above, DNS rebinding is prevented as well.
    await page.route('**/*', async (route) => {
      const req = route.request();
      const reqUrl = req.url();
      if (/^https?:/i.test(reqUrl)) {
        try {
          await assertSafeUrl(reqUrl, { allowPrivateNetwork: options.allowPrivateNetwork });
        } catch {
          await route.abort('blockedbyclient');
          return;
        }
        // Always block prohibitedDomains on every resource type; enforce allowedDomains on document navigations
        if (prohibited.length > 0 && prohibited.some((p) => matchesDomainPattern(reqUrl, p, 'prohibit'))) {
          await route.abort('blockedbyclient');
          return;
        }
        const rType = typeof req.resourceType === 'function' ? req.resourceType() : 'document';
        if (policy && rType === 'document' && !isUrlAllowedByPolicy(reqUrl, policy)) {
          await route.abort('blockedbyclient');
          return;
        }
      }
      await route.continue();
    });
    if (options.headers && Object.keys(options.headers).length > 0) {
      await page.setExtraHTTPHeaders(options.headers);
    }
    const response = await page.goto(options.url, {
      waitUntil: 'networkidle',
      timeout: options.timeoutMs ?? 25_000,
    });
    if (options.waitFor && options.waitFor > 0) {
      await page.waitForTimeout(Math.min(options.waitFor, 15_000));
    }

    if (options.actions) {
      for (const action of options.actions) {
        switch (action.type) {
          case 'wait':
            await page.waitForTimeout(Math.min(action.milliseconds ?? 500, 10_000));
            actionsExecuted.push(`wait(${action.milliseconds ?? 500})`);
            break;
          case 'click':
            if (action.selector) {
              await page.click(action.selector, { timeout: 5000 });
              actionsExecuted.push(`click(${action.selector})`);
            }
            break;
          case 'fill':
          case 'write':
            if (action.selector) {
              await page.fill(action.selector, action.text ?? action.value ?? '');
              actionsExecuted.push(`fill(${action.selector})`);
            }
            break;
          case 'press':
            if (action.selector && action.key) {
              await page.press(action.selector, action.key);
              actionsExecuted.push(`press(${action.selector}, ${action.key})`);
            }
            break;
          case 'scroll':
            await page.evaluate(
              action.direction === 'up'
                ? 'window.scrollBy(0, -window.innerHeight)'
                : 'window.scrollBy(0, window.innerHeight)'
            );
            actionsExecuted.push(`scroll(${action.direction ?? 'down'})`);
            break;
          case 'navigate':
            if (action.url) {
              await page.goto(action.url, {
                waitUntil: 'domcontentloaded',
                timeout: options.timeoutMs ?? 20_000,
              });
              actionsExecuted.push(`navigate(${action.url})`);
            }
            break;
          case 'evaluate':
            if (action.script) {
              await page.evaluate(action.script);
              actionsExecuted.push('evaluate(script)');
            }
            break;
        }
      }
    }

    const html = await page.content();
    const finalUrl = page.url();
    const statusCode = response ? response.status() : 200;
    let screenshotBase64: string | undefined;
    if (options.wantScreenshot) {
      const buf = await page.screenshot({ fullPage: false, type: 'png' });
      screenshotBase64 = `data:image/png;base64,${buf.toString('base64')}`;
    }
    await context.close();
    return { html, url: finalUrl, statusCode, screenshotBase64, actionsExecuted };
  } catch (err) {
    if (process.env.BROWSERUSABLE_DEBUG) {
      console.error(`[browserusable:browser] failed for ${options.url}: ${(err as Error).message}`);
    }
    return null;
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch {
        // ignore close failure
      }
    }
    if (pinnedProxy) {
      try {
        await pinnedProxy.close();
      } catch {
        // ignore close failure
      }
    }
  }
}

export function looksLikeJsShell(html: string): boolean {
  const lower = html.toLowerCase();
  const bodyMatch = lower.match(/<body[^>]*>([\s\S]*?)<\/body>/);
  const body = bodyMatch ? bodyMatch[1] : lower;
  const stripped = body
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<style[\s\S]*?<\/style>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const hasSpaRoot = /id=["'](root|app|__next|__nuxt)["']/i.test(html);
  const hasEnableJsMsg = /enable javascript|you need to enable javascript|requires javascript/i.test(
    stripped
  );
  return hasEnableJsMsg || (hasSpaRoot && stripped.length < 180);
}
