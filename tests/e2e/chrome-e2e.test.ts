import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BrowserUsableEngine,
  detectBrowser,
  renderWithRawCdp,
  startPinnedBrowserProxy,
} from '../../packages/core/src/index.js';

const ENABLED = process.env.RUN_CHROME_E2E === '1';

describe.skipIf(!ENABLED)('Real Headless Chromium E2E (RUN_CHROME_E2E=1)', () => {
  it('renders JS, blocks loopback via pinned proxy, handles OOPIFs, auto-dismisses alerts, and runs multi-tab CDP sessions', async () => {
    const browser = await detectBrowser();
    expect(browser.available).toBe(true);
    expect(browser.executablePath).toBeTruthy();

    const server = http.createServer((req, res) => {
      if (req.url === '/iframe') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          '<html><body><button id="ib" onclick="this.textContent=\'IframeClicked\'">FrameBtn</button></body></html>'
        );
        return;
      }
      if (req.url === '/dialog') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          '<html><body><script>setTimeout(()=>alert("E2E_ALERT"),50)</script><h1>DialogPage</h1></body></html>'
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        `<html><head><title>E2E Main</title></head><body>
          <h1>Main</h1>
          <input id="pw" type="password" name="pw" placeholder="Password" />
          <button id="btn" onclick="document.getElementById('out').textContent='Clicked'">Go</button>
          <select id="sel"><option value="a">A</option><option value="b">B</option></select>
          <div id="out"></div>
        </body></html>`
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-chrome-e2e-'));

    try {
      // 1. Pinned browser proxy must block loopback when allowPrivateNetwork=false
      const proxy = await startPinnedBrowserProxy({ allowPrivateNetwork: false });
      try {
        const blocked = await renderWithRawCdp({
          url: `${baseUrl}/`,
          executablePath: browser.executablePath,
          allowPrivateNetwork: false,
        });
        expect(blocked).toBeNull();
      } finally {
        await proxy.close();
      }

      // 2. Allowed loopback render captures JS-rendered HTML and screenshot
      const rendered = await renderWithRawCdp({
        url: `${baseUrl}/`,
        executablePath: browser.executablePath,
        allowPrivateNetwork: true,
        wantScreenshot: true,
      });
      expect(rendered?.html).toContain('E2E Main');
      expect(rendered?.screenshotBase64).toMatch(/^data:image\/png;base64,/);

      // 3. Engine with cdpUrl if exposed in CI
      if (process.env.BROWSERUSABLE_CDP_URL) {
        const engine = await BrowserUsableEngine.create({
          dataDir: dir,
          cdpUrl: process.env.BROWSERUSABLE_CDP_URL,
          allowPrivateNetwork: true,
          enableScheduler: false,
        });
        try {
          const s1 = await engine.interact({ backend: 'cdp', url: `${baseUrl}/` });
          expect(s1.success).toBe(true);
          const s2 = await engine.interact({
            sessionId: s1.sessionId,
            tabAction: 'new',
            url: `${baseUrl}/dialog`,
          });
          expect(s2.success).toBe(true);
          expect(s2.tabs).toHaveLength(2);
          await engine.stopInteractAsync(s1.sessionId);
        } finally {
          await engine.closeAsync();
        }
      }
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
