import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserUsableEngine,
  detectBrowser,
  parseCdpHeaders,
  parseCdpInterceptMode,
  RawCdpClient,
  renderWithRawCdp,
} from '../../packages/core/src/index.js';

interface RecordedMsg {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

function makeFakeWebSocketClass(onUrl?: (url: string) => void, recorded: RecordedMsg[] = []) {
  return class FakeWebSocket {
    private listeners = new Map<string, Array<(ev: { data?: unknown }) => void>>();
    constructor(url: string) {
      onUrl?.(url);
      setTimeout(() => this.emit('open', {}), 0);
    }
    addEventListener(type: string, cb: (ev: { data?: unknown }) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }
    private emit(type: string, ev: { data?: unknown }) {
      for (const cb of this.listeners.get(type) ?? []) cb(ev);
    }
    send(raw: string) {
      const msg = JSON.parse(raw) as RecordedMsg;
      recorded.push(msg);
      let result: Record<string, unknown> = {};
      if (msg.method === 'Target.createTarget') result = { targetId: 'T-1' };
      else if (msg.method === 'Target.attachToTarget') result = { sessionId: 'S-1' };
      queueMicrotask(() => this.emit('message', { data: JSON.stringify({ id: msg.id, result }) }));
    }
    close() {
      this.emit('close', {});
    }
  };
}

describe('Remote CDP upgrade (Node 20/22, redaction, tunnels, interception, warnings)', () => {
  const originalWebSocket = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    vi.restoreAllMocks();
  });

  it('parses BROWSERUSABLE_CDP_HEADERS and BROWSERUSABLE_CDP_INTERCEPT', () => {
    expect(parseCdpHeaders('{"Authorization":"Bearer abc","X-Env":"prod"}')).toEqual({
      Authorization: 'Bearer abc',
      'X-Env': 'prod',
    });
    expect(parseCdpHeaders('CF-Access-Client-Id:id1, CF-Access-Client-Secret:sec2')).toEqual({
      'CF-Access-Client-Id': 'id1',
      'CF-Access-Client-Secret': 'sec2',
    });
    expect(parseCdpInterceptMode(undefined)).toBe('all');
    expect(parseCdpInterceptMode('document')).toBe('document');
    expect(parseCdpInterceptMode('off')).toBe('off');
    expect(parseCdpInterceptMode('false')).toBe('off');
  });

  it('redacts tokenized cdpUrl in detectBrowser() and engine.doctor(), reports interactBackend, and honors cache keys', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-cdp-doc-'));
    const secretUrl = 'wss://user:pw@cloud.example.com/connect?apiKey=TOPSECRET_999&session=S123';
    const engine = await BrowserUsableEngine.create({
      dataDir: dir,
      cdpUrl: secretUrl,
      cdpInterceptMode: 'document',
      enableScheduler: false,
    });
    try {
      const info = await detectBrowser(undefined, false, secretUrl);
      expect(info.available).toBe(true);
      expect(info.cdpUrl).toBe(
        'wss://[redacted]@cloud.example.com/connect?apiKey=[redacted]&session=[redacted]'
      );
      expect(info.note).not.toContain('TOPSECRET_999');
      expect(info.note).not.toContain('pw');

      const doc = await engine.doctor();
      expect(doc.browser.cdpUrl).not.toContain('TOPSECRET_999');
      expect(doc.browser.interactBackend).toBe('cdp+http-virtual-dom');
      expect(doc.browser.cdpInterceptMode).toBe('document');
      expect(JSON.stringify(doc)).not.toContain('S123');

      const otherInfo = await detectBrowser(undefined, false, 'wss://other.example.com/?tok=XYZ');
      expect(otherInfo.cdpUrl).toBe('wss://other.example.com/?tok=[redacted]');
    } finally {
      engine.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects insecure remote ws:// and http:// endpoints unless allowInsecure is true, while allowing loopback', async () => {
    const insecure = 'ws://remote.example.com:9222/devtools/browser?token=SECRET';
    const info = await detectBrowser(undefined, true, insecure, { allowInsecureCdp: false });
    expect(info.available).toBe(false);
    expect(info.note).toContain('wss://');
    expect(info.note).not.toContain('SECRET');

    await expect(RawCdpClient.connectFromEndpoint(insecure)).rejects.toThrow(/insecure remote CDP/i);
    await expect(RawCdpClient.connectFromEndpoint('http://remote.example.com:9222')).rejects.toThrow(
      /insecure remote CDP/i
    );
    await expect(RawCdpClient.connectFromEndpoint('ftp://evil.com:9222')).rejects.toThrow(
      /Unsupported CDP endpoint protocol/i
    );
    expect((await detectBrowser(undefined, true, 'ftp://evil.com:9222')).available).toBe(false);
    expect(() => RawCdpClient.assertSecureEndpoint('ws://127.0.0.1:9222/devtools/browser')).not.toThrow();
    expect(() => RawCdpClient.assertSecureEndpoint('http://localhost:9222')).not.toThrow();
    expect(() => RawCdpClient.assertSecureEndpoint('ws://[::1]:9222/devtools/browser')).not.toThrow();
    expect(() => RawCdpClient.assertSecureEndpoint(insecure, true)).not.toThrow();
  });

  it('rewrites loopback webSocketDebuggerUrl from tunneled /json/list to public wss:// host', async () => {
    let dialedUrl = '';
    globalThis.WebSocket = makeFakeWebSocketClass((u) => {
      dialedUrl = u;
    }) as unknown as typeof WebSocket;

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          { type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1?foo=bar' },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const client = await RawCdpClient.connectFromEndpoint('https://tunnel.example.com');
    expect(dialedUrl).toBe('wss://tunnel.example.com/devtools/page/1?foo=bar');
    await client.close();
  });

  it('falls back to /devtools/browser on /json/list 404, creates+attaches target, and respects closeRemote', async () => {
    let dialedUrl = '';
    const recorded: RecordedMsg[] = [];
    globalThis.WebSocket = makeFakeWebSocketClass((u) => {
      dialedUrl = u;
    }, recorded) as unknown as typeof WebSocket;

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
    const client = await RawCdpClient.connectFromEndpoint('https://chrome136.example.com/chrome', 5000, {
      closeRemote: false,
    });
    expect(dialedUrl).toBe('wss://chrome136.example.com/chrome/devtools/browser');

    await client.enableSsrfGuard(false, undefined, 'document');
    await client.enableSsrfGuard(false, undefined, 'off');
    await client.close();

    expect(recorded.some((m) => m.method === 'Target.createTarget')).toBe(true);
    expect(recorded.some((m) => m.method === 'Target.attachToTarget' && m.params?.flatten === true)).toBe(
      true
    );
    const fetchCalls = recorded.filter((m) => m.method === 'Fetch.enable');
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].sessionId).toBe('S-1');
    expect(fetchCalls[0].params).toEqual({ patterns: [{ urlPattern: '*', resourceType: 'Document' }] });
    expect(recorded.some((m) => m.method === 'Target.detachFromTarget')).toBe(true);
    expect(recorded.some((m) => m.method === 'Target.closeTarget')).toBe(true);
    expect(recorded.some((m) => m.method === 'Browser.close')).toBe(false);

    // closeRemote: true sends Browser.close on disconnect
    const recorded2: RecordedMsg[] = [];
    globalThis.WebSocket = makeFakeWebSocketClass(undefined, recorded2) as unknown as typeof WebSocket;
    const c2 = await RawCdpClient.connect('wss://cloud.example.com/devtools/browser', 5000, null, null, {
      closeRemote: true,
    });
    await c2.close();
    expect(recorded2.some((m) => m.method === 'Browser.close')).toBe(true);
  });

  it('waits for navigation commit and document.readyState before settling in navigate()', async () => {
    let evalCount = 0;
    const states = [
      { value: 'about:blank' },
      { value: { href: 'about:blank', ready: 'complete' } },
      { value: { href: 'https://example.com/', ready: 'loading' } },
      { value: { href: 'https://example.com/', ready: 'complete' } },
    ];
    class NavFakeWs {
      private listeners = new Map<string, Array<(ev: { data?: unknown }) => void>>();
      constructor() {
        setTimeout(() => this.emit('open', {}), 0);
      }
      addEventListener(type: string, cb: (ev: { data?: unknown }) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      }
      private emit(type: string, ev: { data?: unknown }) {
        for (const cb of this.listeners.get(type) ?? []) cb(ev);
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as RecordedMsg;
        const result =
          msg.method === 'Runtime.evaluate'
            ? { result: states[evalCount++] ?? states[states.length - 1] }
            : {};
        queueMicrotask(() => this.emit('message', { data: JSON.stringify({ id: msg.id, result }) }));
      }
      close() {
        this.emit('close', {});
      }
    }
    globalThis.WebSocket = NavFakeWs as unknown as typeof WebSocket;
    const client = await RawCdpClient.connect('ws://127.0.0.1:9222/devtools/page/1');
    const started = Date.now();
    await client.navigate('https://example.com/', 50);
    const elapsed = Date.now() - started;
    expect(evalCount).toBe(4);
    expect(elapsed).toBeGreaterThanOrEqual(450);
    await client.close();
  });

  it('redacts tokens in WebSocket errors and surfaces CDP failure warnings during scrape()', async () => {
    class FailingWebSocket {
      addEventListener(type: string, cb: () => void) {
        if (type === 'error') setTimeout(cb, 0);
      }
      close() {
        // noop
      }
    }
    globalThis.WebSocket = FailingWebSocket as unknown as typeof WebSocket;
    let errMsg = '';
    const rendered = await renderWithRawCdp({
      url: 'https://example.com',
      cdpUrl: 'wss://cloud.example.com/ws?apiKey=LEAK_CHECK_42',
      onError: (msg) => {
        errMsg = msg;
      },
    });
    expect(rendered).toBeNull();
    expect(errMsg).toContain('apiKey=[redacted]');
    expect(errMsg).not.toContain('LEAK_CHECK_42');

    // Verify scrape() surfaces a warning when explicit cdpUrl fails instead of failing silently
    const fixture = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><main><h1>Fallback Page</h1><p>Hello world.</p></main></body></html>');
    });
    await new Promise<void>((r) => fixture.listen(0, '127.0.0.1', r));
    const port = (fixture.address() as { port: number }).port;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-cdp-warn-'));
    const engine = await BrowserUsableEngine.create({
      dataDir: dir,
      allowPrivateNetwork: true,
      respectRobotsTxt: false,
      enableScheduler: false,
      cdpUrl: 'wss://dead.example.com/ws?token=SUPERSECRET',
    });
    try {
      const res = await engine.scrape({
        url: `http://127.0.0.1:${port}/`,
        useBrowser: 'always',
        formats: ['markdown'],
      });
      expect(res.success).toBe(true);
      expect(res.metadata.engine).toBe('http');
      expect(res.warnings?.some((w) => w.includes('CDP render failed'))).toBe(true);
      expect(res.metadata.warnings?.some((w) => w.includes('token=[redacted]'))).toBe(true);
      expect(JSON.stringify(res)).not.toContain('SUPERSECRET');
    } finally {
      engine.close();
      await new Promise<void>((r) => fixture.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns null and reports error when Chromium lands on chrome-error://chromewebdata/ or empty HTML', async () => {
    const mod = await import('ws');
    const { WebSocketServer } = mod;
    const errWss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/devtools/browser' });
    await new Promise<void>((r) => errWss.once('listening', r));
    const errUrl = `ws://127.0.0.1:${(errWss.address() as { port: number }).port}/devtools/browser`;
    let returnEmpty = false;

    errWss.on('connection', (sock) => {
      let currentUrl = 'about:blank';
      sock.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as {
          id: number;
          method: string;
          params?: { expression?: string };
        };
        let result: Record<string, unknown> = {};
        if (msg.method === 'Target.createTarget') result = { targetId: 'T-ERR' };
        else if (msg.method === 'Target.attachToTarget') result = { sessionId: 'SID-ERR' };
        else if (msg.method === 'Page.navigate') {
          currentUrl = returnEmpty ? 'https://example.com/' : 'chrome-error://chromewebdata/';
        } else if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.expression ?? '');
          if (expr === 'location.href') result = { result: { value: currentUrl } };
          else if (expr.includes('ready: document.readyState')) {
            result = { result: { value: { href: currentUrl, ready: 'complete' } } };
          } else if (expr.includes('outerHTML')) {
            result = returnEmpty
              ? { result: { value: { html: '   ', url: currentUrl, title: '' } } }
              : {
                  result: {
                    value: {
                      html: '<html><body>Error</body></html>',
                      url: currentUrl,
                      title: 'Error',
                    },
                  },
                };
          }
        }
        sock.send(JSON.stringify({ id: msg.id, result }));
      });
    });

    try {
      let errMsg = '';
      const blocked = await renderWithRawCdp({
        url: 'http://127.0.0.1:1/',
        cdpUrl: errUrl,
        allowPrivateNetwork: true,
        waitFor: 0,
        onError: (reason) => {
          errMsg = reason;
        },
      });
      expect(blocked).toBeNull();
      expect(errMsg).toMatch(/chrome-error:\/\//i);

      returnEmpty = true;
      let emptyMsg = '';
      const empty = await renderWithRawCdp({
        url: 'https://example.com/',
        cdpUrl: errUrl,
        allowPrivateNetwork: true,
        waitFor: 0,
        onError: (reason) => {
          emptyMsg = reason;
        },
      });
      expect(empty).toBeNull();
      expect(emptyMsg).toMatch(/empty HTML/i);
    } finally {
      await new Promise<void>((r) => errWss.close(() => r()));
    }
  });
});
