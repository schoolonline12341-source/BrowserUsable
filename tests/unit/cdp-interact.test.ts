import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserUsableEngine } from '../../packages/core/src/index.js';

interface RecordedCmd {
  id: number;
  sessionId?: string;
  method: string;
  params?: Record<string, unknown>;
}

interface MockTabState {
  url: string;
  title: string;
  clicked: boolean;
  insertedTexts: string[];
}

describe('CdpInteractSession & InteractService CDP backend', () => {
  let wss: WebSocketServer;
  let wsUrl = '';
  let commands: RecordedCmd[] = [];
  let targetCounter = 0;
  let tabs = new Map<string, MockTabState>();
  let targetToSession = new Map<string, string>();
  let sessionToTarget = new Map<string, string>();

  beforeAll(async () => {
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/devtools/browser' });
    await new Promise<void>((r) => wss.once('listening', r));
    const addr = wss.address() as { port: number };
    wsUrl = `ws://127.0.0.1:${addr.port}/devtools/browser`;

    wss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as RecordedCmd;
        commands.push(msg);
        let result: Record<string, unknown> = {};

        if (msg.method === 'Target.createTarget') {
          targetCounter += 1;
          const tid = `TARGET-${targetCounter}`;
          tabs.set(tid, {
            url: String(msg.params?.url ?? 'about:blank'),
            title: `Tab ${targetCounter}`,
            clicked: false,
            insertedTexts: [],
          });
          result = { targetId: tid };
        } else if (msg.method === 'Target.attachToTarget') {
          const tid = String(msg.params?.targetId ?? '');
          const sid = `SID-${tid}`;
          targetToSession.set(tid, sid);
          sessionToTarget.set(sid, tid);
          result = { sessionId: sid };
        } else if (msg.method === 'Page.navigate' && msg.sessionId) {
          const tid = sessionToTarget.get(msg.sessionId);
          const tab = tid ? tabs.get(tid) : undefined;
          if (tab) {
            tab.url = String(msg.params?.url ?? tab.url);
            tab.title = `Loaded ${tab.url}`;
          }
          result = { frameId: 'F-1' };
        } else if (msg.method === 'Input.dispatchMouseEvent' && msg.sessionId) {
          if (msg.params?.type === 'mouseReleased') {
            const tid = sessionToTarget.get(msg.sessionId);
            const tab = tid ? tabs.get(tid) : undefined;
            if (tab) tab.clicked = true;
          }
        } else if (msg.method === 'Input.insertText' && msg.sessionId) {
          const tid = sessionToTarget.get(msg.sessionId);
          const tab = tid ? tabs.get(tid) : undefined;
          if (tab) tab.insertedTexts.push(String(msg.params?.text ?? ''));
        } else if (msg.method === 'Runtime.evaluate' && msg.sessionId) {
          const expr = String(msg.params?.expression ?? '');
          const tid = sessionToTarget.get(msg.sessionId);
          const tab = tid ? tabs.get(tid) : undefined;

          if (expr === 'location.href') {
            result = { result: { value: tab?.url ?? 'about:blank' } };
          } else if (expr.includes('ready: document.readyState')) {
            result = { result: { value: { href: tab?.url ?? 'about:blank', ready: 'complete' } } };
          } else if (expr.includes('const MAX = 150;')) {
            const elements = [
              {
                index: 1,
                role: 'textbox',
                tag: 'input',
                text: 'Password',
                selector: '[data-bu-ref="1"]',
                name: 'password',
                type: 'password',
                value: tab && tab.insertedTexts.length > 0 ? '[masked]' : undefined,
              },
              {
                index: 2,
                role: 'button',
                tag: 'button',
                text: tab?.clicked ? 'Submitted!' : 'Submit Login',
                selector: '[data-bu-ref="2"]',
              },
            ];
            if (tab?.clicked) {
              elements.push({
                index: 3,
                role: 'link',
                tag: 'a',
                text: 'Dashboard',
                selector: '[data-bu-ref="3"]',
              });
            }
            result = {
              result: {
                value: {
                  url: tab?.url ?? 'about:blank',
                  title: tab?.title ?? '',
                  headings: ['Login'],
                  contextText: tab?.clicked ? 'Welcome back!' : 'Sign in below.',
                  elements,
                  forms: [],
                  truncated: false,
                },
              },
            };
          } else if (expr.includes('getBoundingClientRect')) {
            result = { result: { value: { x: 150, y: 240 } } };
          } else if (expr.includes('el.focus?.()')) {
            result = { result: { value: { ok: true } } };
          } else {
            result = { result: { value: null } };
          }
        }

        sock.send(JSON.stringify({ id: msg.id, result }));
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((r) => wss.close(() => r()));
  });

  function resetMock() {
    commands = [];
    targetCounter = 0;
    tabs = new Map();
    targetToSession = new Map();
    sessionToTarget = new Map();
  }

  it('supports multi-tab routing, indexed clicks with stateDiff, fill_secret safety, and clean teardown without Browser.close', async () => {
    resetMock();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-cdpi-'));
    const engine = await BrowserUsableEngine.create({
      dataDir: dir,
      cdpUrl: wsUrl,
      allowPrivateNetwork: true,
      closeRemoteCdp: false,
      cdpInterceptMode: 'document',
      enableScheduler: false,
    });
    try {
      const doc = await engine.doctor();
      expect(doc.browser.interactBackend).toBe('cdp+http-virtual-dom');

      // 1. Open tab-1 on example.com
      const s1 = await engine.interact({
        backend: 'cdp',
        url: 'https://app.example.com/login',
      });
      expect(s1.success).toBe(true);
      expect(s1.mode).toBe('cdp');
      expect(s1.activeTabId).toBe('tab-1');
      expect(s1.tabs).toHaveLength(1);
      const sid1 = targetToSession.get('TARGET-1');
      expect(sid1).toBe('SID-TARGET-1');

      // 2. Open tab-2 and confirm commands route strictly to SID-TARGET-2
      const s2 = await engine.interact({
        sessionId: s1.sessionId,
        tabAction: 'new',
        url: 'https://docs.example.com/guide',
      });
      expect(s2.success).toBe(true);
      expect(s2.activeTabId).toBe('tab-2');
      expect(s2.tabs).toHaveLength(2);
      const navTab2 = commands.find(
        (c) => c.method === 'Page.navigate' && c.params?.url === 'https://docs.example.com/guide'
      );
      expect(navTab2?.sessionId).toBe('SID-TARGET-2');

      // 3. Switch back to tab-1, fill_secret, and click button [2]
      const secretVal = 'ULTRA_SECRET_PW_98765';
      const s3 = await engine.interact({
        sessionId: s1.sessionId,
        tabAction: 'switch',
        tabId: 'tab-1',
        secrets: { 'https://*.example.com': { pw: secretVal } },
        actions: [
          { type: 'fill_secret', index: 1, secretKey: 'pw' },
          { type: 'click', index: 2 },
        ],
      });
      expect(s3.success).toBe(true);
      expect(s3.activeTabId).toBe('tab-1');

      // Verify Input.insertText sent secret to tab-1 session, and mouse events dispatched at box center
      expect(tabs.get('TARGET-1')?.insertedTexts).toContain(secretVal);
      const clickEvt = commands.find(
        (c) =>
          c.method === 'Input.dispatchMouseEvent' &&
          c.params?.type === 'mousePressed' &&
          c.sessionId === 'SID-TARGET-1'
      );
      expect(clickEvt?.params?.x).toBe(150);
      expect(clickEvt?.params?.y).toBe(240);

      // Verify stateDiff picked up newly revealed element [3] "Dashboard"
      expect(s3.stateDiff?.addedElements.some((e) => e.text === 'Dashboard')).toBe(true);

      // Verify secret NEVER appears in response, actionLog, or persisted store
      expect(JSON.stringify(s3)).not.toContain(secretVal);
      const stored = engine.getInteractState(s1.sessionId);
      expect(stored?.mode).toBe('cdp');
      expect(JSON.stringify(stored)).not.toContain(secretVal);

      // 4. Close tab-2
      const s4 = await engine.interact({
        sessionId: s1.sessionId,
        tabAction: 'close',
        tabId: 'tab-2',
      });
      expect(s4.success).toBe(true);
      expect(s4.tabs).toHaveLength(1);
      expect(
        commands.some((c) => c.method === 'Target.closeTarget' && c.params?.targetId === 'TARGET-2')
      ).toBe(true);

      // 5. fill_secret refuses when live location.href moved to a different origin since last snapshot
      tabs.get('TARGET-1')!.url = 'https://evil.example.org/phish';
      const s5 = await engine.interact({
        sessionId: s1.sessionId,
        secrets: { 'https://evil.example.org': { pw: 'PHISH_TRAP' } },
        actions: [{ type: 'fill_secret', index: 1, secretKey: 'pw' }],
      });
      expect(s5.success).toBe(false);
      expect(s5.error).toMatch(/origin changed since last snapshot/i);
      expect(tabs.get('TARGET-1')?.insertedTexts).not.toContain('PHISH_TRAP');

      // 6. Teardown detaches & closes created target WITHOUT sending Browser.close
      await engine.stopInteractAsync(s1.sessionId);
      expect(
        commands.some((c) => c.method === 'Target.detachFromTarget' && c.params?.sessionId === 'SID-TARGET-1')
      ).toBe(true);
      expect(
        commands.some((c) => c.method === 'Target.closeTarget' && c.params?.targetId === 'TARGET-1')
      ).toBe(true);
      expect(commands.some((c) => c.method === 'Browser.close')).toBe(false);
    } finally {
      await engine.closeAsync();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails loudly when backend: "cdp" is requested without BROWSERUSABLE_CDP_URL', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-cdpi-nocdp-'));
    const engine = await BrowserUsableEngine.create({
      dataDir: dir,
      cdpUrl: undefined,
      enableScheduler: false,
    });
    try {
      const res = await engine.interact({ backend: 'cdp', url: 'https://example.com' });
      expect(res.success).toBe(false);
      expect(res.mode).toBe('cdp');
      expect(res.error).toMatch(/BROWSERUSABLE_CDP_URL is not configured/i);
    } finally {
      await engine.closeAsync();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
