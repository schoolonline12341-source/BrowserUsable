import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserUsableEngine,
  detectBrowser,
  RawCdpClient,
  renderWithRawCdp,
} from '../../packages/core/src/index.js';

describe('CDP redaction, Node 20 WebSocket check, and remote endpoint guards', () => {
  const originalWebSocket = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    vi.restoreAllMocks();
  });

  it('redacts tokenized cdpUrl in detectBrowser() and engine.doctor(), and honors cache key changes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-cdp-doc-'));
    const secretUrl = 'wss://user:pw@cloud.example.com/connect?apiKey=TOPSECRET_999&session=S123';
    const engine = await BrowserUsableEngine.create({
      dataDir: dir,
      cdpUrl: secretUrl,
      enableScheduler: false,
    });
    try {
      const info = await detectBrowser(undefined, false, secretUrl);
      expect(info.available).toBe(true);
      expect(info.cdpUrl).toBe('wss://***@cloud.example.com/connect?apiKey=***&session=***');
      expect(info.note).not.toContain('TOPSECRET_999');
      expect(info.note).not.toContain('pw');

      const doc = await engine.doctor();
      expect(doc.browser.cdpUrl).not.toContain('TOPSECRET_999');
      expect(doc.browser.note).not.toContain('TOPSECRET_999');
      expect(JSON.stringify(doc)).not.toContain('S123');

      // Cache key must reflect cdpUrl changes
      const otherInfo = await detectBrowser(undefined, false, 'wss://other.example.com/?tok=XYZ');
      expect(otherInfo.cdpUrl).toBe('wss://other.example.com/?tok=***');
      expect(otherInfo.note).not.toContain('XYZ');
    } finally {
      engine.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports available: false on Node 20 (no global WebSocket) and emits clear redacted warnings', async () => {
    // @ts-expect-error simulating Node 20 without global WebSocket
    globalThis.WebSocket = undefined;
    const secretUrl = 'wss://cloud.example.com/ws?token=SECRET_WS_TOKEN';
    const info = await detectBrowser(undefined, true, secretUrl);
    expect(info.available).toBe(false);
    expect(info.kind).toBe('cdp');
    expect(info.note).toContain('Node.js >= 22');
    expect(info.note).not.toContain('SECRET_WS_TOKEN');

    let capturedError = '';
    const rendered = await renderWithRawCdp({
      url: 'https://example.com',
      cdpUrl: secretUrl,
      onError: (msg) => {
        capturedError = msg;
      },
    });
    expect(rendered).toBeNull();
    expect(capturedError).toContain('Node.js >= 22');
    expect(capturedError).not.toContain('SECRET_WS_TOKEN');
  });

  it('redacts tokens in WebSocket connect errors and rejects unreachable loopback targets from remote /json/list', async () => {
    const mockFetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([{ type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/ABC' }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    await expect(RawCdpClient.connectFromEndpoint('https://tunnel.trycloudflare.com')).rejects.toThrow(
      /unreachable loopback webSocketDebuggerUrl/
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Ensure WebSocket error redacts query tokens
    class FailingWebSocket {
      addEventListener(type: string, cb: () => void) {
        if (type === 'error') queueMicrotask(cb);
      }
      close() {
        // noop
      }
    }
    globalThis.WebSocket = FailingWebSocket as unknown as typeof WebSocket;
    let errMsg = '';
    try {
      await RawCdpClient.connect('wss://cloud.example.com/ws?apiKey=LEAK_CHECK_42');
    } catch (err) {
      errMsg = (err as Error).message;
    }
    expect(errMsg).toContain('apiKey=***');
    expect(errMsg).not.toContain('LEAK_CHECK_42');
  });
});
