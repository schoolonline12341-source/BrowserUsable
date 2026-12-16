import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiApp } from '../../packages/api/src/index.js';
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
  let failAttachCount = 0;
  let activeSockets: WebSocket[] = [];
  let leakSnapshotData = false;
  let evalCalls = 0;

  beforeAll(async () => {
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/devtools/browser' });
    await new Promise<void>((r) => wss.once('listening', r));
    const addr = wss.address() as { port: number };
    wsUrl = `ws://127.0.0.1:${addr.port}/devtools/browser`;

    wss.on('connection', (sock) => {
      activeSockets.push(sock);
      sock.on('close', () => {
        activeSockets = activeSockets.filter((s) => s !== sock);
      });
      sock.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as RecordedCmd;
        commands.push(msg);
        if (msg.method === 'Target.attachToTarget' && failAttachCount > 0) {
          failAttachCount -= 1;
          sock.send(JSON.stringify({ id: msg.id, error: { message: 'Mock attach failure' } }));
          return;
        }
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
          } else if (expr === 'document.cookie') {
            evalCalls += 1;
            result = { result: { value: 'session=stolen' } };
          } else if (expr.includes('ready: document.readyState')) {
            result = { result: { value: { href: tab?.url ?? 'about:blank', ready: 'complete' } } };
          } else if (expr.includes('const MAX = 150;')) {
            const elements: Array<Record<string, unknown>> = [
              {
                index: 1,
                role: 'textbox',
                tag: 'input',
                text: 'Password',
                selector: '[data-bu-ref="1"]',
                name: leakSnapshotData ? 'field_MY_SECRET_VAL' : 'password',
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
            if (leakSnapshotData) {
              elements.push({
                index: 3,
                role: 'combobox',
                tag: 'select',
                text: 'API Key',
                selector: '[data-bu-ref="3"]',
                name: 'opt_MY_SECRET_VAL',
                options: ['default', 'MY_SECRET_VAL'],
              });
            } else if (tab?.clicked) {
              elements.push({
                index: 3,
                role: 'link',
                tag: 'a',
                text: 'Dashboard',
                selector: '[data-bu-ref="3"]',
              });
            }
            const forms = leakSnapshotData
              ? [
                  {
                    index: 1,
                    id: 'form_MY_SECRET_VAL',
                    name: 'MY_SECRET_VAL',
                    action: 'https://app.example.com/submit?tok=DISK_SECRET_999',
                    method: 'POST',
                    fields: [
                      {
                        index: 1,
                        name: 'key_MY_SECRET_VAL',
                        type: 'text',
                        value: 'MY_SECRET_VAL',
                        placeholder: 'Enter MY_SECRET_VAL',
                      },
                    ],
                  },
                ]
              : [];
            result = {
              result: {
                value: {
                  url: tab?.url ?? 'about:blank',
                  title: tab?.title ?? '',
                  headings: ['Login'],
                  contextText: tab?.clicked ? 'Welcome back!' : 'Sign in below.',
                  elements,
                  forms,
                  truncated: false,
                },
              },
            };
          } else if (expr.includes('getBoundingClientRect')) {
            result = { result: { value: { x: 150, y: 240 } } };
          } else if (expr.includes('el.focus?.()')) {
            const isPassword = expr.includes('ref = 1;');
            result = { result: { value: { ok: true, isPassword } } };
          } else if (expr.includes('el.value =')) {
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
    failAttachCount = 0;
    leakSnapshotData = false;
    evalCalls = 0;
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

  it('gates evaluate by default and blocks evaluate permanently after fill_secret or password fill', async () => {
    resetMock();
    const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-cdpi-evaloff-'));
    const engineOff = await BrowserUsableEngine.create({
      dataDir: dir1,
      cdpUrl: wsUrl,
      allowPrivateNetwork: true,
      enableScheduler: false,
    });
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-cdpi-evalon-'));
    const engineOn = await BrowserUsableEngine.create({
      dataDir: dir2,
      cdpUrl: wsUrl,
      allowPrivateNetwork: true,
      allowCdpEval: true,
      enableScheduler: false,
    });
    try {
      const rOff = await engineOff.interact({
        backend: 'cdp',
        url: 'https://app.example.com/',
        actions: [{ type: 'evaluate', script: 'document.cookie' }],
      });
      expect(rOff.success).toBe(false);
      expect(rOff.error).toMatch(/BROWSERUSABLE_ALLOW_CDP_EVAL/i);
      expect(evalCalls).toBe(0);

      // Opt-in evaluate works BEFORE fill_secret
      const rOn1 = await engineOn.interact({
        backend: 'cdp',
        url: 'https://app.example.com/',
        actions: [{ type: 'evaluate', script: 'document.cookie' }],
      });
      expect(rOn1.success).toBe(true);
      expect(evalCalls).toBe(1);

      // Once fill_secret runs on the session, evaluate is blocked
      const rSec = await engineOn.interact({
        sessionId: rOn1.sessionId,
        secrets: { 'https://app.example.com': { pw: 'S3CR3T' } },
        actions: [{ type: 'fill_secret', index: 1, secretKey: 'pw' }],
      });
      expect(rSec.success).toBe(true);
      const rOn2 = await engineOn.interact({
        sessionId: rOn1.sessionId,
        actions: [{ type: 'evaluate', script: 'document.cookie' }],
      });
      expect(rOn2.success).toBe(false);
      expect(rOn2.error).toMatch(/blocked on sessions that have received fill_secret/i);
      expect(evalCalls).toBe(1);
    } finally {
      await engineOff.closeAsync();
      await engineOn.closeAsync();
      fs.rmSync(dir1, { recursive: true, force: true });
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });

  it('redacts el.options, el.name, forms[].fields[], actionsExecuted, persisted URLs, and password fill trace', async () => {
    resetMock();
    leakSnapshotData = true;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-cdpi-redact-'));
    const engine = await BrowserUsableEngine.create({
      dataDir: dir,
      cdpUrl: wsUrl,
      allowPrivateNetwork: true,
      enableScheduler: false,
    });
    try {
      const res = await engine.interact({
        backend: 'cdp',
        url: 'https://app.example.com/start?tok=DISK_SECRET_999&api_key=URL_API_KEY_123',
        secrets: { api: 'MY_SECRET_VAL', tok: 'DISK_SECRET_999' },
        actions: [
          { type: 'select', index: 3, value: 'MY_SECRET_VAL' },
          { type: 'fill', index: 1, text: 'ACCIDENTAL_PW_PLAINTEXT' },
        ],
      });
      expect(res.success).toBe(true);
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain('MY_SECRET_VAL');
      expect(serialized).not.toContain('DISK_SECRET_999');
      expect(serialized).not.toContain('URL_API_KEY_123');
      expect(serialized).not.toContain('ACCIDENTAL_PW_PLAINTEXT');
      expect(res.actionsExecuted.some((a) => a.includes('select(<secret:api>)'))).toBe(true);
      expect(JSON.stringify(res.actionLog)).toContain('[masked]');

      // Follow-up call WITHOUT secrets must keep persisted session URL redacted
      const followUp = await engine.interact({ sessionId: res.sessionId });
      expect(followUp.success).toBe(true);
      const stored = engine.getInteractState(res.sessionId);
      const storedJson = JSON.stringify(stored);
      expect(storedJson).not.toContain('DISK_SECRET_999');
      expect(storedJson).not.toContain('URL_API_KEY_123');
      expect(storedJson).not.toContain('ACCIDENTAL_PW_PLAINTEXT');
      expect(storedJson).not.toContain('MY_SECRET_VAL');
    } finally {
      await engine.closeAsync();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces maxCdpSessions / maxCdpTabsPerSession (HTTP 429), prevents tabAction:new double-tab, and cleans failed targets', async () => {
    resetMock();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-cdpi-limits-'));
    const engine = await BrowserUsableEngine.create({
      dataDir: dir,
      cdpUrl: wsUrl,
      allowPrivateNetwork: true,
      maxCdpSessions: 1,
      maxCdpTabsPerSession: 2,
      enableScheduler: false,
    });
    const app = createApiApp({ engine });
    try {
      // 1. Initial session with tabAction: 'new' creates EXACTLY 1 target (no double-tab bug)
      const s1Res = await app.request('/api/v1/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          backend: 'cdp',
          tabAction: 'new',
          url: 'https://app.example.com/',
          prohibitedDomains: ['blocked.example.com'],
        }),
      });
      expect(s1Res.status).toBe(200);
      const s1 = (await s1Res.json()) as { sessionId: string; tabs: Array<{ id: string }> };
      expect(s1.tabs).toHaveLength(1);
      expect(commands.filter((c) => c.method === 'Target.createTarget')).toHaveLength(1);

      // 2. Second concurrent session hits maxCdpSessions=1 and returns HTTP 429
      const overSess = await app.request('/api/v1/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'cdp', url: 'https://other.example.com/' }),
      });
      expect(overSess.status).toBe(429);

      // 3. Failed tabAction: 'new' (blocked by sticky prohibitedDomains even after passing []) leaves no leaked tab
      const badTab = await engine.interact({
        sessionId: s1.sessionId,
        tabAction: 'new',
        url: 'https://blocked.example.com/secret',
        prohibitedDomains: [],
      });
      expect(badTab.success).toBe(false);
      expect(badTab.tabs).toHaveLength(1);
      expect(
        commands.some((c) => c.method === 'Target.closeTarget' && c.params?.targetId === 'TARGET-2')
      ).toBe(true);

      // 4. Attach failure inside openNewTab closes orphaned targetId
      failAttachCount = 1;
      const attachFail = await engine.interact({
        sessionId: s1.sessionId,
        tabAction: 'new',
        url: 'https://ok.example.com/',
      });
      expect(attachFail.success).toBe(false);
      expect(attachFail.tabs).toHaveLength(1);
      expect(
        commands.some((c) => c.method === 'Target.closeTarget' && c.params?.targetId === 'TARGET-3')
      ).toBe(true);

      // 5. Dynamic Fetch.requestPaused reflects updated prohibitedDomains on ALREADY-OPEN tab-1
      const addDeny = await engine.interact({
        sessionId: s1.sessionId,
        prohibitedDomains: ['late-deny.example.com'],
      });
      expect(addDeny.success).toBe(true);
      const sock = activeSockets[activeSockets.length - 1];
      expect(sock).toBeDefined();
      commands = [];
      sock.send(
        JSON.stringify({
          sessionId: 'SID-TARGET-1',
          method: 'Fetch.requestPaused',
          params: {
            requestId: 'REQ-DENY-1',
            resourceType: 'Document',
            request: { url: 'https://late-deny.example.com/page' },
          },
        })
      );
      sock.send(
        JSON.stringify({
          sessionId: 'SID-TARGET-1',
          method: 'Fetch.requestPaused',
          params: {
            requestId: 'REQ-STICKY-1',
            resourceType: 'Document',
            request: { url: 'https://blocked.example.com/page' },
          },
        })
      );
      await new Promise((r) => setTimeout(r, 80));
      expect(
        commands.some((c) => c.method === 'Fetch.failRequest' && c.params?.requestId === 'REQ-DENY-1')
      ).toBe(true);
      expect(
        commands.some((c) => c.method === 'Fetch.failRequest' && c.params?.requestId === 'REQ-STICKY-1')
      ).toBe(true);

      // 6. Tab-2 succeeds, then tab-3 hits maxCdpTabsPerSession=2 -> HTTP 429
      const okTab2 = await engine.interact({
        sessionId: s1.sessionId,
        tabAction: 'new',
        url: 'https://second.example.com/',
      });
      expect(okTab2.success).toBe(true);
      expect(okTab2.tabs).toHaveLength(2);
      const overTab = await app.request(`/api/v1/session/${s1.sessionId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tabAction: 'new', url: 'https://third.example.com/' }),
      });
      expect(overTab.status).toBe(429);
    } finally {
      await engine.closeAsync();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports OOPIF auto-attach with child Fetch guard, iframe-origin fill_secret, JS dialog auto-dismiss, cookies, jailed upload, backendDOMNodeId, and GET /api/v1/sessions', async () => {
    resetMock();
    const oopifWss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/devtools/browser' });
    await new Promise<void>((r) => oopifWss.once('listening', r));
    const oopifUrl = `ws://127.0.0.1:${(oopifWss.address() as { port: number }).port}/devtools/browser`;
    const oopifCmds: RecordedCmd[] = [];
    const iframeClicks: RecordedCmd[] = [];
    let importedCookies: unknown[] = [];
    let uploadedFiles: string[] = [];
    let activeSock: WebSocket | null = null;

    oopifWss.on('connection', (sock) => {
      activeSock = sock;
      sock.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as RecordedCmd;
        oopifCmds.push(msg);
        let result: Record<string, unknown> = {};
        if (msg.method === 'Target.createTarget') {
          result = { targetId: 'T-PARENT' };
        } else if (msg.method === 'Target.attachToTarget') {
          result = { sessionId: 'SID-PARENT' };
        } else if (msg.method === 'Target.setAutoAttach') {
          // Immediately simulate attached cross-origin payment iframe
          setTimeout(() => {
            sock.send(
              JSON.stringify({
                sessionId: 'SID-PARENT',
                method: 'Target.attachedToTarget',
                params: {
                  sessionId: 'SID-IFRAME-1',
                  targetInfo: {
                    type: 'iframe',
                    targetId: 'T-IFRAME-1',
                    url: 'https://payments.example.org/embed',
                  },
                },
              })
            );
          }, 10);
        } else if (msg.method === 'DOM.describeNode') {
          result = { node: { backendNodeId: msg.sessionId === 'SID-IFRAME-1' ? 901 : 501 } };
        } else if (msg.method === 'DOM.getBoxModel') {
          result = {
            model: {
              content:
                msg.params?.backendNodeId === 901
                  ? [10, 20, 110, 20, 110, 60, 10, 60]
                  : [100, 100, 200, 100, 200, 140, 100, 140],
            },
          };
        } else if (msg.method === 'DOM.setFileInputFiles') {
          uploadedFiles = (msg.params?.files as string[]) ?? [];
        } else if (msg.method === 'Input.dispatchMouseEvent' && msg.sessionId === 'SID-IFRAME-1') {
          if (msg.params?.type === 'mousePressed') iframeClicks.push(msg);
        } else if (msg.method === 'Network.getAllCookies') {
          result = {
            cookies: [
              {
                name: 'sid',
                value: 'SUPER_COOKIE_SECRET',
                domain: '.app.example.com',
                path: '/',
                httpOnly: true,
                secure: true,
              },
            ],
          };
        } else if (msg.method === 'Storage.setCookies') {
          importedCookies = (msg.params?.cookies as unknown[]) ?? [];
        } else if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.expression ?? '');
          const isIframe = msg.sessionId === 'SID-IFRAME-1';
          if (expr === 'location.href') {
            result = {
              result: {
                value: isIframe ? 'https://payments.example.org/embed' : 'https://app.example.com/checkout',
              },
            };
          } else if (expr.includes('ready: document.readyState')) {
            result = {
              result: { value: { href: 'https://app.example.com/checkout', ready: 'complete' } },
            };
          } else if (expr.includes('const MAX = 150;')) {
            result = {
              result: {
                value: isIframe
                  ? {
                      url: 'https://payments.example.org/embed',
                      title: 'Pay',
                      headings: [],
                      contextText: '',
                      elements: [
                        {
                          index: 1,
                          role: 'button',
                          tag: 'button',
                          text: 'Pay Now',
                          selector: '[data-bu-ref="1"]',
                        },
                      ],
                      forms: [],
                      truncated: false,
                    }
                  : {
                      url: 'https://app.example.com/checkout',
                      title: 'Checkout',
                      headings: ['Checkout'],
                      contextText: 'Order summary',
                      elements: [
                        {
                          index: 1,
                          role: 'textbox',
                          tag: 'input',
                          text: 'Receipt',
                          selector: '[data-bu-ref="1"]',
                          type: 'file',
                        },
                      ],
                      forms: [],
                      truncated: false,
                    },
              },
            };
          } else if (expr.includes('targetSel')) {
            result = { result: { objectId: 'OBJ-1' } };
          } else {
            result = { result: { value: null } };
          }
        }
        sock.send(JSON.stringify({ id: msg.id, result }));
      });
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-cdpi-oopif-'));
    const uploadRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-upload-'));
    const okFile = path.join(uploadRoot, 'receipt.txt');
    fs.writeFileSync(okFile, 'ok');
    const engine = await BrowserUsableEngine.create({
      dataDir: dir,
      cdpUrl: oopifUrl,
      allowPrivateNetwork: true,
      allowLocalFileParse: true,
      allowedFileRoot: uploadRoot,
      allowCookieExport: false,
      enableScheduler: false,
    });
    const app = createApiApp({ engine });
    try {
      const s1 = await engine.interact({
        backend: 'cdp',
        url: 'https://app.example.com/checkout',
        prohibitedDomains: ['evil.example.net'],
      });
      expect(s1.success).toBe(true);
      await new Promise((r) => setTimeout(r, 80));

      // Trigger JS dialog on parent tab — must auto-dismiss without deadlocking
      activeSock?.send(
        JSON.stringify({
          sessionId: 'SID-PARENT',
          method: 'Page.javascriptDialogOpening',
          params: { type: 'alert', message: 'Popup text!' },
        })
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(
        oopifCmds.some(
          (c) =>
            c.method === 'Page.handleJavaScriptDialog' &&
            c.sessionId === 'SID-PARENT' &&
            c.params?.accept === false
        )
      ).toBe(true);

      // Child iframe must have its own Fetch.enable SSRF guard
      expect(oopifCmds.some((c) => c.method === 'Fetch.enable' && c.sessionId === 'SID-IFRAME-1')).toBe(true);

      // Snapshot merges parent [1] + OOPIF [2]; dialog warning surfaced
      const snap = await engine.interact({
        sessionId: s1.sessionId,
        cookieAction: 'summary',
      });
      expect(snap.success).toBe(true);
      expect(snap.warnings?.some((w) => w.includes('Popup text!'))).toBe(true);
      expect(snap.output).toContain('[iframe:https://payments.example.org] Pay Now');
      // Cookie summary returns metadata only (no SUPER_COOKIE_SECRET)
      expect(snap.cookieSummary?.[0]?.name).toBe('sid');
      expect(JSON.stringify(snap)).not.toContain('SUPER_COOKIE_SECRET');

      // Clicking iframe button [2] dispatches directly to SID-IFRAME-1 using DOM.getBoxModel center (60, 40)
      const clickIframe = await engine.interact({
        sessionId: s1.sessionId,
        actions: [{ type: 'click', index: 2 }],
      });
      expect(clickIframe.success).toBe(true);
      expect(iframeClicks).toHaveLength(1);
      expect(iframeClicks[0]?.params?.x).toBe(60);
      expect(iframeClicks[0]?.params?.y).toBe(40);

      // fill_secret on iframe [2] MUST refuse parent-scoped secret
      const crossOriginSecret = await engine.interact({
        sessionId: s1.sessionId,
        secrets: { 'https://app.example.com': { card: '4111_PARENT_ONLY' } },
        actions: [{ type: 'fill_secret', index: 2, secretKey: 'card' }],
      });
      expect(crossOriginSecret.success).toBe(false);
      expect(crossOriginSecret.error).toMatch(/not allowed for https:\/\/payments\.example\.org/i);

      // Cookie export refused when allowCookieExport=false
      const badExport = await engine.interact({
        sessionId: s1.sessionId,
        cookieAction: 'export',
        includeCookieValues: true,
      });
      expect(badExport.success).toBe(false);
      expect(badExport.error).toMatch(/BROWSERUSABLE_ALLOW_COOKIE_EXPORT/i);

      // Cookie import filters out prohibited domain
      const imp = await engine.interact({
        sessionId: s1.sessionId,
        cookieAction: 'import',
        cookiesToImport: [
          { name: 'ok', value: '1', domain: 'app.example.com' },
          { name: 'bad', value: '2', domain: 'evil.example.net' },
        ],
      });
      expect(imp.success).toBe(true);
      expect(importedCookies).toHaveLength(1);
      expect(imp.actionsExecuted.some((a) => a.includes('1 imported, 1 rejected'))).toBe(true);

      // Upload jailed to allowedFileRoot rejects traversal, accepts valid file
      const badUpload = await engine.interact({
        sessionId: s1.sessionId,
        actions: [{ type: 'upload', index: 1, files: ['../etc/passwd'] }],
      });
      expect(badUpload.success).toBe(false);
      const okUpload = await engine.interact({
        sessionId: s1.sessionId,
        actions: [{ type: 'upload', index: 1, files: ['receipt.txt'] }],
      });
      expect(okUpload.success).toBe(true);
      expect(uploadedFiles).toEqual([fs.realpathSync(okFile)]);

      // Observability endpoint GET /api/v1/sessions & doctor counts
      const listRes = await app.request('/api/v1/sessions');
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        count: number;
        sessions: Array<{ sessionId: string; tabCount: number; expiresInMs: number }>;
      };
      expect(listJson.count).toBe(1);
      expect(listJson.sessions[0]?.sessionId).toBe(s1.sessionId);
      expect(listJson.sessions[0]?.expiresInMs).toBeGreaterThan(0);
      const doc = await engine.doctor();
      expect(doc.browser.activeCdpSessions).toBe(1);

      // Detach iframe target cleans up refs cleanly
      activeSock?.send(
        JSON.stringify({
          sessionId: 'SID-PARENT',
          method: 'Target.detachedFromTarget',
          params: { sessionId: 'SID-IFRAME-1' },
        })
      );
      await new Promise((r) => setTimeout(r, 40));
    } finally {
      await engine.closeAsync();
      await new Promise<void>((r) => oopifWss.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(uploadRoot, { recursive: true, force: true });
    }
  });

  it('falls back cleanly to single-page mode on /devtools/page/... endpoints without closing the external tab', async () => {
    const pageWss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/devtools/page/PAGE1' });
    await new Promise<void>((r) => pageWss.once('listening', r));
    const pageUrl = `ws://127.0.0.1:${(pageWss.address() as { port: number }).port}/devtools/page/PAGE1`;
    const pageCmds: RecordedCmd[] = [];

    pageWss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as RecordedCmd;
        pageCmds.push(msg);
        let result: Record<string, unknown> = {};
        if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.expression ?? '');
          if (expr === 'location.href') result = { result: { value: 'https://single.example.com/' } };
          else if (expr.includes('ready: document.readyState')) {
            result = { result: { value: { href: 'https://single.example.com/', ready: 'complete' } } };
          } else if (expr.includes('const MAX = 150;')) {
            result = {
              result: {
                value: {
                  url: 'https://single.example.com/',
                  title: 'Single Tab',
                  headings: [],
                  contextText: 'Single',
                  elements: [],
                  forms: [],
                  truncated: false,
                },
              },
            };
          }
        }
        sock.send(JSON.stringify({ id: msg.id, result }));
      });
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-cdpi-single-'));
    const engine = await BrowserUsableEngine.create({
      dataDir: dir,
      cdpUrl: pageUrl,
      allowPrivateNetwork: true,
      enableScheduler: false,
    });
    const app = createApiApp({ engine });
    try {
      const s1 = await engine.interact({ backend: 'cdp', url: 'https://single.example.com/' });
      expect(s1.success).toBe(true);
      expect(pageCmds.some((c) => c.method === 'Target.createTarget')).toBe(false);
      expect(pageCmds.every((c) => c.sessionId === undefined)).toBe(true);

      const newTabRes = await app.request(`/api/v1/session/${s1.sessionId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tabAction: 'new', url: 'https://second.example.com/' }),
      });
      expect(newTabRes.status).toBe(400);
      const newTabJson = (await newTabRes.json()) as { error: string };
      expect(newTabJson.error).toMatch(/page-scoped/i);

      const listJson = (await (await app.request('/api/v1/sessions')).json()) as {
        sessions: Array<{ singlePageMode: boolean }>;
      };
      expect(listJson.sessions[0]?.singlePageMode).toBe(true);

      await engine.stopInteractAsync(s1.sessionId);
      expect(pageCmds.some((c) => c.method === 'Fetch.disable')).toBe(true);
      expect(pageCmds.some((c) => c.method === 'Target.closeTarget')).toBe(false);
      expect(pageCmds.some((c) => c.method === 'Browser.close')).toBe(false);
    } finally {
      await engine.closeAsync();
      await new Promise<void>((r) => pageWss.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes includeScreenshot and timeout through POST /api/v1/session and fails on chrome-error:// navigation', async () => {
    const ssWss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/devtools/browser' });
    await new Promise<void>((r) => ssWss.once('listening', r));
    const ssUrl = `ws://127.0.0.1:${(ssWss.address() as { port: number }).port}/devtools/browser`;
    let currentHref = 'https://ok.example.com/';

    ssWss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as RecordedCmd;
        let result: Record<string, unknown> = {};
        if (msg.method === 'Target.createTarget') result = { targetId: 'T-SS' };
        else if (msg.method === 'Target.attachToTarget') result = { sessionId: 'SID-SS' };
        else if (msg.method === 'Page.navigate') {
          currentHref = String(msg.params?.url ?? '').includes('err')
            ? 'chrome-error://chromewebdata/'
            : String(msg.params?.url ?? currentHref);
        } else if (msg.method === 'Page.captureScreenshot') {
          result = { data: 'iVBORw0KGgo=' };
        } else if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.expression ?? '');
          if (expr === 'location.href') result = { result: { value: currentHref } };
          else if (expr.includes('ready: document.readyState')) {
            result = { result: { value: { href: currentHref, ready: 'complete' } } };
          } else if (expr.includes('const MAX = 150;')) {
            result = {
              result: {
                value: {
                  url: currentHref,
                  title: 'OK',
                  headings: [],
                  contextText: 'OK',
                  elements: [],
                  forms: [],
                  truncated: false,
                },
              },
            };
          }
        }
        sock.send(JSON.stringify({ id: msg.id, result }));
      });
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-cdpi-ss-'));
    const engine = await BrowserUsableEngine.create({
      dataDir: dir,
      cdpUrl: ssUrl,
      allowPrivateNetwork: true,
      enableScheduler: false,
    });
    const app = createApiApp({ engine });
    try {
      const okRes = await app.request('/api/v1/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          backend: 'cdp',
          url: 'https://ok.example.com/',
          includeScreenshot: true,
          timeout: 5000,
        }),
      });
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as { sessionId: string; screenshot?: string };
      expect(okJson.screenshot).toBe('data:image/png;base64,iVBORw0KGgo=');

      const errRes = await app.request(`/api/v1/session/${okJson.sessionId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://err.example.com/' }),
      });
      expect(errRes.status).toBe(400);
      const errJson = (await errRes.json()) as { error: string };
      expect(errJson.error).toMatch(/chrome-error:\/\//i);
    } finally {
      await engine.closeAsync();
      await new Promise<void>((r) => ssWss.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
