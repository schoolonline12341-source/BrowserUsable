import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startPinnedBrowserProxy, type PinnedBrowserProxy } from './browser-proxy.js';
import { isUrlAllowedByPolicy, matchesDomainPattern, type DomainPolicy } from './domains.js';
import { assertSafeUrl, redactUrlSecrets } from './security.js';

/**
 * Zero-dependency raw Chrome DevTools Protocol (CDP) client built on Node 22's
 * native WebSocket for direct headless Chromium control.
 *
 * Works with any local Chrome/Chromium/Edge/Brave binary OR any remote CDP
 * endpoint (e.g. BROWSERUSABLE_CDP_URL=http://127.0.0.1:9222) without requiring
 * Playwright to be installed.
 */

interface PendingCommand {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface CdpAXNode {
  nodeId: string;
  role?: { value?: string };
  name?: { value?: string };
  description?: { value?: string };
  value?: { value?: string };
  ignored?: boolean;
  backendDOMNodeId?: number;
}

export class RawCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, PendingCommand>();
  private eventListeners = new Map<string, Array<(params: Record<string, unknown>) => void>>();
  private closed = false;
  private proc: ChildProcess | null = null;
  private userDataDir: string | null = null;

  private constructor(ws: WebSocket, proc: ChildProcess | null = null, userDataDir: string | null = null) {
    this.ws = ws;
    this.proc = proc;
    this.userDataDir = userDataDir;

    this.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          result?: Record<string, unknown>;
          error?: { message?: string };
        };
        if (typeof msg.id === 'number') {
          const p = this.pending.get(msg.id);
          if (p) {
            clearTimeout(p.timer);
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(`CDP error: ${msg.error.message ?? 'unknown'}`));
            else p.resolve(msg.result ?? {});
          }
        } else if (typeof msg.method === 'string') {
          const listeners = this.eventListeners.get(msg.method);
          if (listeners) {
            const params = msg.params ?? {};
            for (const fn of listeners) fn(params);
          }
        }
      } catch {
        // ignore malformed event
      }
    });

    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('CDP connection closed'));
      }
      this.pending.clear();
    });
  }

  static async connect(
    wsUrl: string,
    timeoutMs = 10_000,
    proc: ChildProcess | null = null,
    userDataDir: string | null = null
  ): Promise<RawCdpClient> {
    if (typeof WebSocket === 'undefined') {
      throw new Error(
        'Global WebSocket not available (requires Node.js >= 22, or NODE_OPTIONS=--experimental-websocket on Node 20.10+)'
      );
    }
    const safeWsUrl = redactUrlSecrets(wsUrl);
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`CDP WebSocket connect timeout (${timeoutMs}ms) for ${safeWsUrl}`));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket failed to connect to ${safeWsUrl}`));
      });
    });
    return new RawCdpClient(ws, proc, userDataDir);
  }

  /** Connects to a CDP HTTP base URL (e.g. http://127.0.0.1:9222) or direct ws:// / wss:// URL */
  static async connectFromEndpoint(endpoint: string, timeoutMs = 10_000): Promise<RawCdpClient> {
    if (endpoint.startsWith('ws://') || endpoint.startsWith('wss://')) {
      return RawCdpClient.connect(endpoint, timeoutMs);
    }
    const base = endpoint.replace(/\/$/, '');
    const parsedBase = new URL(base);
    const isLoopbackHost = (h: string) =>
      ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(h.toLowerCase());
    const ensureReachableWs = (wsUrl: string) => {
      const parsedWs = new URL(wsUrl);
      if (!isLoopbackHost(parsedBase.hostname) && isLoopbackHost(parsedWs.hostname)) {
        throw new Error(
          `Remote CDP /json/list returned unreachable loopback webSocketDebuggerUrl (${redactUrlSecrets(wsUrl)}). Configure your reverse proxy to rewrite webSocketDebuggerUrl and Host, or pass a direct wss:// session endpoint.`
        );
      }
      return wsUrl;
    };

    const listRes = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!listRes.ok) throw new Error(`CDP /json/list returned HTTP ${listRes.status}`);
    const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
    const pageTarget =
      targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ??
      targets.find((t) => t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) {
      const newRes = await fetch(`${base}/json/new?about:blank`, {
        method: 'PUT',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const created = (await newRes.json()) as { webSocketDebuggerUrl?: string };
      if (!created.webSocketDebuggerUrl) throw new Error('No debuggable CDP page target found');
      return RawCdpClient.connect(ensureReachableWs(created.webSocketDebuggerUrl), timeoutMs);
    }
    return RawCdpClient.connect(ensureReachableWs(pageTarget.webSocketDebuggerUrl), timeoutMs);
  }

  /** Launches a fresh headless Chrome/Chromium process directly with --remote-debugging-port=0 */
  static async launchLocalChrome(
    executablePath: string,
    timeoutMs = 15_000,
    proxyUrl?: string
  ): Promise<RawCdpClient> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-chrome-'));
    const args = [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      ...(proxyUrl
        ? [
            `--proxy-server=${proxyUrl}`,
            '--proxy-bypass-list=<-loopback>',
            '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
          ]
        : []),
      'about:blank',
    ];
    const proc = spawn(executablePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });

    const cleanupOnError = () => {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    };

    try {
      const wsUrl = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Chrome did not expose DevTools WebSocket within ${timeoutMs}ms`));
        }, timeoutMs);
        let stderrBuf = '';
        proc.stderr?.on('data', (chunk) => {
          stderrBuf += String(chunk);
          const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (match) {
            clearTimeout(timer);
            resolve(match[1]);
          }
        });
        proc.on('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Chrome exited early with code ${code}: ${stderrBuf.slice(-300)}`));
        });
      });

      // Attach to a page target rather than browser root
      const parsed = new URL(wsUrl);
      const httpBase = `http://${parsed.hostname}:${parsed.port}`;
      const listRes = await fetch(`${httpBase}/json/list`, { signal: AbortSignal.timeout(5000) });
      const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
      const pageWs =
        targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? wsUrl;
      return await RawCdpClient.connect(pageWs, timeoutMs, proc, userDataDir);
    } catch (err) {
      cleanupOnError();
      throw err;
    }
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000
  ): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error('CDP client is closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method: string, listener: (params: Record<string, unknown>) => void): void {
    const arr = this.eventListeners.get(method) ?? [];
    arr.push(listener);
    this.eventListeners.set(method, arr);
  }

  /**
   * Enables CDP Fetch interception to block SSRF redirects/subrequests and domain-policy violations
   * before Chrome sends them. Locally launched Chrome also routes through startPinnedBrowserProxy
   * for DNS pinning; pre-launched remote CDP endpoints (BROWSERUSABLE_CDP_URL) still resolve DNS
   * internally inside the remote browser.
   */
  async enableSsrfGuard(allowPrivateNetwork = false, domainPolicy?: DomainPolicy): Promise<void> {
    const prohibited = domainPolicy?.prohibitedDomains?.filter((p) => p.trim().length > 0) ?? [];
    this.on('Fetch.requestPaused', (params) => {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const req = params.request as { url?: string } | undefined;
      const resourceType = typeof params.resourceType === 'string' ? params.resourceType : 'Document';
      const url = req?.url ?? '';
      if (!requestId) return;
      if (!/^https?:/i.test(url)) {
        void this.send('Fetch.continueRequest', { requestId }).catch(() => undefined);
        return;
      }
      const blockedByProhibit =
        prohibited.length > 0 && prohibited.some((p) => matchesDomainPattern(url, p, 'prohibit'));
      const blockedByAllow =
        domainPolicy !== undefined && resourceType === 'Document' && !isUrlAllowedByPolicy(url, domainPolicy);
      if (blockedByProhibit || blockedByAllow) {
        void this.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(
          () => undefined
        );
        return;
      }
      void assertSafeUrl(url, { allowPrivateNetwork })
        .then(() => this.send('Fetch.continueRequest', { requestId }))
        .catch(() => this.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }))
        .catch(() => undefined);
    });
    await this.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  }

  async enableDefaults(): Promise<void> {
    await Promise.allSettled([
      this.send('Page.enable'),
      this.send('Runtime.enable'),
      this.send('Accessibility.enable'),
    ]);
  }

  async navigate(url: string, waitMs = 600): Promise<void> {
    const prevHref = await this.evaluate<string>('location.href').catch(() => 'about:blank');
    await this.send('Page.navigate', { url });
    // Wait for navigation to commit past previous URL (e.g. about:blank) and finish loading
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      try {
        const state = await this.evaluate<{ href: string; ready: string }>(
          '({ href: location.href, ready: document.readyState })'
        );
        const committed = state.href !== prevHref || url.startsWith('about:') || url === prevHref;
        if (committed && (state.ready === 'complete' || state.ready === 'interactive')) break;
      } catch {
        // execution context resets during navigation
      }
    }
    if (waitMs > 0) await new Promise((r) => setTimeout(r, Math.min(waitMs, 10_000)));
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    const resultObj = res.result as { value?: T } | undefined;
    return resultObj?.value as T;
  }

  async getContent(): Promise<{ html: string; url: string; title: string }> {
    const data = await this.evaluate<{ html: string; url: string; title: string }>(
      '({ html: document.documentElement.outerHTML, url: location.href, title: document.title })'
    );
    return data ?? { html: '', url: '', title: '' };
  }

  async getAXTree(): Promise<CdpAXNode[]> {
    const res = await this.send('Accessibility.getFullAXTree');
    return (res.nodes as CdpAXNode[] | undefined) ?? [];
  }

  async screenshotPngBase64(): Promise<string> {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    const data = String(res.data ?? '');
    return `data:image/png;base64,${data}`;
  }

  async close(): Promise<void> {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    if (this.proc) {
      try {
        this.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.proc = null;
    }
    if (this.userDataDir) {
      try {
        fs.rmSync(this.userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      this.userDataDir = null;
    }
  }
}

export async function renderWithRawCdp(options: {
  url: string;
  cdpUrl?: string;
  executablePath?: string;
  waitFor?: number;
  wantScreenshot?: boolean;
  allowPrivateNetwork?: boolean;
  domainPolicy?: DomainPolicy;
  interceptRemote?: boolean;
  onError?: (reason: string) => void;
}): Promise<{ html: string; url: string; statusCode: number; screenshotBase64?: string } | null> {
  let client: RawCdpClient | null = null;
  let pinnedProxy: PinnedBrowserProxy | null = null;
  try {
    if (options.cdpUrl) {
      // External pre-launched browser: cannot retroactively inject --proxy-server, guarded via Fetch.requestPaused
      client = await RawCdpClient.connectFromEndpoint(options.cdpUrl);
    } else if (options.executablePath) {
      pinnedProxy = await startPinnedBrowserProxy({
        allowPrivateNetwork: options.allowPrivateNetwork,
        domainPolicy: options.domainPolicy,
      });
      client = await RawCdpClient.launchLocalChrome(options.executablePath, 15_000, pinnedProxy.url);
    } else {
      return null;
    }
    await client.enableDefaults();
    const shouldIntercept = options.cdpUrl
      ? (options.interceptRemote ?? process.env.BROWSERUSABLE_CDP_INTERCEPT !== 'false')
      : true;
    if (shouldIntercept) {
      await client.enableSsrfGuard(options.allowPrivateNetwork, options.domainPolicy);
    }
    await client.navigate(options.url, options.waitFor ?? 400);
    const { html, url } = await client.getContent();
    const screenshotBase64 = options.wantScreenshot ? await client.screenshotPngBase64() : undefined;
    return { html, url: url || options.url, statusCode: 200, screenshotBase64 };
  } catch (err) {
    const safeMsg = redactUrlSecrets((err as Error).message);
    options.onError?.(safeMsg);
    if (process.env.BROWSERUSABLE_DEBUG) {
      console.error(`[browserusable:cdp] failed for ${options.url}: ${safeMsg}`);
    }
    return null;
  } finally {
    // Note: closing the WebSocket client does not terminate billed remote cloud sessions;
    // stop those via the provider's REST stop API or session TTL.
    if (client) await client.close();
    if (pinnedProxy) {
      try {
        await pinnedProxy.close();
      } catch {
        // ignore close failure
      }
    }
  }
}
