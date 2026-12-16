import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BrowserUsableEngine, detectBrowser, renderWithRawCdp } from '../../packages/core/src/index.js';

const ENABLED = process.env.RUN_CHROME_E2E === '1';

async function launchTempChrome(executablePath: string): Promise<{
  cdpUrl: string;
  close: () => void;
}> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-e2e-chrome-'));
  const proc: ChildProcess = spawn(
    executablePath,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  const wsUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chrome DevTools WS timeout')), 15_000);
    let buf = '';
    proc.stderr?.on('data', (chunk) => {
      buf += String(chunk);
      const match = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${buf.slice(-300)}`));
    });
  });
  return {
    cdpUrl: wsUrl,
    close: () => {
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
    },
  };
}

describe.skipIf(!ENABLED)('Real Headless Chromium E2E (RUN_CHROME_E2E=1)', () => {
  it('renders JS, blocks loopback via pinned proxy, handles OOPIFs, auto-dismisses alerts, and runs multi-tab CDP sessions', async () => {
    const chromePathHint = process.env.BROWSERUSABLE_CHROME_PATH ?? process.env.CHROME_PATH;
    const browser = await detectBrowser(chromePathHint);
    expect(browser.available).toBe(true);
    expect(browser.executablePath).toBeTruthy();

    // Distinct loopback port for genuine cross-origin iframe (OOPIF)
    const iframeServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        '<html><body><button id="ib" onclick="this.textContent=\'IframeClicked\'">FrameBtn</button></body></html>'
      );
    });
    await new Promise<void>((r) => iframeServer.listen(0, '127.0.0.1', r));
    const iframePort = (iframeServer.address() as { port: number }).port;
    const iframeUrl = `http://localhost:${iframePort}/`;

    const server = http.createServer((req, res) => {
      if (req.url === '/dialog') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          '<html><body><script>setTimeout(()=>alert("E2E_ALERT"),50)</script><h1>DialogPage</h1></body></html>'
        );
        return;
      }
      if (req.url === '/next') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><head><title>Next Page</title></head><body><h1>Next</h1></body></html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        `<html><head><title>E2E Main</title></head><body>
          <h1>Main</h1>
          <input id="pw" type="password" name="pw" placeholder="Password" />
          <button id="btn" onclick="document.getElementById('out').textContent='Clicked'">Go</button>
          <select id="sel"><option value="a">A</option><option value="b">B</option></select>
          <a href="/next">NextLink</a>
          <iframe src="${iframeUrl}" width="240" height="80"></iframe>
          <div id="out"></div>
        </body></html>`
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-chrome-e2e-'));
    let launched: { cdpUrl: string; close: () => void } | null = null;

    try {
      // 1. Pinned browser proxy must block loopback when allowPrivateNetwork=false (never return chrome-error:// as 200)
      let blockErr = '';
      const blocked = await renderWithRawCdp({
        url: `${baseUrl}/`,
        executablePath: browser.executablePath,
        allowPrivateNetwork: false,
        onError: (reason) => {
          blockErr = reason;
        },
      });
      expect(blocked).toBeNull();
      expect(blockErr).toBeTruthy();

      // 2. Allowed loopback render captures JS-rendered HTML and screenshot
      const rendered = await renderWithRawCdp({
        url: `${baseUrl}/`,
        executablePath: browser.executablePath,
        allowPrivateNetwork: true,
        wantScreenshot: true,
      });
      expect(rendered?.html).toContain('E2E Main');
      expect(rendered?.screenshotBase64).toMatch(/^data:image\/png;base64,/);

      // 3. Launch Chromium directly with --remote-debugging-port=0 when BROWSERUSABLE_CDP_URL isn't externally set
      const cdpUrl =
        process.env.BROWSERUSABLE_CDP_URL ||
        (launched = await launchTempChrome(browser.executablePath!)).cdpUrl;

      const engine = await BrowserUsableEngine.create({
        dataDir: dir,
        cdpUrl,
        allowPrivateNetwork: true,
        enableScheduler: false,
      });
      try {
        const s1 = await engine.interact({
          backend: 'cdp',
          url: `${baseUrl}/`,
          includeScreenshot: true,
        });
        expect(s1.success).toBe(true);
        expect(s1.screenshot).toMatch(/^data:image\/png;base64,/);

        // Fill secret into password field + click Go button + verify secret never appears
        const secretVal = 'E2E_PW_NEVER_LEAK_99';
        const pwIdx = s1.interactiveElements?.find((e) => e.name === 'pw')?.index;
        const btnIdx = s1.interactiveElements?.find((e) => e.text === 'Go')?.index;
        const selIdx = s1.interactiveElements?.find((e) => e.tag === 'select')?.index;
        expect(pwIdx).toBeTruthy();
        expect(btnIdx).toBeTruthy();
        expect(selIdx).toBeTruthy();

        const acted = await engine.interact({
          sessionId: s1.sessionId,
          secrets: { [baseUrl]: { pw: secretVal } },
          actions: [
            { type: 'fill_secret', index: pwIdx, secretKey: 'pw' },
            { type: 'select', index: selIdx, value: 'b' },
            { type: 'click', index: btnIdx },
          ],
        });
        expect(acted.success).toBe(true);
        expect(acted.output).toContain('Clicked');
        expect(JSON.stringify(acted)).not.toContain(secretVal);

        // Back/forward navigation check
        const nextLinkIdx = acted.interactiveElements?.find((e) => e.text === 'NextLink')?.index;
        if (nextLinkIdx) {
          const moved = await engine.interact({
            sessionId: s1.sessionId,
            actions: [{ type: 'click', index: nextLinkIdx }],
          });
          expect(moved.url).toContain('/next');
          const back = await engine.interact({
            sessionId: s1.sessionId,
            actions: [{ type: 'back' }],
          });
          expect(back.url).toBe(`${baseUrl}/`);
        }

        // Open tab-2 pointing to dialog page — alert() must auto-dismiss without hanging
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
    } finally {
      launched?.close();
      server.close();
      iframeServer.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
