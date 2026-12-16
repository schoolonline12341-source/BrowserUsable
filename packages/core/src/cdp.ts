import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isInsecureRemoteCdpUrl, isLoopbackHostname } from './browser.js';
import { startPinnedBrowserProxy, type PinnedBrowserProxy } from './browser-proxy.js';
import { isUrlAllowedByPolicy, matchesDomainPattern, type DomainPolicy } from './domains.js';
import { assertSafeUrl, redactUrlSecrets } from './security.js';
import type { CdpInterceptMode } from './types.js';

/**
 * Raw Chrome DevTools Protocol (CDP) client supporting Node 22+ native WebSocket
 * and automatic `ws` fallback on Node 20 (or whenever custom handshake headers
 * are passed via BROWSERUSABLE_CDP_HEADERS).
 *
 * Works with any local Chrome/Chromium/Edge/Brave binary OR any remote CDP
 * endpoint (e.g. wss://provider.example/connect?token=... or an authenticated
 * tunneled http/https Chrome endpoint) without requiring Playwright.
 */

interface CdpSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (ev: { data?: unknown }) => void): void;
}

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

export interface CdpConnectOptions {
  headers?: Record<string, string>;
  allowInsecure?: boolean;
  isRemote?: boolean;
  closeRemote?: boolean;
  /** When false, leave browser-root WS at the browser target so callers manage their own multi-tab targets. */
  autoCreateTarget?: boolean;
}

async function openCdpSocket(wsUrl: string, headers?: Record<string, string>): Promise<CdpSocketLike> {
  const hasHeaders = Boolean(headers && Object.keys(headers).length > 0);
  if (!hasHeaders && typeof globalThis.WebSocket === 'function') {
    return new globalThis.WebSocket(wsUrl) as unknown as CdpSocketLike;
  }
  // Node 20 fallback (or custom handshake headers, which standard WebSocket API does not support)
  const mod = await import('ws');
  const WsCtor = (mod.default ?? mod.WebSocket) as unknown as new (
    url: string,
    opts?: { headers?: Record<string, string> }
  ) => CdpSocketLike;
  return new WsCtor(wsUrl, hasHeaders ? { headers } : undefined);
}

export class RawCdpClient {
  private ws: CdpSocketLike;
  private nextId = 1;
  private pending = new Map<number, PendingCommand>();
  private eventListeners = new Map<string, Array<(params: Record<string, unknown>) => void>>();
  private sessionListeners = new Map<string, Map<string, Array<(params: Record<string, unknown>) => void>>>();
  private closed = false;
  private proc: ChildProcess | null = null;
  private userDataDir: string | null = null;
  private sessionId: string | null = null;
  private createdTargetId: string | null = null;
  private browserRoot = false;
  private isRemote = false;
  private closeRemote = false;

  private constructor(
    ws: CdpSocketLike,
    proc: ChildProcess | null = null,
    userDataDir: string | null = null,
    isRemote = false,
    closeRemote = false
  ) {
    this.ws = ws;
    this.proc = proc;
    this.userDataDir = userDataDir;
    this.isRemote = isRemote;
    this.closeRemote = closeRemote;

    this.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          sessionId?: string;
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
          const params = msg.params ?? {};
          if (msg.sessionId) {
            const perSession = this.sessionListeners.get(msg.sessionId)?.get(msg.method);
            if (perSession) {
              for (const fn of [...perSession]) fn(params);
            }
          }
          if (msg.sessionId && msg.sessionId !== this.sessionId) return;
          const listeners = this.eventListeners.get(msg.method);
          if (listeners) {
            for (const fn of [...listeners]) fn(params);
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

  /** Allows only ws:/wss:/http:/https:, and rejects non-loopback ws:// or http:// unless allowInsecure is true. */
  static assertSecureEndpoint(endpoint: string, allowInsecure = false): void {
    let parsed: URL;
    try {
      parsed = new URL(endpoint);
    } catch {
      throw new Error(`Invalid CDP endpoint URL (${redactUrlSecrets(endpoint)})`);
    }
    if (!['ws:', 'wss:', 'http:', 'https:'].includes(parsed.protocol)) {
      throw new Error(
        `Unsupported CDP endpoint protocol "${parsed.protocol}" (${redactUrlSecrets(endpoint)}). Use wss://, https://, ws://, or http://.`
      );
    }
    if (!allowInsecure && isInsecureRemoteCdpUrl(endpoint)) {
      throw new Error(
        `Refusing insecure remote CDP endpoint (${redactUrlSecrets(endpoint)}). Use wss:// or https://, or set BROWSERUSABLE_ALLOW_INSECURE_CDP=true for a trusted private network.`
      );
    }
  }

  /** Rewrites loopback webSocketDebuggerUrl values returned by tunneled /json/list to match the public endpoint. */
  static rewriteLoopbackWsUrl(wsUrl: string, baseEndpoint: URL): string {
    try {
      const parsedWs = new URL(wsUrl);
      if (!isLoopbackHostname(baseEndpoint.hostname) && isLoopbackHostname(parsedWs.hostname)) {
        parsedWs.protocol = baseEndpoint.protocol === 'https:' ? 'wss:' : 'ws:';
        // Assign hostname and port separately so WHATWG URL clears any old loopback port (e.g. :9222)
        parsedWs.hostname = baseEndpoint.hostname;
        parsedWs.port = baseEndpoint.port;
        return parsedWs.toString();
      }
      return wsUrl;
    } catch {
      return wsUrl;
    }
  }

  static async connect(
    wsUrl: string,
    timeoutMs = 10_000,
    proc: ChildProcess | null = null,
    userDataDir: string | null = null,
    options: CdpConnectOptions = {}
  ): Promise<RawCdpClient> {
    RawCdpClient.assertSecureEndpoint(wsUrl, options.allowInsecure);
    const safeWsUrl = redactUrlSecrets(wsUrl);
    const ws = await openCdpSocket(wsUrl, options.headers);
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

    const isRemote =
      options.isRemote ??
      (() => {
        try {
          return !isLoopbackHostname(new URL(wsUrl).hostname);
        } catch {
          return false;
        }
      })();
    const client = new RawCdpClient(ws, proc, userDataDir, isRemote, Boolean(options.closeRemote));

    // If attached to a browser-root WebSocket (/devtools/browser...), create and flatten-attach a page target
    let pathname: string;
    try {
      pathname = new URL(wsUrl).pathname;
    } catch {
      pathname = '';
    }
    if (pathname.includes('/devtools/browser')) {
      client.browserRoot = true;
      if (options.autoCreateTarget !== false) {
        try {
          const targetId = await client.createTarget('about:blank', timeoutMs);
          if (targetId) {
            client.createdTargetId = targetId;
            client.sessionId = await client.attachTarget(targetId, timeoutMs);
          }
        } catch (err) {
          await client.close();
          throw err;
        }
      }
    }
    return client;
  }

  isBrowserRoot(): boolean {
    return this.browserRoot;
  }

  getDefaultSessionId(): string | null {
    return this.sessionId;
  }

  getIsClosed(): boolean {
    return this.closed;
  }

  /** Connects to a CDP HTTP(S) base URL or direct ws:// / wss:// URL */
  static async connectFromEndpoint(
    endpoint: string,
    timeoutMs = 10_000,
    options: CdpConnectOptions = {}
  ): Promise<RawCdpClient> {
    RawCdpClient.assertSecureEndpoint(endpoint, options.allowInsecure);
    if (endpoint.startsWith('ws://') || endpoint.startsWith('wss://')) {
      return RawCdpClient.connect(endpoint, timeoutMs, null, null, options);
    }

    const base = endpoint.replace(/\/$/, '');
    const parsedBase = new URL(endpoint);
    const wsScheme = parsedBase.protocol === 'https:' ? 'wss:' : 'ws:';
    const basePath = parsedBase.pathname.replace(/\/+$/, '');
    const browserFallbackUrl = `${wsScheme}//${parsedBase.host}${basePath}/devtools/browser${parsedBase.search}`;
    const isRemote = !isLoopbackHostname(parsedBase.hostname);
    const connectOpts: CdpConnectOptions = { ...options, isRemote };
    const fetchHeaders = options.headers;

    const listRes = await fetch(`${base}/json/list`, {
      headers: fetchHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (listRes.status === 404) {
      // Chrome 136+ chrome://inspect/#remote-debugging omits /json/list; try browser-root WS directly
      return RawCdpClient.connect(browserFallbackUrl, timeoutMs, null, null, connectOpts);
    }
    if (!listRes.ok) {
      throw new Error(`CDP /json/list returned HTTP ${listRes.status} for ${redactUrlSecrets(base)}`);
    }

    const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
    const pageTarget =
      targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ??
      targets.find((t) => t.webSocketDebuggerUrl);
    if (pageTarget?.webSocketDebuggerUrl) {
      const targetWs = RawCdpClient.rewriteLoopbackWsUrl(pageTarget.webSocketDebuggerUrl, parsedBase);
      return RawCdpClient.connect(targetWs, timeoutMs, null, null, connectOpts);
    }

    // Empty target list — try /json/new, otherwise fall back to browser-root WS
    const newRes = await fetch(`${base}/json/new?about:blank`, {
      method: 'PUT',
      headers: fetchHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    }).catch(() => null);
    if (newRes && newRes.ok) {
      const created = (await newRes.json()) as { webSocketDebuggerUrl?: string };
      if (created.webSocketDebuggerUrl) {
        const targetWs = RawCdpClient.rewriteLoopbackWsUrl(created.webSocketDebuggerUrl, parsedBase);
        return RawCdpClient.connect(targetWs, timeoutMs, null, null, connectOpts);
      }
    }
    return RawCdpClient.connect(browserFallbackUrl, timeoutMs, null, null, connectOpts);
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

      const parsed = new URL(wsUrl);
      const httpBase = `http://${parsed.hostname}:${parsed.port}`;
      const listRes = await fetch(`${httpBase}/json/list`, { signal: AbortSignal.timeout(5000) });
      const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
      const pageWs =
        targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? wsUrl;
      return await RawCdpClient.connect(pageWs, timeoutMs, proc, userDataDir, { isRemote: false });
    } catch (err) {
      cleanupOnError();
      throw err;
    }
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000,
    sessionIdOverride: string | boolean = true
  ): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error('CDP client is closed'));
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (typeof sessionIdOverride === 'string') {
      payload.sessionId = sessionIdOverride;
    } else if (sessionIdOverride && this.sessionId) {
      payload.sessionId = this.sessionId;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify(payload));
    });
  }

  on(method: string, listener: (params: Record<string, unknown>) => void): () => void {
    const arr = this.eventListeners.get(method) ?? [];
    arr.push(listener);
    this.eventListeners.set(method, arr);
    return () => {
      const cur = this.eventListeners.get(method);
      if (!cur) return;
      const idx = cur.indexOf(listener);
      if (idx !== -1) cur.splice(idx, 1);
    };
  }

  onSession(
    sessionId: string,
    method: string,
    listener: (params: Record<string, unknown>) => void
  ): () => void {
    let byMethod = this.sessionListeners.get(sessionId);
    if (!byMethod) {
      byMethod = new Map();
      this.sessionListeners.set(sessionId, byMethod);
    }
    const arr = byMethod.get(method) ?? [];
    arr.push(listener);
    byMethod.set(method, arr);
    return () => {
      const cur = byMethod?.get(method);
      if (!cur) return;
      const idx = cur.indexOf(listener);
      if (idx !== -1) cur.splice(idx, 1);
    };
  }

  removeSessionListeners(sessionId: string): void {
    this.sessionListeners.delete(sessionId);
  }

  async createTarget(url = 'about:blank', timeoutMs = 15_000): Promise<string> {
    let created: Record<string, unknown>;
    try {
      created = await this.send('Target.createTarget', { url }, timeoutMs, false);
    } catch (err) {
      const msg = (err as Error).message;
      if (!this.browserRoot) {
        throw new Error(
          `${msg} (Target.createTarget typically requires a browser-root /devtools/browser WebSocket rather than a page-level /devtools/page socket.)`,
          { cause: err }
        );
      }
      throw err;
    }
    const targetId = typeof created.targetId === 'string' ? created.targetId : '';
    if (!targetId) throw new Error('CDP Target.createTarget did not return a targetId');
    return targetId;
  }

  async attachTarget(targetId: string, timeoutMs = 15_000): Promise<string> {
    const attached = await this.send('Target.attachToTarget', { targetId, flatten: true }, timeoutMs, false);
    const sid = typeof attached.sessionId === 'string' ? attached.sessionId : '';
    if (!sid) throw new Error(`CDP Target.attachToTarget did not return a sessionId for ${targetId}`);
    return sid;
  }

  async detachSession(sessionId: string, timeoutMs = 5_000): Promise<void> {
    this.removeSessionListeners(sessionId);
    if (this.closed) return;
    await this.send('Target.detachFromTarget', { sessionId }, timeoutMs, false).catch(() => undefined);
  }

  async closeTarget(targetId: string, timeoutMs = 5_000): Promise<void> {
    if (this.closed) return;
    await this.send('Target.closeTarget', { targetId }, timeoutMs, false).catch(() => undefined);
  }

  /**
   * Enables CDP Fetch interception to block SSRF redirects/subrequests and domain-policy violations.
   * - `all`: intercepts every HTTP(S) request (default for local Chrome & untrusted targets).
   * - `document`: intercepts only `Document` requests (avoids per-subresource WS round-trips over remote CDP).
   * - `off`: skips Fetch.enable entirely (only when explicitly configured by the operator).
   */
  async enableSsrfGuard(
    allowPrivateNetwork = false,
    domainPolicy?: DomainPolicy,
    mode: CdpInterceptMode = 'all'
  ): Promise<void> {
    await this.installFetchGuard(undefined, allowPrivateNetwork, domainPolicy, mode);
  }

  async enableSsrfGuardForSession(
    sessionId: string | false,
    allowPrivateNetwork = false,
    domainPolicy?: DomainPolicy,
    mode: CdpInterceptMode = 'all'
  ): Promise<() => void> {
    return this.installFetchGuard(
      sessionId === false ? undefined : sessionId,
      allowPrivateNetwork,
      domainPolicy,
      mode
    );
  }

  async disableSsrfGuard(sessionIdOverride: string | boolean = true): Promise<void> {
    if (this.closed) return;
    await this.send('Fetch.disable', {}, 3_000, sessionIdOverride).catch(() => undefined);
  }

  private async installFetchGuard(
    sessionId: string | undefined,
    allowPrivateNetwork: boolean,
    domainPolicy: DomainPolicy | undefined,
    mode: CdpInterceptMode
  ): Promise<() => void> {
    if (mode === 'off') return () => undefined;
    const sendTarget: string | boolean = sessionId ?? (this.sessionId ? true : false);
    const handler = (params: Record<string, unknown>) => {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const req = params.request as { url?: string } | undefined;
      const resourceType = typeof params.resourceType === 'string' ? params.resourceType : 'Document';
      const url = req?.url ?? '';
      if (!requestId) return;
      if (!/^https?:/i.test(url)) {
        void this.send('Fetch.continueRequest', { requestId }, 15_000, sendTarget).catch(() => undefined);
        return;
      }
      // Read live domainPolicy dynamically on every paused request so mid-session updates apply to open tabs
      const prohibited = domainPolicy?.prohibitedDomains?.filter((p) => p.trim().length > 0) ?? [];
      const blockedByProhibit =
        prohibited.length > 0 && prohibited.some((p) => matchesDomainPattern(url, p, 'prohibit'));
      const blockedByAllow =
        domainPolicy !== undefined && resourceType === 'Document' && !isUrlAllowedByPolicy(url, domainPolicy);
      if (blockedByProhibit || blockedByAllow) {
        void this.send(
          'Fetch.failRequest',
          { requestId, errorReason: 'BlockedByClient' },
          15_000,
          sendTarget
        ).catch(() => undefined);
        return;
      }
      void assertSafeUrl(url, { allowPrivateNetwork })
        .then(() => this.send('Fetch.continueRequest', { requestId }, 15_000, sendTarget))
        .catch(() =>
          this.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, 15_000, sendTarget)
        )
        .catch(() => undefined);
    };
    const unsubscribe = sessionId
      ? this.onSession(sessionId, 'Fetch.requestPaused', handler)
      : this.on('Fetch.requestPaused', handler);
    const patterns =
      mode === 'document' ? [{ urlPattern: '*', resourceType: 'Document' }] : [{ urlPattern: '*' }];
    await this.send('Fetch.enable', { patterns }, 15_000, sendTarget);
    return unsubscribe;
  }

  async enableDefaults(sessionIdOverride: string | boolean = true): Promise<void> {
    await Promise.allSettled([
      this.send('Page.enable', {}, 15_000, sessionIdOverride),
      this.send('Runtime.enable', {}, 15_000, sessionIdOverride),
      this.send('DOM.enable', {}, 15_000, sessionIdOverride),
      this.send('Accessibility.enable', {}, 15_000, sessionIdOverride),
      this.send('Network.enable', {}, 15_000, sessionIdOverride),
    ]);
  }

  async navigate(url: string, waitMs = 600, sessionIdOverride: string | boolean = true): Promise<void> {
    const prevHref = await this.evaluate<string>('location.href', sessionIdOverride).catch(
      () => 'about:blank'
    );
    await this.send('Page.navigate', { url }, 15_000, sessionIdOverride);
    // Wait for navigation to commit past previous URL (e.g. about:blank) and reach interactive/complete
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      try {
        const state = await this.evaluate<{ href: string; ready: string }>(
          '({ href: location.href, ready: document.readyState })',
          sessionIdOverride
        );
        const committed = state.href !== prevHref || url.startsWith('about:') || url === prevHref;
        if (committed && (state.ready === 'complete' || state.ready === 'interactive')) break;
      } catch {
        // execution context resets during navigation
      }
    }
    if (waitMs > 0) await new Promise((r) => setTimeout(r, Math.min(waitMs, 10_000)));
  }

  async evaluate<T = unknown>(expression: string, sessionIdOverride: string | boolean = true): Promise<T> {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
      },
      15_000,
      sessionIdOverride
    );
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
    return Array.isArray(res.nodes) ? (res.nodes as CdpAXNode[]) : [];
  }

  async screenshotPngBase64(): Promise<string> {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    const data = typeof res.data === 'string' ? res.data : '';
    return data ? `data:image/png;base64,${data}` : '';
  }

  async clickAt(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
  }

  async insertText(text: string): Promise<void> {
    await this.send('Input.insertText', { text });
  }

  async close(): Promise<void> {
    if (!this.closed) {
      if (this.sessionId) {
        await this.send('Target.detachFromTarget', { sessionId: this.sessionId }, 1500, false).catch(
          () => undefined
        );
        this.sessionId = null;
      }
      if (this.createdTargetId) {
        await this.send('Target.closeTarget', { targetId: this.createdTargetId }, 1500, false).catch(
          () => undefined
        );
        this.createdTargetId = null;
      }
      if (this.isRemote && this.closeRemote) {
        await this.send('Browser.close', {}, 1500, false).catch(() => undefined);
      }
    }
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
  headers?: Record<string, string>;
  interceptMode?: CdpInterceptMode;
  allowInsecureCdp?: boolean;
  closeRemoteCdp?: boolean;
  onError?: (reason: string) => void;
}): Promise<{ html: string; url: string; statusCode: number; screenshotBase64?: string } | null> {
  let client: RawCdpClient | null = null;
  let pinnedProxy: PinnedBrowserProxy | null = null;
  try {
    if (options.cdpUrl) {
      // External pre-launched browser: cannot retroactively inject --proxy-server, guarded via Fetch.requestPaused
      client = await RawCdpClient.connectFromEndpoint(options.cdpUrl, 10_000, {
        headers: options.headers,
        allowInsecure: options.allowInsecureCdp,
        closeRemote: options.closeRemoteCdp,
      });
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
    const mode: CdpInterceptMode = options.cdpUrl ? (options.interceptMode ?? 'all') : 'all';
    await client.enableSsrfGuard(options.allowPrivateNetwork, options.domainPolicy, mode);
    await client.navigate(options.url, options.waitFor ?? 400);
    const { html, url } = await client.getContent();
    if (!html || !html.trim() || /^chrome-error:\/\//i.test(url) || /^about:neterror/i.test(url)) {
      const reason =
        url && /^chrome-error:\/\//i.test(url)
          ? `Navigation failed or blocked (${url})`
          : 'CDP returned empty HTML content';
      options.onError?.(reason);
      return null;
    }
    const screenshotBase64 = options.wantScreenshot ? await client.screenshotPngBase64() : undefined;
    return { html, url: url || options.url, statusCode: 200, screenshotBase64 };
  } catch (err) {
    const rawMsg = (err as Error).message;
    const safeMsg = rawMsg.replace(/\b(?:wss?|https?):\/\/[^\s"'<>]+/gi, (m) => redactUrlSecrets(m));
    options.onError?.(safeMsg);
    if (process.env.BROWSERUSABLE_DEBUG) {
      console.error(`[browserusable:cdp] failed for ${options.url}: ${safeMsg}`);
    }
    return null;
  } finally {
    // External cloud sessions are detached without Browser.close unless BROWSERUSABLE_CDP_CLOSE_REMOTE=true.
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
