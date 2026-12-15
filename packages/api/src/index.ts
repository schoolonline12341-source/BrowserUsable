import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { serve } from '@hono/node-server';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import {
  BrowserUsableEngine,
  VERSION,
  type BrowserUsableConfig,
  type CrawlProgressEvent,
  type OutputFormat,
  type SearchCategory,
} from '@browserusable/core';
import { createBrowserUsableMcpServer, getToolCatalog, type McpProfile } from '@browserusable/mcp';
import { buildOpenApiSpec } from './openapi.js';

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function resolveWebDistDir(explicit?: string): string | null {
  if (explicit && fs.existsSync(path.join(explicit, 'index.html'))) return path.resolve(explicit);
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(__dirname, '../../web/dist'),
    path.resolve(process.cwd(), 'packages/web/dist'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'index.html'))) return c;
  }
  return null;
}

function safeReadStatic(rootDir: string, reqPath: string): { data: Buffer; contentType: string } | null {
  // Reject double-encoded traversal or null bytes
  let decoded: string;
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('..') || decoded.includes('\\')) return null;

  const cleanRel = decoded.replace(/^\/+/, '');
  const rootReal = fs.realpathSync(rootDir);
  const target = path.resolve(rootReal, cleanRel || 'index.html');
  if (!target.startsWith(rootReal + path.sep) && target !== rootReal) return null;

  if (fs.existsSync(target) && fs.statSync(target).isFile()) {
    const real = fs.realpathSync(target);
    if (!real.startsWith(rootReal + path.sep)) return null;
    const ext = path.extname(real).toLowerCase();
    return {
      data: fs.readFileSync(real),
      contentType: MIME_BY_EXT[ext] ?? 'application/octet-stream',
    };
  }
  return null;
}

const scrapeSchema = z.object({
  url: z.string().min(1),
  formats: z.array(z.string()).optional(),
  onlyMainContent: z.boolean().optional(),
  includeTags: z.array(z.string()).optional(),
  excludeTags: z.array(z.string()).optional(),
  headers: z.record(z.string()).optional(),
  waitFor: z.number().optional(),
  timeout: z.number().optional(),
  maxAge: z.number().optional(),
  storeInCache: z.boolean().optional(),
  useBrowser: z.enum(['auto', 'always', 'never']).optional(),
  respectRobotsTxt: z.boolean().optional(),
  followRedirects: z.boolean().optional(),
  includeFrontmatter: z.boolean().optional(),
  removeBase64Images: z.boolean().optional(),
  actions: z.array(z.any()).optional(),
  extract: z.object({ schema: z.record(z.unknown()).optional(), prompt: z.string().optional(), systemPrompt: z.string().optional() }).optional(),
  jsonOptions: z.object({ schema: z.record(z.unknown()).optional(), prompt: z.string().optional(), systemPrompt: z.string().optional() }).optional(),
  schema: z.record(z.unknown()).optional(),
  prompt: z.string().optional(),
  mobile: z.boolean().optional(),
  allowedDomains: z.array(z.string()).optional(),
  prohibitedDomains: z.array(z.string()).optional(),
});

export interface CreateApiAppOptions {
  engine: BrowserUsableEngine;
  webDistDir?: string;
  mcpProfile?: McpProfile;
}

export function createApiApp(options: CreateApiAppOptions): Hono {
  const { engine, mcpProfile = 'full' } = options;
  const app = new Hono();
  const sseTransports = new Map<string, SSEServerTransport>();
  const webDist = resolveWebDistDir(options.webDistDir);

  app.use('*', cors({ origin: '*', allowHeaders: ['*'], allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] }));

  // Global JSON body-size cap (5 MB) — mitigates oversized payload / schema validation DoS (GHSA-mrhx-c7xc-m3w5).
  // Multipart uploads (/v2/parse) enforce their own 25 MB limit inside the route handler.
  app.use('*', async (c, next) => {
    const ct = (c.req.header('content-type') ?? '').toLowerCase();
    if (!ct.includes('multipart/form-data')) {
      const cl = Number.parseInt(c.req.header('content-length') ?? '0', 10);
      if (Number.isFinite(cl) && cl > 5 * 1024 * 1024) {
        return c.json({ success: false, error: 'Request body exceeds 5 MB JSON limit' }, 413);
      }
    }
    return next();
  });

  // Optional Bearer / x-api-key auth (DISABLED by default — 100% free & zero-config!)
  app.use('/v2/*', async (c, next) => {
    const requiredKey = engine.config.apiKey;
    if (!requiredKey || c.req.path === '/v2/health' || c.req.path === '/v2/openapi.json') {
      return next();
    }
    const auth = c.req.header('authorization') ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const apiKeyHeader = c.req.header('x-api-key') ?? c.req.header('x-browserusable-api-key') ?? '';
    if (bearer === requiredKey || apiKeyHeader === requiredKey) {
      return next();
    }
    return c.json({ success: false, error: 'Unauthorized: invalid or missing API key' }, 401);
  });

  // Global clean error handler
  app.onError((err, c) => {
    return c.json({ success: false, error: err.message || 'Internal Server Error' }, 500);
  });

  // ---------------- HEALTH & META ----------------
  const healthPayload = () => ({
    status: 'ok',
    ok: true,
    service: 'browserusable',
    version: VERSION,
    free: true,
    apiKeyRequired: Boolean(engine.config.apiKey),
    remainingCredits: 'unlimited',
  });

  app.get('/health', (c) => c.json(healthPayload()));
  app.get('/v2/health', (c) => c.json(healthPayload()));
  app.get('/v2/openapi.json', (c) => c.json(buildOpenApiSpec()));
  app.get('/v2/doctor', async (c) => c.json(await engine.doctor()));
  app.get('/v2/mcp-tools', (c) => c.json({ profile: mcpProfile, tools: getToolCatalog(mcpProfile) }));

  // ---------------- SCRAPE ----------------
  const handleScrape = async (c: { req: { json(): Promise<unknown> }; json(d: unknown, s?: number): Response }, v1 = false) => {
    const body = await c.req.json();
    const parsed = scrapeSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ success: false, error: 'Invalid scrape request', details: parsed.error.flatten() }, 400);
    }
    const res = await engine.scrape({
      ...parsed.data,
      formats: parsed.data.formats as OutputFormat[] | undefined,
    });
    if (!res.success && res.metadata.statusCode === 0) {
      return c.json({ success: false, error: res.error, metadata: res.metadata }, 400);
    }
    // Firecrawl v2 returns { success: true, data: { markdown, metadata, ... } }
    if (v1) {
      return c.json({ success: res.success, data: res });
    }
    return c.json({
      success: res.success,
      data: {
        markdown: res.markdown,
        html: res.html,
        rawHtml: res.rawHtml,
        links: res.links,
        images: res.images,
        summary: res.summary,
        json: res.json,
        screenshot: res.screenshot,
        branding: res.branding,
        ax: res.ax,
        axElements: res.axElements,
        metadata: res.metadata,
        ...(res.warning ? { warning: res.warning } : {}),
        ...(res.warnings ? { warnings: res.warnings } : {}),
      },
      ...(res.error ? { error: res.error } : {}),
    });
  };

  app.post('/v2/scrape', (c) => handleScrape(c as never));
  app.post('/v1/scrape', (c) => handleScrape(c as never, true));

  // ---------------- INTERACT ----------------
  const parseInteractBody = (body: Record<string, unknown>, overrideScrapeId?: string): Parameters<BrowserUsableEngine['interact']>[0] => ({
    url: typeof body.url === 'string' ? body.url : undefined,
    scrapeId: overrideScrapeId ?? (typeof body.scrapeId === 'string' ? body.scrapeId : undefined),
    prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
    code: typeof body.code === 'string' ? body.code : undefined,
    actions: Array.isArray(body.actions) ? (body.actions as never) : undefined,
    profile: typeof body.profile === 'string' && body.profile.trim() ? body.profile.trim() : undefined,
    allowedDomains: Array.isArray(body.allowedDomains) ? body.allowedDomains.map(String) : undefined,
    prohibitedDomains: Array.isArray(body.prohibitedDomains) ? body.prohibitedDomains.map(String) : undefined,
    secrets: body.secrets && typeof body.secrets === 'object' ? (body.secrets as never) : undefined,
    tabAction:
      body.tabAction === 'list' || body.tabAction === 'new' || body.tabAction === 'switch' || body.tabAction === 'close'
        ? body.tabAction
        : undefined,
    tabId: typeof body.tabId === 'string' ? body.tabId : undefined,
    stateFormat:
      body.stateFormat === 'ax' || body.stateFormat === 'markdown' || body.stateFormat === 'both'
        ? body.stateFormat
        : undefined,
  });

  app.post('/v2/interact', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const res = await engine.interact(parseInteractBody(body));
    return c.json(res, res.success ? 200 : 400);
  });

  app.post('/v2/scrape/:scrapeId/interact', async (c) => {
    const scrapeId = c.req.param('scrapeId');
    const body = (await c.req.json()) as Record<string, unknown>;
    const res = await engine.interact(parseInteractBody(body, scrapeId));
    return c.json(res, res.success ? 200 : 400);
  });

  app.get('/v2/scrape/:scrapeId/interact', (c) => {
    const state = engine.getInteractState(c.req.param('scrapeId'));
    if (!state) return c.json({ success: false, error: 'Session not found' }, 404);
    return c.json({ success: true, session: state });
  });

  app.delete('/v2/scrape/:scrapeId/interact', (c) => {
    const scrapeId = c.req.param('scrapeId');
    const ok = engine.stopInteract(scrapeId);
    return c.json({ success: ok, scrapeId });
  });

  // ---------------- BROWSER PROFILES ----------------
  app.get('/v2/profiles', (c) => c.json({ success: true, profiles: engine.listProfiles() }));
  app.delete('/v2/profiles/:name', (c) => {
    const name = c.req.param('name');
    const ok = engine.deleteProfile(name);
    return c.json({ success: ok, name }, ok ? 200 : 404);
  });

  // ---------------- BATCH SCRAPE ----------------
  app.post('/v2/batch/scrape', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (!Array.isArray(body.urls) || body.urls.length === 0) {
      return c.json({ success: false, error: 'Provide non-empty "urls" array' }, 400);
    }
    const job = await engine.startBatchScrape({
      urls: body.urls.map(String),
      concurrency: typeof body.concurrency === 'number' ? body.concurrency : undefined,
      ignoreInvalidURLs: body.ignoreInvalidURLs !== false,
      webhook: typeof body.webhook === 'string' ? body.webhook : undefined,
      scrapeOptions: (body.scrapeOptions as Record<string, unknown> | undefined) ?? {
        formats: Array.isArray(body.formats) ? (body.formats as OutputFormat[]) : ['markdown'],
      },
    });
    const base = new URL(c.req.url).origin;
    return c.json({ success: true, id: job.id, url: `${base}/v2/batch/scrape/${job.id}` });
  });

  app.get('/v2/batch/scrape/:id', (c) => {
    const job = engine.getBatchJob(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Batch job not found' }, 404);
    return c.json(job);
  });

  app.get('/v2/batch/scrape/:id/errors', (c) => {
    const job = engine.getBatchJob(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Batch job not found' }, 404);
    return c.json({ errors: job.errors, robotsBlocked: [] });
  });

  app.delete('/v2/batch/scrape/:id', (c) => {
    const ok = engine.cancelBatchJob(c.req.param('id'));
    return c.json({ success: ok, status: ok ? 'cancelled' : 'not_found' }, ok ? 200 : 404);
  });

  // ---------------- MAP ----------------
  const handleMap = async (c: { req: { json(): Promise<unknown> }; json(d: unknown, s?: number): Response }) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.url !== 'string' || !body.url.trim()) {
      return c.json({ success: false, error: 'Provide "url"' }, 400);
    }
    const res = await engine.map({
      url: body.url,
      search: typeof body.search === 'string' ? body.search : undefined,
      limit: typeof body.limit === 'number' ? body.limit : undefined,
      includeSubdomains: Boolean(body.includeSubdomains),
      ignoreSitemap: Boolean(body.ignoreSitemap),
      ignoreQueryParameters: body.ignoreQueryParameters !== false,
      sitemapOnly: Boolean(body.sitemapOnly),
      includePaths: Array.isArray(body.includePaths) ? body.includePaths.map(String) : undefined,
      excludePaths: Array.isArray(body.excludePaths) ? body.excludePaths.map(String) : undefined,
      maxDepth: typeof body.maxDepth === 'number' ? body.maxDepth : undefined,
      allowedDomains: Array.isArray(body.allowedDomains) ? body.allowedDomains.map(String) : undefined,
      prohibitedDomains: Array.isArray(body.prohibitedDomains) ? body.prohibitedDomains.map(String) : undefined,
    });
    return c.json(res, res.success ? 200 : 400);
  };
  app.post('/v2/map', (c) => handleMap(c as never));
  app.post('/v1/map', (c) => handleMap(c as never));

  // ---------------- CRAWL ----------------
  const handleStartCrawl = async (c: { req: { json(): Promise<unknown>; url: string }; json(d: unknown, s?: number): Response }) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.url !== 'string' || !body.url.trim()) {
      return c.json({ success: false, error: 'Provide "url"' }, 400);
    }
    const job = await engine.startCrawl({
      url: body.url,
      limit: typeof body.limit === 'number' ? body.limit : 20,
      maxDiscoveryDepth: typeof body.maxDiscoveryDepth === 'number' ? body.maxDiscoveryDepth : undefined,
      maxDepth: typeof body.maxDepth === 'number' ? body.maxDepth : undefined,
      includePaths: Array.isArray(body.includePaths) ? body.includePaths.map(String) : undefined,
      excludePaths: Array.isArray(body.excludePaths) ? body.excludePaths.map(String) : undefined,
      allowExternalLinks: Boolean(body.allowExternalLinks),
      allowSubdomains: Boolean(body.allowSubdomains),
      crawlEntireDomain: Boolean(body.crawlEntireDomain),
      ignoreSitemap: Boolean(body.ignoreSitemap),
      ignoreQueryParameters: body.ignoreQueryParameters !== false,
      deduplicateSimilarURLs: body.deduplicateSimilarURLs !== false,
      delay: typeof body.delay === 'number' ? body.delay : undefined,
      concurrency: typeof body.concurrency === 'number' ? body.concurrency : undefined,
      respectRobotsTxt: typeof body.respectRobotsTxt === 'boolean' ? body.respectRobotsTxt : undefined,
      webhook: typeof body.webhook === 'string' ? body.webhook : undefined,
      scrapeOptions: body.scrapeOptions as Record<string, unknown> | undefined,
      allowedDomains: Array.isArray(body.allowedDomains) ? body.allowedDomains.map(String) : undefined,
      prohibitedDomains: Array.isArray(body.prohibitedDomains) ? body.prohibitedDomains.map(String) : undefined,
    });
    const base = new URL(c.req.url).origin;
    return c.json({ success: true, id: job.id, url: `${base}/v2/crawl/${job.id}` });
  };
  app.post('/v2/crawl', (c) => handleStartCrawl(c as never));
  app.post('/v1/crawl', (c) => handleStartCrawl(c as never));

  app.get('/v2/crawl/active', (c) => c.json({ success: true, crawls: engine.listActiveCrawls() }));

  app.get('/v2/crawl/:id', (c) => {
    const job = engine.getCrawlJob(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Crawl job not found' }, 404);
    const skip = Number.parseInt(c.req.query('skip') ?? '0', 10) || 0;
    const limit = Number.parseInt(c.req.query('limit') ?? '0', 10) || 0;
    if (limit > 0) {
      const slice = job.data.slice(skip, skip + limit);
      const hasMore = skip + limit < job.data.length;
      const next = hasMore ? `/v2/crawl/${job.id}?skip=${skip + limit}&limit=${limit}` : null;
      return c.json({ ...job, data: slice, next });
    }
    return c.json(job);
  });

  app.get('/v2/crawl/:id/errors', (c) => {
    const job = engine.getCrawlJob(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Crawl job not found' }, 404);
    return c.json({ errors: job.errors, robotsBlocked: [] });
  });

  app.delete('/v2/crawl/:id', (c) => {
    const ok = engine.cancelCrawl(c.req.param('id'));
    return c.json({ success: ok, status: ok ? 'cancelled' : 'not_found' }, ok ? 200 : 404);
  });

  // Live SSE crawl progress stream (bonus over polling!)
  app.get('/v2/crawl/:id/stream', (c) => {
    const id = c.req.param('id');
    const existing = engine.getCrawlJob(id);
    if (!existing) return c.json({ success: false, error: 'Crawl job not found' }, 404);

    return streamSSE(c, async (stream) => {
      await stream.writeSSE({
        event: 'status',
        data: JSON.stringify({
          type: 'status',
          jobId: id,
          status: existing.status,
          completed: existing.completed,
          total: existing.total,
          skipped: existing.skipped,
        }),
      });
      if (['completed', 'failed', 'cancelled'].includes(existing.status)) {
        await stream.writeSSE({ event: 'done', data: JSON.stringify({ type: 'done', status: existing.status, completed: existing.completed }) });
        return;
      }

      await new Promise<void>((resolve) => {
        const listener = async (ev: CrawlProgressEvent) => {
          try {
            await stream.writeSSE({ event: ev.type, data: JSON.stringify(ev) });
            if (ev.type === 'done') {
              engine.crawler.events.off(`crawl:${id}`, listener);
              resolve();
            }
          } catch {
            engine.crawler.events.off(`crawl:${id}`, listener);
            resolve();
          }
        };
        engine.crawler.events.on(`crawl:${id}`, listener);
        c.req.raw.signal.addEventListener('abort', () => {
          engine.crawler.events.off(`crawl:${id}`, listener);
          resolve();
        });
      });
    });
  });

  // ---------------- SEARCH ----------------
  const handleSearch = async (c: { req: { json(): Promise<unknown> }; json(d: unknown, s?: number): Response }) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.query !== 'string' || !body.query.trim()) {
      return c.json({ success: false, error: 'Provide "query"' }, 400);
    }
    const res = await engine.search({
      query: body.query,
      limit: typeof body.limit === 'number' ? body.limit : 10,
      categories: Array.isArray(body.categories) ? (body.categories as SearchCategory[]) : undefined,
      lang: typeof body.lang === 'string' ? body.lang : undefined,
      country: typeof body.country === 'string' ? body.country : undefined,
      scrapeOptions: body.scrapeOptions as Record<string, unknown> | undefined,
    });
    return c.json(res);
  };
  app.post('/v2/search', (c) => handleSearch(c as never));
  app.post('/v1/search', (c) => handleSearch(c as never));

  // ---------------- PARSE (JSON or Multipart upload) ----------------
  app.post('/v2/parse', async (c) => {
    const ct = c.req.header('content-type') ?? '';
    if (ct.includes('multipart/form-data')) {
      const form = await c.req.formData();
      const file = form.get('file');
      if (!file || !(file instanceof File)) {
        return c.json({ success: false, error: 'Missing "file" in multipart form upload' }, 400);
      }
      if (file.size > 25 * 1024 * 1024) {
        return c.json({ success: false, error: 'File exceeds 25 MB limit' }, 413);
      }
      const arrBuf = await file.arrayBuffer();
      const base64 = Buffer.from(arrBuf).toString('base64');
      const res = await engine.parse({
        contentBase64: base64,
        filename: file.name,
        mimeType: file.type || undefined,
      });
      return c.json(res, res.success ? 200 : 400);
    }
    const body = (await c.req.json()) as Record<string, unknown>;
    const res = await engine.parse({
      url: typeof body.url === 'string' ? body.url : undefined,
      filePath: typeof body.filePath === 'string' ? body.filePath : undefined,
      contentBase64: typeof body.contentBase64 === 'string' ? body.contentBase64 : undefined,
      filename: typeof body.filename === 'string' ? body.filename : undefined,
      mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
      maxPages: typeof body.maxPages === 'number' ? body.maxPages : undefined,
    });
    return c.json(res, res.success ? 200 : 400);
  });

  // ---------------- EXTRACT ----------------
  app.post('/v2/extract', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const urls = Array.isArray(body.urls) ? body.urls.map(String) : [];
    const res = await engine.extract({
      urls,
      schema: body.schema as Record<string, unknown> | undefined,
      prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
      systemPrompt: typeof body.systemPrompt === 'string' ? body.systemPrompt : undefined,
      enableWebSearch: Boolean(body.enableWebSearch),
    });
    return c.json(res, res.success ? 200 : 400);
  });

  // ---------------- AGENT ----------------
  app.post('/v2/agent', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
      return c.json({ success: false, error: 'Provide "prompt"' }, 400);
    }
    const opts = {
      prompt: body.prompt,
      urls: Array.isArray(body.urls) ? body.urls.map(String) : undefined,
      schema: body.schema as Record<string, unknown> | undefined,
      maxPages: typeof body.maxPages === 'number' ? body.maxPages : undefined,
      effort: (body.effort as 'low' | 'medium' | 'high' | undefined) ?? 'medium',
      categories: Array.isArray(body.categories) ? (body.categories as SearchCategory[]) : undefined,
      allowedDomains: Array.isArray(body.allowedDomains) ? body.allowedDomains.map(String) : undefined,
      prohibitedDomains: Array.isArray(body.prohibitedDomains) ? body.prohibitedDomains.map(String) : undefined,
    };
    if (body.wait === true) {
      const job = await engine.runAgent(opts);
      return c.json(job, job.status === 'failed' ? 500 : 200);
    }
    const job = await engine.startAgent(opts);
    return c.json({ success: true, id: job.id, status: job.status });
  });

  app.get('/v2/agent/:id', (c) => {
    const job = engine.getAgentJob(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Agent job not found' }, 404);
    return c.json(job);
  });

  // ---------------- SPECIALIZED FREE SOURCES ----------------
  app.post('/v2/developer/search', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.query !== 'string' || !body.query.trim()) {
      return c.json({ success: false, error: 'Provide "query"' }, 400);
    }
    return c.json(await engine.developerSearch(body.query, typeof body.limit === 'number' ? body.limit : 12));
  });

  app.post('/v2/gov/search', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.query !== 'string' || !body.query.trim()) {
      return c.json({ success: false, error: 'Provide "query"' }, 400);
    }
    return c.json(await engine.govSearch(body.query, typeof body.limit === 'number' ? body.limit : 10));
  });

  app.post('/v2/research/search', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.query !== 'string' || !body.query.trim()) {
      return c.json({ success: false, error: 'Provide "query"' }, 400);
    }
    return c.json(await engine.researchSearchPapers(body.query, typeof body.limit === 'number' ? body.limit : 10));
  });

  app.post('/v2/research/paper', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.identifier !== 'string' || !body.identifier.trim()) {
      return c.json({ success: false, error: 'Provide "identifier"' }, 400);
    }
    const res = await engine.researchInspectPaper(body.identifier);
    return c.json(res, res.success ? 200 : 404);
  });

  app.post('/v2/research/read', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.identifier !== 'string' || !body.identifier.trim()) {
      return c.json({ success: false, error: 'Provide "identifier"' }, 400);
    }
    const res = await engine.researchReadPaper(body.identifier);
    return c.json(res, res.success ? 200 : 404);
  });

  app.post('/v2/research/related', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.identifier !== 'string' || !body.identifier.trim()) {
      return c.json({ success: false, error: 'Provide "identifier"' }, 400);
    }
    const res = await engine.researchRelatedPapers(body.identifier, typeof body.limit === 'number' ? body.limit : 8);
    return c.json(res, res.success ? 200 : 404);
  });

  app.post('/v2/research/protein', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.query !== 'string' || !body.query.trim()) {
      return c.json({ success: false, error: 'Provide "query"' }, 400);
    }
    const res = await engine.researchLookupProtein(body.query);
    return c.json(res, res.success ? 200 : 404);
  });

  // ---------------- MONITORS ----------------
  app.get('/v2/monitors', (c) => c.json({ success: true, monitors: engine.listMonitors() }));

  app.post('/v2/monitors', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.url !== 'string' || !body.url.trim()) {
      return c.json({ success: false, error: 'Provide "url"' }, 400);
    }
    const m = engine.createMonitor({
      name: typeof body.name === 'string' ? body.name : undefined,
      url: body.url,
      intervalSeconds: typeof body.intervalSeconds === 'number' ? body.intervalSeconds : 3600,
      enabled: body.enabled !== false,
      onlyMainContent: body.onlyMainContent !== false,
      selector: typeof body.selector === 'string' ? body.selector : undefined,
      webhook: typeof body.webhook === 'string' ? body.webhook : undefined,
      tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
    });
    return c.json({ success: true, monitor: m }, 201);
  });

  app.get('/v2/monitors/:id', (c) => {
    const m = engine.getMonitor(c.req.param('id'));
    if (!m) return c.json({ success: false, error: 'Monitor not found' }, 404);
    return c.json({ success: true, monitor: m });
  });

  app.patch('/v2/monitors/:id', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const updated = engine.updateMonitor(c.req.param('id'), {
      name: typeof body.name === 'string' ? body.name : undefined,
      url: typeof body.url === 'string' ? body.url : undefined,
      intervalSeconds: typeof body.intervalSeconds === 'number' ? body.intervalSeconds : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      onlyMainContent: typeof body.onlyMainContent === 'boolean' ? body.onlyMainContent : undefined,
      selector: typeof body.selector === 'string' ? body.selector : undefined,
      webhook: typeof body.webhook === 'string' ? body.webhook : undefined,
      tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
    });
    if (!updated) return c.json({ success: false, error: 'Monitor not found' }, 404);
    return c.json({ success: true, monitor: updated });
  });

  app.delete('/v2/monitors/:id', (c) => {
    const ok = engine.deleteMonitor(c.req.param('id'));
    return c.json({ success: ok }, ok ? 200 : 404);
  });

  app.post('/v2/monitors/:id/run', async (c) => {
    try {
      const check = await engine.runMonitor(c.req.param('id'));
      return c.json({ success: true, check });
    } catch (err) {
      return c.json({ success: false, error: (err as Error).message }, 404);
    }
  });

  app.get('/v2/monitors/:id/checks', (c) => {
    const limit = Number.parseInt(c.req.query('limit') ?? '50', 10) || 50;
    return c.json({ success: true, checks: engine.listMonitorChecks(c.req.param('id'), limit) });
  });

  app.get('/v2/monitors/:id/checks/:checkId', (c) => {
    const check = engine.getMonitorCheck(c.req.param('id'), c.req.param('checkId'));
    if (!check) return c.json({ success: false, error: 'Check not found' }, 404);
    return c.json({ success: true, check });
  });

  // ---------------- SKILLS, USAGE, JOBS, CACHE, FEEDBACK ----------------
  app.get('/v2/skills', (c) => c.json({ success: true, skills: engine.listSkills() }));
  app.post('/v2/skills', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (!body.name || !body.description || !body.content) {
      return c.json({ success: false, error: 'name, description, and content are required' }, 400);
    }
    const skill = engine.saveSkill({
      name: String(body.name),
      description: String(body.description),
      content: String(body.content),
      domain: typeof body.domain === 'string' ? body.domain : undefined,
      tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
    });
    return c.json({ success: true, skill }, 201);
  });
  app.delete('/v2/skills/:id', (c) => {
    const ok = engine.deleteSkill(c.req.param('id'));
    return c.json({ success: ok }, ok ? 200 : 404);
  });

  const handleUsage = (c: { req: { query(k: string): string | undefined }; json(d: unknown): Response }) => {
    const days = Number.parseInt(c.req.query('days') ?? '30', 10) || 30;
    const summary = engine.getUsageSummary(days);
    return c.json({
      success: true,
      data: {
        ...summary,
      },
      ...summary,
    });
  };
  app.get('/v2/team/credit-usage', (c) => handleUsage(c as never));
  app.get('/v2/team/credit-usage/historical', (c) => handleUsage(c as never));
  app.get('/v2/usage', (c) => handleUsage(c as never));

  app.get('/v2/jobs', (c) => {
    const type = c.req.query('type') as 'crawl' | 'batch' | 'agent' | undefined;
    const jobs = engine.listJobs(type, 50).map((j) => {
      if (j.type === 'crawl') {
        return { id: j.id, type: j.type, url: j.url, status: j.status, completed: j.completed, total: j.total, createdAt: j.createdAt };
      }
      if (j.type === 'batch') {
        return { id: j.id, type: j.type, status: j.status, completed: j.completed, total: j.total, createdAt: j.createdAt };
      }
      return { id: j.id, type: j.type, prompt: j.prompt, status: j.status, steps: j.steps.length, createdAt: j.createdAt };
    });
    return c.json({ success: true, jobs });
  });

  app.get('/v2/cache', (c) => c.json({ success: true, ...engine.getCacheStats() }));
  app.delete('/v2/cache', (c) => c.json({ success: true, cleared: engine.clearCache() }));
  app.post('/v2/feedback', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    return c.json(engine.recordFeedback(String(body.kind ?? 'general'), body));
  });

  // ---------------- EMBEDDED MCP (Streamable HTTP & SSE) ----------------
  const handleStreamableMcp = async (c: { env: { incoming: IncomingMessage; outgoing: ServerResponse } }) => {
    const server = createBrowserUsableMcpServer(engine, { profile: mcpProfile });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    await transport.handleRequest(c.env.incoming, c.env.outgoing);
    c.env.outgoing.on('close', () => {
      void transport.close();
      void server.close();
    });
  };

  app.all('/mcp', async (c) => {
    await handleStreamableMcp(c as unknown as { env: { incoming: IncomingMessage; outgoing: ServerResponse } });
    return RESPONSE_ALREADY_SENT;
  });
  app.all('/v2/mcp', async (c) => {
    await handleStreamableMcp(c as unknown as { env: { incoming: IncomingMessage; outgoing: ServerResponse } });
    return RESPONSE_ALREADY_SENT;
  });

  app.get('/sse', async (c) => {
    const env = (c as unknown as { env: { incoming: IncomingMessage; outgoing: ServerResponse } }).env;
    const sse = new SSEServerTransport('/messages', env.outgoing);
    const sid = sse.sessionId || crypto.randomUUID();
    sseTransports.set(sid, sse);
    env.outgoing.on('close', () => sseTransports.delete(sid));
    const server = createBrowserUsableMcpServer(engine, { profile: mcpProfile });
    await server.connect(sse);
    return RESPONSE_ALREADY_SENT;
  });

  app.post('/messages', async (c) => {
    const sid = c.req.query('sessionId') ?? '';
    const sse = sseTransports.get(sid);
    if (!sse) return c.json({ error: 'SSE session not found' }, 404);
    const env = (c as unknown as { env: { incoming: IncomingMessage; outgoing: ServerResponse } }).env;
    await sse.handlePostMessage(env.incoming, env.outgoing);
    return RESPONSE_ALREADY_SENT;
  });

  // ---------------- STATIC WEB PLAYGROUND ----------------
  if (webDist) {
    app.get('*', (c) => {
      const reqPath = c.req.path;
      if (reqPath.startsWith('/v2/') || reqPath.startsWith('/v1/')) {
        return c.json({ success: false, error: `Route not found: ${reqPath}` }, 404);
      }
      const asset = safeReadStatic(webDist, reqPath);
      if (asset) {
        return new Response(new Uint8Array(asset.data), {
          headers: { 'Content-Type': asset.contentType },
        });
      }
      // SPA fallback for frontend routes
      if (!path.extname(reqPath)) {
        const index = safeReadStatic(webDist, '/index.html');
        if (index) {
          return new Response(new Uint8Array(index.data), {
            headers: { 'Content-Type': index.contentType },
          });
        }
      }
      return c.text('Not Found', 404);
    });
  } else {
    app.get('/', (c) =>
      c.json({
        name: 'BrowserUsable API',
        version: VERSION,
        docs: '/v2/openapi.json',
        health: '/health',
        mcp: '/mcp',
        note: 'Build @browserusable/web to enable the interactive playground UI at /.',
      })
    );
  }

  return app;
}

export interface StartApiServerOptions {
  port?: number;
  host?: string;
  engineOverrides?: Partial<BrowserUsableConfig>;
  webDistDir?: string;
  mcpProfile?: McpProfile;
}

export async function startApiServer(options: StartApiServerOptions = {}) {
  const port = options.port ?? Number.parseInt(process.env.PORT ?? '3002', 10);
  const host = options.host ?? process.env.HOST ?? '0.0.0.0';
  const engine = await BrowserUsableEngine.create(options.engineOverrides);
  const app = createApiApp({ engine, webDistDir: options.webDistDir, mcpProfile: options.mcpProfile });

  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const s = serve({ fetch: app.fetch, port, hostname: host }, () => resolve(s));
    s.on('error', reject);
  });
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : port;
  return { server, app, engine, port: actualPort, host };
}
