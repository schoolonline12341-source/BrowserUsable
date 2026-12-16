import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  assertSafeLocalFilePath,
  assertSafeUrl,
  isAllowedByRobots,
  isUrlAllowedByPolicy,
  matchesDomainPattern,
  parseRobotsTxt,
  redactSecrets,
  resolveScopedSecret,
  simHash64,
  hammingDistanceHex64,
} from '../packages/core/dist/index.js';
import { startApiServer } from '../packages/api/dist/index.js';
import { BrowserUsable } from '../sdk/js/dist/index.js';

let fixtureServer: http.Server;
let fixtureUrl = '';
let apiHandle: Awaited<ReturnType<typeof startApiServer>>;
let apiUrl = '';
let tmpDir = '';
let dynamicPageVersion = 1;
let retryHitCount = 0;

function startFixtureServer(): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = reqUrl.pathname;

      if (pathname === '/robots.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(
          `User-agent: *\nDisallow: /private/\nAllow: /private/public-doc\nSitemap: ${fixtureUrl}/sitemap.xml\n`
        );
        return;
      }

      if (pathname === '/llms.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(
          `# BrowserUsable Docs\n- [Getting Started](${fixtureUrl}/docs/getting-started) - Install guide\n- [Pricing](${fixtureUrl}/docs/pricing) - Always $0\n- [Secret Guide](${fixtureUrl}/article) - Architecture\n`
        );
        return;
      }

      if (pathname === '/login' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/html',
          'Set-Cookie': 'bu_profile_tok=persisted99; Path=/',
        });
        res.end(`<html><head><title>Login</title></head><body><main><h1>Sign In</h1>
          <form action="/login-echo" method="POST">
            <input type="text" name="username" id="user" placeholder="Username" />
            <input type="password" name="password" id="pass" placeholder="Password" />
            <button type="submit">Sign In</button>
          </form>
        </main></body></html>`);
        return;
      }

      if (pathname === '/login-echo' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          const params = new URLSearchParams(body);
          const u = params.get('username') ?? '';
          const p = params.get('password') ?? '';
          const cookie = req.headers.cookie ?? '';
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(
            `<html><head><title>Dashboard</title></head><body><main><h1>Welcome ${u}</h1><p>EchoedSecret: ${p}</p><p>Cookie: ${cookie}</p></main></body></html>`
          );
        });
        return;
      }

      if (pathname === '/sitemap.xml') {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${fixtureUrl}/docs/getting-started</loc></url>
  <url><loc>${fixtureUrl}/docs/pricing</loc></url>
  <url><loc>${fixtureUrl}/docs/dup-a</loc></url>
  <url><loc>${fixtureUrl}/docs/dup-b</loc></url>
</urlset>`);
        return;
      }

      if (pathname === '/private/secret') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><p>Should be blocked by robots.txt</p></body></html>');
        return;
      }

      if (pathname === '/article') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="en">
<head>
  <title>BrowserUsable Engineering Guide</title>
  <meta name="description" content="Complete free scraping engine guide." />
  <meta name="author" content="Ada Lovelace" />
  <meta name="theme-color" content="#f97316" />
  <meta property="og:image" content="/assets/og.png" />
  <meta property="article:published_time" content="2026-01-15T10:00:00Z" />
  <link rel="canonical" href="${fixtureUrl}/article" />
  <link rel="icon" href="/favicon.svg" />
  <style>
    :root { --brand: #f97316; --surface: #12141a; }
    body { font-family: "Inter", sans-serif; color: #f3f4f6; }
  </style>
  <script type="application/ld+json">
    {"@context":"https://schema.org","@type":"Product","name":"BrowserUsable Pro","offers":{"price":"0.00"},"author":{"name":"Ada Lovelace"}}
  </script>
</head>
<body>
  <nav><a href="/nav-junk">Skip nav noise</a></nav>
  <div class="cookie-banner">We use cookies! Accept all cookies now.</div>
  <main>
    <article>
      <h1>BrowserUsable Engineering Guide</h1>
      <p>BrowserUsable converts messy web pages into clean LLM-ready Markdown locally without API keys or credit limits. It strips navigation bars, cookie banners, ads, and scripts while keeping tables and code intact.</p>
      <p>Contact us at support@example.org for community plugins. The license fee is $0.00 forever.</p>
      <pre><code class="language-typescript">const doc = await app.scrape('https://example.com');</code></pre>
      <table>
        <thead><tr><th>Plan</th><th>Price</th><th>Credits</th></tr></thead>
        <tbody>
          <tr><td>Free Local</td><td>$0</td><td>Unlimited</td></tr>
          <tr><td>Self-Hosted</td><td>$0</td><td>Unlimited</td></tr>
        </tbody>
      </table>
      <h2>Highlights</h2>
      <ul><li>Zero API keys</li><li>Full MCP server</li><li>SQLite cache</li></ul>
      <p>Read more in <a href="/docs/getting-started">Getting Started</a> or view <a href="/docs/pricing">Pricing</a>.</p>
      <img src="/assets/diagram.png" alt="Architecture" />
      <img src="data:image/png;base64,iVBORw0KGgo=" alt="Tiny inline" />
    </article>
  </main>
  <footer>Copyright 2026 footer boilerplate noise.</footer>
</body>
</html>`);
        return;
      }

      if (pathname === '/spa') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          `<html><body><div id="root"></div><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"headline":"Hydrated SPA content extracted seamlessly without launching a headless browser binary."}}}</script></body></html>`
        );
        return;
      }

      if (pathname === '/docs/getting-started') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          `<html><head><title>Getting Started</title></head><body><main><h1>Getting Started</h1><p>Install BrowserUsable with npm install and run browserusable serve to launch the API and playground immediately. Next visit <a href="/docs/pricing">Pricing</a>.</p></main></body></html>`
        );
        return;
      }

      if (pathname === '/docs/pricing') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          `<html><head><title>Pricing</title></head><body><main><h1>Pricing</h1><p>Everything in BrowserUsable is 100% free and MIT licensed with unlimited requests.</p><a href="/docs/getting-started">Back to docs</a></main></body></html>`
        );
        return;
      }

      if (pathname === '/docs/dup-a' || pathname === '/docs/dup-b') {
        const shared =
          'This documentation page explains the exact same shared installation instructions and architecture overview repeated across two mirror routes for testing near-duplicate detection during website crawling with SimHash fingerprinting algorithms in BrowserUsable.';
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          `<html><head><title>Mirror Doc</title></head><body><main><h1>Mirror Doc</h1><p>${shared}</p></main></body></html>`
        );
        return;
      }

      if (pathname === '/feed.xml') {
        res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
        res.end(
          `<?xml version="1.0"?><rss version="2.0"><channel><title>BU Updates</title><item><title>v1.0 Released</title><link>${fixtureUrl}/article</link><description>Free release!</description></item></channel></rss>`
        );
        return;
      }

      if (pathname === '/data.csv') {
        res.writeHead(200, { 'Content-Type': 'text/csv' });
        res.end('name,role,cost\nBrowserUsable,Engine,0\nHostedCloud,SaaS,16\n');
        return;
      }

      if (pathname === '/flaky') {
        retryHitCount++;
        if (retryHitCount === 1) {
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          res.end('Temporary overload');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          '<html><body><main><h1>Recovered OK</h1><p>Retry succeeded smoothly.</p></main></body></html>'
        );
        return;
      }

      if (pathname === '/dynamic') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        const body =
          dynamicPageVersion === 1
            ? '<h1>Status</h1><p>Version one: all systems nominal.</p>'
            : '<h1>Status</h1><p>Version two: added MCP HTTP support and live SSE streaming.</p>';
        res.end(`<html><head><title>Status</title></head><body><main>${body}</main></body></html>`);
        return;
      }

      if (pathname === '/form' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/html',
          'Set-Cookie': 'bu_sess=abc123; Path=/',
        });
        res.end(`<html><head><title>Search Form</title></head><body>
          <main>
            <h1>Directory</h1>
            <form action="/form-result" method="POST">
              <input type="text" name="query" id="q" placeholder="Search term" />
              <button type="submit">Go</button>
            </form>
            <a href="/docs/pricing">See Pricing</a>
          </main>
        </body></html>`);
        return;
      }

      if (pathname === '/form-result' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          const params = new URLSearchParams(body);
          const q = params.get('query') ?? '';
          const cookie = req.headers.cookie ?? '';
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(
            `<html><head><title>Results</title></head><body><main><h1>Search Result</h1><p>Query: ${q}</p><p>Cookie: ${cookie}</p></main></body></html>`
          );
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-test-'));
  const f = await startFixtureServer();
  fixtureServer = f.server;
  fixtureUrl = f.url;

  apiHandle = await startApiServer({
    port: 0,
    host: '127.0.0.1',
    engineOverrides: {
      dataDir: tmpDir,
      allowPrivateNetwork: true,
      enableScheduler: false,
      perDomainDelayMs: 0,
      allowedFileRoot: tmpDir,
    },
  });
  const addr = apiHandle.server.address() as { port: number };
  apiUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  apiHandle?.engine.close();
  apiHandle?.server.close();
  fixtureServer?.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Security & Robots', () => {
  it('blocks private IPs, metadata endpoints, credentials, and non-HTTP schemes', async () => {
    await expect(assertSafeUrl('http://127.0.0.1:8080/secret')).rejects.toThrow(/Blocked/);
    await expect(assertSafeUrl('http://169.254.169.254/latest/meta-data')).rejects.toThrow(/Blocked/);
    await expect(assertSafeUrl('http://10.0.0.5/internal')).rejects.toThrow(/Blocked/);
    await expect(assertSafeUrl('http://localhost:3002')).rejects.toThrow(/Blocked/);
    await expect(assertSafeUrl('file:///etc/passwd')).rejects.toThrow(/protocol/);
    await expect(assertSafeUrl('https://user:pass@example.com')).rejects.toThrow(/credentials/);
    expect((await assertSafeUrl('https://127.0.0.1:3002', { allowPrivateNetwork: true })).hostname).toBe(
      '127.0.0.1'
    );
  });

  it('prevents local file path traversal outside allowed root', () => {
    const inside = path.join(tmpDir, 'ok.txt');
    fs.writeFileSync(inside, 'hello');
    expect(assertSafeLocalFilePath(inside, tmpDir)).toBe(fs.realpathSync(inside));
    expect(() => assertSafeLocalFilePath('/etc/hosts', tmpDir)).toThrow(/inside/);
  });

  it('parses robots.txt accurately with longest-match Allow override', () => {
    const policy = parseRobotsTxt(`
      User-agent: *
      Disallow: /private/
      Allow: /private/public-doc
      Crawl-delay: 2
      Sitemap: https://example.com/sitemap.xml
    `);
    expect(isAllowedByRobots(policy, '/article')).toBe(true);
    expect(isAllowedByRobots(policy, '/private/secret')).toBe(false);
    expect(isAllowedByRobots(policy, '/private/public-doc')).toBe(true);
    expect(policy.crawlDelayMs).toBe(2000);
    expect(policy.sitemaps).toEqual(['https://example.com/sitemap.xml']);
  });
});

describe('Core Engine', () => {
  it('scrapes rich HTML into clean Markdown, metadata, branding, summary, links, JSON, and caches it', async () => {
    const doc = await apiHandle.engine.scrape({
      url: `${fixtureUrl}/article`,
      formats: ['markdown', 'links', 'images', 'summary', 'branding', 'json', 'html'],
      includeFrontmatter: true,
      schema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          author: { type: 'string' },
          price: { type: 'number' },
          email: { type: 'string' },
          highlights: { type: 'array', items: { type: 'string' } },
        },
      },
    });
    expect(doc.success).toBe(true);
    expect(doc.markdown).toContain('# BrowserUsable Engineering Guide');
    expect(doc.markdown).toContain('```typescript');
    expect(doc.markdown).toContain('| Free Local | $0 | Unlimited |');
    expect(doc.markdown).toContain('---'); // frontmatter
    expect(doc.markdown).not.toContain('Accept all cookies');
    expect(doc.markdown).not.toContain('footer boilerplate noise');
    expect(doc.markdown).not.toContain('data:image/png;base64');
    expect(doc.links).toContain(`${fixtureUrl}/docs/getting-started`);
    expect(doc.branding?.themeColor).toBe('#f97316');
    expect(doc.branding?.colors).toContain('#f97316');
    expect(doc.branding?.fonts).toContain('Inter');
    expect(doc.summary?.length).toBeGreaterThan(20);
    expect(doc.metadata.tokenSavingsPercent).toBeGreaterThan(0);

    const extracted = doc.json as Record<string, unknown>;
    expect(extracted.author).toBe('Ada Lovelace');
    expect(extracted.price).toBe(0);
    expect(extracted.email).toBe('support@example.org');
    expect(Array.isArray(extracted.highlights)).toBe(true);

    // Second call should hit cache!
    const cached = await apiHandle.engine.scrape({
      url: `${fixtureUrl}/article`,
      formats: ['markdown', 'links', 'images', 'summary', 'branding', 'json', 'html'],
      includeFrontmatter: true,
      schema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          author: { type: 'string' },
          price: { type: 'number' },
          email: { type: 'string' },
          highlights: { type: 'array', items: { type: 'string' } },
        },
      },
    });
    expect(cached.metadata.cached).toBe(true);
    expect(cached.metadata.engine).toBe('cache');
  });

  it('extracts SPA __NEXT_DATA__ hydration text without needing a browser', async () => {
    const doc = await apiHandle.engine.scrape({
      url: `${fixtureUrl}/spa`,
      formats: ['markdown'],
      useBrowser: 'never',
    });
    expect(doc.success).toBe(true);
    expect(doc.metadata.engine).toBe('http+hydration');
    expect(doc.markdown).toContain('Hydrated SPA content extracted seamlessly');
  });

  it('respects robots.txt and retries transient 503 responses', async () => {
    const blocked = await apiHandle.engine.scrape({ url: `${fixtureUrl}/private/secret` });
    expect(blocked.success).toBe(false);
    expect(blocked.error).toContain('robots.txt');

    const overridden = await apiHandle.engine.scrape({
      url: `${fixtureUrl}/private/secret`,
      respectRobotsTxt: false,
    });
    expect(overridden.success).toBe(true);

    retryHitCount = 0;
    const retried = await apiHandle.engine.scrape({ url: `${fixtureUrl}/flaky` });
    expect(retried.success).toBe(true);
    expect(retried.markdown).toContain('Recovered OK');
    expect(retryHitCount).toBe(2);
  });

  it('maps site URLs from sitemap.xml & HTML and ranks by search term', async () => {
    const res = await apiHandle.engine.map({ url: `${fixtureUrl}/docs/getting-started`, search: 'pricing' });
    expect(res.success).toBe(true);
    expect(res.total).toBeGreaterThanOrEqual(3);
    expect(res.links[0].url).toContain('/pricing');
    expect(res.sources.sitemap).toBeGreaterThanOrEqual(1);
  });

  it('crawls site and skips SimHash near-duplicate pages', async () => {
    const h1 = simHash64('alpha beta gamma delta epsilon zeta eta theta iota kappa lambda');
    const h2 = simHash64('alpha beta gamma delta epsilon zeta eta theta iota kappa lambda');
    expect(hammingDistanceHex64(h1, h2)).toBe(0);

    const job = await apiHandle.engine.crawl({
      url: `${fixtureUrl}/docs/getting-started`,
      limit: 10,
      deduplicateSimilarURLs: true,
    });
    expect(job.status).toBe('completed');
    expect(job.completed).toBeGreaterThanOrEqual(2);
    expect(job.skipped).toBeGreaterThanOrEqual(1);
  });

  it('parses CSV, JSON, RSS, and HTML documents accurately', async () => {
    const csv = await apiHandle.engine.parse({ url: `${fixtureUrl}/data.csv` });
    expect(csv.success).toBe(true);
    expect(csv.format).toBe('csv');
    expect(csv.markdown).toContain('| BrowserUsable | Engine | 0 |');
    expect(csv.metadata.rowCount).toBe(2);

    const rss = await apiHandle.engine.parse({ url: `${fixtureUrl}/feed.xml` });
    expect(rss.success).toBe(true);
    expect(rss.format).toBe('rss');
    expect(rss.markdown).toContain('v1.0 Released');
  });

  it('runs stateful Virtual DOM interact session with cookie jar & POST form submit', async () => {
    const s1 = await apiHandle.engine.interact({ url: `${fixtureUrl}/form` });
    expect(s1.success).toBe(true);
    expect(s1.mode).toBe('virtual-dom');
    expect(s1.forms?.length).toBe(1);

    const s2 = await apiHandle.engine.interact({
      sessionId: s1.sessionId,
      actions: [
        { type: 'fill', selector: '#q', text: 'mcp-tools' },
        { type: 'submit', selector: 'form' },
      ],
    });
    expect(s2.success).toBe(true);
    expect(s2.markdown).toContain('Query: mcp-tools');
    expect(s2.markdown).toContain('bu_sess=abc123');

    expect(apiHandle.engine.stopInteract(s1.sessionId)).toBe(true);
  });

  it('tracks monitor baseline, unchanged, and modified unified diffs', async () => {
    dynamicPageVersion = 1;
    const m = apiHandle.engine.createMonitor({
      name: 'Status Page',
      url: `${fixtureUrl}/dynamic`,
      intervalSeconds: 300,
    });
    const c1 = await apiHandle.engine.runMonitor(m.id);
    expect(c1.status).toBe('added');

    const c2 = await apiHandle.engine.runMonitor(m.id);
    expect(c2.status).toBe('unchanged');

    dynamicPageVersion = 2;
    const c3 = await apiHandle.engine.runMonitor(m.id);
    expect(c3.status).toBe('modified');
    expect(c3.diff).toContain('-Version one');
    expect(c3.diff).toContain('+Version two');
    expect(c3.addedLines).toBeGreaterThanOrEqual(1);
    expect(apiHandle.engine.deleteMonitor(m.id)).toBe(true);
  });

  it('runs autonomous research agent against seed URLs', async () => {
    const job = await apiHandle.engine.runAgent({
      prompt: 'Summarize BrowserUsable pricing and engineering guide',
      urls: [`${fixtureUrl}/article`, `${fixtureUrl}/docs/pricing`],
      maxPages: 2,
    });
    expect(job.status).toBe('completed');
    expect(job.steps.length).toBeGreaterThanOrEqual(3);
    expect(job.data?.sources.length).toBe(2);
    expect(job.data?.result.length).toBeGreaterThan(30);
  });
});

describe('REST API (/api/v1) & JS SDK', () => {
  it('serves health, OpenAPI, scrape, batch, crawl SSE, parse multipart, usage, and doctor', async () => {
    const health = (await (await fetch(`${apiUrl}/health`)).json()) as Record<string, unknown>;
    expect(health.status).toBe('ok');
    expect(health.quotaMode).toBe('unlimited');

    const openapi = (await (await fetch(`${apiUrl}/api/v1/openapi.json`)).json()) as Record<string, unknown>;
    expect(openapi.openapi).toBe('3.1.0');

    const bu = new BrowserUsable({ apiUrl });
    const doc = (await bu.scrape(`${fixtureUrl}/docs/pricing`, { formats: ['markdown'] })) as {
      markdown: string;
    };
    expect(doc.markdown).toContain('100% free');

    const batch = (await bu.batch([`${fixtureUrl}/docs/getting-started`, `${fixtureUrl}/docs/pricing`])) as {
      status: string;
      completed: number;
    };
    expect(batch.status).toBe('completed');
    expect(batch.completed).toBe(2);

    // Multipart upload to /api/v1/parse
    const form = new FormData();
    form.append('file', new File(['col1,col2\nalpha,beta\n'], 'sample.csv', { type: 'text/csv' }));
    const parsedResp = (await (
      await fetch(`${apiUrl}/api/v1/parse`, { method: 'POST', body: form })
    ).json()) as {
      success: boolean;
      format: string;
      markdown: string;
    };
    expect(parsedResp.success).toBe(true);
    expect(parsedResp.format).toBe('csv');
    expect(parsedResp.markdown).toContain('| alpha | beta |');

    // Usage telemetry
    const usage = (await bu.getUsage()) as { totalRequests: number; costUsd: number; quotaMode: string };
    expect(usage.totalRequests).toBeGreaterThan(0);
    expect(usage.costUsd).toBe(0);
    expect(usage.quotaMode).toBe('unlimited');

    // Static traversal check returns 404/non-200
    const traversal = await fetch(`${apiUrl}/..%2F..%2Fetc%2Fpasswd`);
    expect(traversal.status).not.toBe(200);
  });

  it('streams crawl progress over SSE', async () => {
    const startResp = (await (
      await fetch(`${apiUrl}/api/v1/crawl`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${fixtureUrl}/docs/getting-started`, limit: 3 }),
      })
    ).json()) as { id: string };
    const sseResp = await fetch(`${apiUrl}/api/v1/crawl/${startResp.id}/stream`);
    expect(sseResp.headers.get('content-type')).toContain('text/event-stream');
    const body = await sseResp.text();
    expect(body).toContain('event: done');
  });
});

describe('MCP Server (Streamable HTTP & stdio)', () => {
  it('lists all 34 tools, reads resources/prompts, and calls tools over Streamable HTTP', async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`${apiUrl}/mcp`));
    const client = new Client({ name: 'vitest-http', version: '1.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBe(34);
      const names = tools.map((t) => t.name);
      expect(names).toContain('browserusable_scrape');
      expect(names).toContain('browserusable_batch');
      expect(names).toContain('browserusable_map');
      expect(names).toContain('browserusable_crawl');
      expect(names).toContain('browserusable_search');
      expect(names).toContain('browserusable_parse');
      expect(names).toContain('browserusable_session');
      expect(names).toContain('browserusable_state');
      expect(names).toContain('browserusable_agent');
      expect(names).toContain('browserusable_monitor_create');
      expect(names).toContain('browserusable_protein_lookup');

      const axResp = await client.callTool({
        name: 'browserusable_state',
        arguments: { url: `${fixtureUrl}/form` },
      });
      const axText = (axResp.content as Array<{ text: string }>)[0].text;
      expect(axText).toContain('[1]');
      expect(axText).toContain('See Pricing');

      const scraped = await client.callTool({
        name: 'browserusable_scrape',
        arguments: { url: `${fixtureUrl}/docs/pricing` },
      });
      const text = (scraped.content as Array<{ text: string }>)[0].text;
      expect(text).toContain('100% free');

      const usage = await client.callTool({ name: 'browserusable_usage', arguments: {} });
      const usageJson = JSON.parse((usage.content as Array<{ text: string }>)[0].text);
      expect(usageJson.quotaMode).toBe('unlimited');
      expect(usageJson.costUsd).toBe(0);

      const res = await client.readResource({ uri: 'browserusable://usage' });
      expect(res.contents[0].text).toContain('unlimited');

      const prompt = await client.getPrompt({ name: 'research-topic', arguments: { topic: 'MCP' } });
      expect(prompt.messages[0].content.text).toContain('MCP');
    } finally {
      await client.close();
    }
  });

  it('serves legacy MCP SSE transport (/sse + /messages) cleanly without headers-sent errors', async () => {
    const controller = new AbortController();
    const sseRes = await fetch(`${apiUrl}/sse`, { signal: controller.signal });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (!buf.includes('event: endpoint') || !buf.includes('\n\n')) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    const match = buf.match(/data:\s*(\/messages\?sessionId=[^\s]+)/);
    expect(match).toBeTruthy();

    const msgRes = await fetch(`${apiUrl}${match![1]}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'sse-test', version: '1.0.0' },
        },
      }),
    });
    expect(msgRes.status).toBe(202);
    controller.abort();

    const wrongSseMethod = await fetch(`${apiUrl}/sse`, { method: 'POST' });
    expect(wrongSseMethod.status).toBe(405);
    expect(wrongSseMethod.headers.get('allow')).toBe('GET');

    const wrongMessagesMethod = await fetch(`${apiUrl}/messages`);
    expect(wrongMessagesMethod.status).toBe(405);
    expect(wrongMessagesMethod.headers.get('allow')).toBe('POST');

    // Cross-origin preflight is denied by default when corsOrigins is empty
    const deniedPreflight = await fetch(`${apiUrl}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://mcp-client.example' },
    });
    expect(deniedPreflight.status).toBe(403);
    expect(deniedPreflight.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('honors explicit corsOrigins on MCP endpoints for browser preflight', async () => {
    const corsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-cors-'));
    const corsSrv = await startApiServer({
      port: 0,
      host: '127.0.0.1',
      engineOverrides: {
        dataDir: corsDir,
        allowPrivateNetwork: true,
        enableScheduler: false,
        corsOrigins: ['https://mcp-client.example', 'https://app.example.com/'],
      },
    });
    try {
      const preflight = await fetch(`http://127.0.0.1:${corsSrv.port}/mcp`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://mcp-client.example' },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('https://mcp-client.example');
      expect(preflight.headers.get('access-control-allow-headers')).toContain('Mcp-Session-Id');

      const trailingSlashPreflight = await fetch(`http://127.0.0.1:${corsSrv.port}/mcp`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://app.example.com' },
      });
      expect(trailingSlashPreflight.status).toBe(204);
      expect(trailingSlashPreflight.headers.get('access-control-allow-origin')).toBe(
        'https://app.example.com'
      );
    } finally {
      await new Promise<void>((resolve) => corsSrv.server.close(() => resolve()));
      await corsSrv.engine.close();
      fs.rmSync(corsDir, { recursive: true, force: true });
    }
  });

  it('connects over real stdio subprocess and executes tools cleanly', async () => {
    const stdioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-stdio-'));
    const transport = new StdioClientTransport({
      command: 'node',
      args: ['--disable-warning=ExperimentalWarning', path.resolve('packages/mcp/dist/index.js')],
      env: {
        ...process.env,
        BROWSERUSABLE_DATA_DIR: stdioDir,
        BROWSERUSABLE_ALLOW_PRIVATE_NETWORK: 'true',
      },
    });
    const client = new Client({ name: 'vitest-stdio', version: '1.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBe(34);
      const mapRes = await client.callTool({
        name: 'browserusable_map',
        arguments: { url: `${fixtureUrl}/docs/getting-started` },
      });
      const parsed = JSON.parse((mapRes.content as Array<{ text: string }>)[0].text);
      expect(parsed.success).toBe(true);
      expect(parsed.total).toBeGreaterThanOrEqual(2);
    } finally {
      await client.close();
      fs.rmSync(stdioDir, { recursive: true, force: true });
    }
  });
});

describe('BrowserUsable CDP/AX/Domains/Profiles/Secrets Upgrades', () => {
  it('enforces allowedDomains / prohibitedDomains pattern grammar and secret scoping/redaction', () => {
    expect(matchesDomainPattern('https://www.example.com/docs', 'example.com')).toBe(true);
    expect(matchesDomainPattern('https://sub.example.com/docs', '*.example.com')).toBe(true);
    expect(matchesDomainPattern('https://sub.example.com/docs', 'example.com', 'allow')).toBe(false);
    expect(matchesDomainPattern('https://sub.example.com/docs', 'example.com', 'prohibit')).toBe(true);
    expect(matchesDomainPattern('http://localhost:8080/api', 'localhost:8080')).toBe(true);
    expect(matchesDomainPattern('http://localhost:9090/api', 'localhost:8080')).toBe(false);
    expect(matchesDomainPattern('https://example.com/docs/intro', 'https://example.com/docs')).toBe(true);
    expect(matchesDomainPattern('https://example.com/blog', 'https://example.com/docs')).toBe(false);

    expect(
      isUrlAllowedByPolicy('https://github.com/schoolonline12341-source', { allowedDomains: ['github.com'] })
    ).toBe(true);
    expect(isUrlAllowedByPolicy('https://evil.test/x', { allowedDomains: ['github.com'] })).toBe(false);
    expect(
      isUrlAllowedByPolicy('https://ads.example.com/x', { prohibitedDomains: ['ads.example.com'] })
    ).toBe(false);

    const vault = { 'https://app.example.com': { password: 'SuperSecretPassword!42' } };
    expect(resolveScopedSecret(vault, 'password', 'https://app.example.com/login')).toBe(
      'SuperSecretPassword!42'
    );
    expect(resolveScopedSecret(vault, 'password', 'https://phishing.example.org/login')).toBeNull();
    expect(redactSecrets('leaked SuperSecretPassword!42 here', vault)).toBe('leaked <secret:password> here');
  });

  it('returns compact indexed AX format, discovers /llms.txt, and blocks disallowed domains in scrape/crawl', async () => {
    const axDoc = await apiHandle.engine.scrape({ url: `${fixtureUrl}/form`, formats: ['ax'] });
    expect(axDoc.success).toBe(true);
    expect(axDoc.ax).toContain('[1] textbox "Search term"');
    expect(axDoc.ax).toContain('[2] button "Go" submits POST /form-result');
    expect(axDoc.axElements?.length).toBeGreaterThanOrEqual(2);

    const blocked = await apiHandle.engine.scrape({
      url: `${fixtureUrl}/article`,
      allowedDomains: ['only-this-domain.invalid'],
    });
    expect(blocked.success).toBe(false);
    expect(blocked.error).toContain('domain policy');

    const mapRes = await apiHandle.engine.map({ url: `${fixtureUrl}/docs/getting-started` });
    expect(mapRes.success).toBe(true);
    expect(mapRes.llmsTxtUrl).toBe(`${fixtureUrl}/llms.txt`);
    expect(mapRes.sources.llmsTxt).toBeGreaterThanOrEqual(1);
    expect(mapRes.links.some((l) => l.source === 'llms.txt')).toBe(true);
  });

  it('supports multi-tab interact, indexed [N] click/fill, stateDiff, actionLog, secrets redaction, and persistent cookie profiles', async () => {
    const secret = 'UltraSecretToken987!';
    const hostPort = new URL(fixtureUrl).host;

    const s1 = await apiHandle.engine.interact({
      url: `${fixtureUrl}/login`,
      profile: 'qa-bot',
      allowedDomains: [hostPort],
    });
    expect(s1.success).toBe(true);
    expect(s1.profile).toBe('qa-bot');
    expect(s1.tabs?.length).toBe(1);
    expect(s1.axState).toContain('[1]');

    const userEl = s1.interactiveElements?.find((e) => e.name === 'username');
    const passEl = s1.interactiveElements?.find((e) => e.name === 'password');
    const submitEl = s1.interactiveElements?.find((e) => e.role === 'button');
    expect(userEl && passEl && submitEl).toBeTruthy();

    // Domain-scoped secret works on matching hostPort and is completely redacted everywhere!
    const s2 = await apiHandle.engine.interact({
      sessionId: s1.sessionId,
      secrets: { [hostPort]: { password: secret } },
      actions: [
        { type: 'fill', index: userEl!.index, text: 'ada' },
        { type: 'fill_secret', index: passEl!.index, secretKey: 'password' },
        { type: 'click', index: submitEl!.index },
      ],
    });
    expect(s2.success).toBe(true);
    expect(s2.markdown).toContain('Welcome ada');
    expect(s2.markdown).toContain('<secret:password>');
    expect(JSON.stringify(s2)).not.toContain(secret);
    expect(s2.stateDiff?.urlChanged).toBe(true);
    expect(s2.actionLog?.length).toBe(3);

    // Scoped secret refused on wrong domain
    const sRefused = await apiHandle.engine.interact({
      sessionId: s1.sessionId,
      secrets: { 'https://different.example.com': { password: secret } },
      actions: [{ type: 'fill_secret', index: 1, secretKey: 'password' }],
    });
    expect(sRefused.warnings?.some((w) => w.includes('not authorized'))).toBe(true);

    // Multi-tab lifecycle: open tab-2, switch back to tab-1, close tab-2
    const sTab = await apiHandle.engine.interact({
      sessionId: s1.sessionId,
      tabAction: 'new',
      url: `${fixtureUrl}/docs/pricing`,
    });
    expect(sTab.tabs?.length).toBe(2);
    expect(sTab.activeTabId).toBe('tab-2');
    expect(sTab.markdown).toContain('100% free');

    // Domain policy rejects disallowed new tab navigation
    const sBlocked = await apiHandle.engine.interact({
      sessionId: s1.sessionId,
      actions: [{ type: 'navigate', url: 'https://blocked.example.org/' }],
    });
    expect(sBlocked.warnings?.some((w) => w.includes('domain policy'))).toBe(true);

    const sSwitched = await apiHandle.engine.interact({
      sessionId: s1.sessionId,
      tabAction: 'switch',
      tabId: 'tab-1',
    });
    expect(sSwitched.activeTabId).toBe('tab-1');

    const sClosed = await apiHandle.engine.interact({
      sessionId: s1.sessionId,
      tabAction: 'close',
      tabId: 'tab-2',
    });
    expect(sClosed.tabs?.length).toBe(1);
    expect(apiHandle.engine.stopInteract(s1.sessionId)).toBe(true);

    // Cookie profile survived session stop and is visible via REST /api/v1/profiles with values REDACTED!
    const profRes = (await (await fetch(`${apiUrl}/api/v1/profiles`)).json()) as {
      profiles: Array<{ name: string; cookieCount: number; cookieNames: string[]; cookieDomains: string[] }>;
    };
    const qa = profRes.profiles.find((p) => p.name === 'qa-bot');
    expect(qa?.cookieNames).toContain('bu_profile_tok');
    expect(qa?.cookieCount).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(qa)).not.toContain('persisted99');

    // Reusing profile in a brand-new session carries cookies automatically
    const sReused = await apiHandle.engine.interact({ url: `${fixtureUrl}/form`, profile: 'qa-bot' });
    const sPost = await apiHandle.engine.interact({
      sessionId: sReused.sessionId,
      actions: [
        { type: 'fill', selector: '#q', text: 'cookies' },
        { type: 'submit', selector: 'form' },
      ],
    });
    expect(sPost.markdown).toContain('bu_profile_tok=persisted99');
    apiHandle.engine.stopInteract(sReused.sessionId);
    expect((await fetch(`${apiUrl}/api/v1/profiles/qa-bot`, { method: 'DELETE' })).status).toBe(200);
  });

  it('rejects oversized JSON bodies with 413', async () => {
    const res = await fetch(`${apiUrl}/api/v1/scrape`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(6 * 1024 * 1024),
      },
      body: '{}',
    }).catch(() => null);
    // Node's undici refuses mismatched Content-Length locally; verify via raw http.request
    const statusCode = await new Promise<number>((resolve, reject) => {
      const u = new URL(`${apiUrl}/api/v1/scrape`);
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': String(6 * 1024 * 1024) },
        },
        (r) => {
          resolve(r.statusCode ?? 0);
          r.resume();
          req.destroy();
        }
      );
      req.on('error', (err) => {
        if (err.message.includes('ECONNRESET')) return;
        reject(err);
      });
      req.write('{"url":"https://example.com"}');
    });
    void res;
    expect(statusCode).toBe(413);
  });

  it('rejects chunked JSON bodies exceeding 5 MB without Content-Length with 413', async () => {
    const statusCode = await new Promise<number>((resolve, reject) => {
      const u = new URL(`${apiUrl}/api/v1/scrape`);
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
        },
        (r) => {
          resolve(r.statusCode ?? 0);
          r.resume();
          req.destroy();
        }
      );
      req.on('error', (err) => {
        if (err.message.includes('ECONNRESET')) return;
        reject(err);
      });
      const chunk = Buffer.alloc(1024 * 1024, 'a');
      for (let i = 0; i < 6; i++) req.write(chunk);
      req.end();
    });
    expect(statusCode).toBe(413);
  });

  it('redacts cookie values in /profiles and /session/:id and returns 400 on invalid crawl/monitor URLs', async () => {
    const sStart = await fetch(`${apiUrl}/api/v1/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${fixtureUrl}/login`, profile: 'redact-test' }),
    });
    const started = (await sStart.json()) as { sessionId: string };
    await fetch(`${apiUrl}/api/v1/session/${started.sessionId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actions: [{ type: 'fill', selector: 'input[name="user"]', text: 'alice' }, { type: 'submit' }],
      }),
    });
    const sessJson = await (await fetch(`${apiUrl}/api/v1/session/${started.sessionId}`)).text();
    const profJson = await (await fetch(`${apiUrl}/api/v1/profiles`)).text();
    expect(sessJson).not.toContain('demo-123');
    expect(profJson).not.toContain('demo-123');
    expect(sessJson).toContain('"cookieCount"');
    expect(profJson).toContain('"cookieCount"');
    apiHandle.engine.stopInteract(started.sessionId);
    await fetch(`${apiUrl}/api/v1/profiles/redact-test`, { method: 'DELETE' });

    const badCrawl = await fetch(`${apiUrl}/api/v1/crawl`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://blocked.example', prohibitedDomains: ['blocked.example'] }),
    });
    expect(badCrawl.status).toBe(400);

    const badMon = await fetch(`${apiUrl}/api/v1/monitors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'ftp://invalid.example' }),
    });
    expect(badMon.status).toBe(400);
  });

  it('never persists fill_secret values, strips pendingFormValues from session API, and clears pending inputs on navigation', async () => {
    const start = await apiHandle.engine.interact({ url: `${fixtureUrl}/login` });
    const vault = { [`${fixtureUrl}`]: { pw: 'ULTRA_SECRET_PW_999' } };
    await apiHandle.engine.interact({
      sessionId: start.sessionId,
      secrets: vault,
      actions: [
        { type: 'fill', selector: 'input[name="user"]', text: 'draft-user' },
        { type: 'fill_secret', selector: 'input[name="pw"]', secretKey: 'pw' },
      ],
    });

    // Persisted store must NOT contain plaintext secret
    const persisted = apiHandle.engine.store.getSession(start.sessionId);
    expect(JSON.stringify(persisted)).not.toContain('ULTRA_SECRET_PW_999');

    // GET /api/v1/session/:id must NOT expose secret OR pendingFormValues
    const apiText = await (await fetch(`${apiUrl}/api/v1/session/${start.sessionId}`)).text();
    expect(apiText).not.toContain('ULTRA_SECRET_PW_999');
    expect(apiText).not.toContain('pendingFormValues');
    const apiObj = JSON.parse(apiText) as {
      session: { tabs?: Array<{ pendingFormValues?: unknown }> };
    };
    expect(apiObj.session.tabs?.[0]?.pendingFormValues).toBeUndefined();

    // Submitting on the SAME page still uses the in-memory secret
    const submitted = await apiHandle.engine.interact({
      sessionId: start.sessionId,
      secrets: vault,
      actions: [{ type: 'submit', selector: 'form' }],
    });
    expect(submitted.success).toBe(true);
    // Navigating away clears any pending form draft or secret
    await apiHandle.engine.interact({
      sessionId: start.sessionId,
      secrets: vault,
      actions: [{ type: 'fill_secret', selector: 'input[name="pw"]', secretKey: 'pw' }],
    });
    await apiHandle.engine.interact({
      sessionId: start.sessionId,
      actions: [{ type: 'navigate', url: `${fixtureUrl}/docs/pricing` }],
    });
    const afterNav = apiHandle.engine.store.getSession(start.sessionId);
    expect(afterNav?.tabs?.[0]?.pendingFormValues).toBeUndefined();
    apiHandle.engine.stopInteract(start.sessionId);
  });

  it('rejects oversized multipart uploads (>26 MB) before buffering with 413', async () => {
    const statusCode = await new Promise<number>((resolve, reject) => {
      const u = new URL(`${apiUrl}/api/v1/parse`);
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'multipart/form-data; boundary=----bu-test',
            'Content-Length': String(27 * 1024 * 1024),
          },
        },
        (r) => {
          resolve(r.statusCode ?? 0);
          r.resume();
          req.destroy();
        }
      );
      req.on('error', (err) => {
        if (err.message.includes('ECONNRESET')) return;
        reject(err);
      });
      req.write('------bu-test--');
    });
    expect(statusCode).toBe(413);
  });
});

describe('Live Allowlisted Public API Smoke Test', () => {
  it.skipIf(process.env.RUN_LIVE_TESTS !== '1')(
    'queries GitHub + npm via developerSearch with zero API keys',
    async () => {
      const res = await apiHandle.engine.developerSearch('model context protocol', 6);
      expect(res.success).toBe(true);
      expect(res.results.length).toBeGreaterThan(0);
      expect(res.providersUsed.length).toBeGreaterThan(0);
    }
  );
});
