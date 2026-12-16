import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import {
  BrowserUsableEngine,
  VERSION,
  type BrowserUsableConfig,
  type CrawlProgressEvent,
  type OutputFormat,
  type SearchCategory,
} from '@browserusable/core';
import { createMcpNodeHandler, getToolCatalog, type McpProfile } from '@browserusable/mcp';
import { buildOpenApiSpec } from './openapi.js';
import { SlidingWindowRateLimiter } from './middleware/rate-limit.js';
import { registerSessionRoutes } from './routes/sessions.js';
import { resolveWebDistDir, safeReadStatic } from './static.js';

const scrapeSchema = z.object({
  url: z.string().min(1),
  formats: z.array(z.string()).optional(),
  onlyMainContent: z.boolean().optional(),
  includeTags: z.array(z.string()).optional(),
  excludeTags: z.array(z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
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
  extract: z
    .object({
      schema: z.record(z.string(), z.unknown()).optional(),
      prompt: z.string().optional(),
      systemPrompt: z.string().optional(),
    })
    .optional(),
  jsonOptions: z
    .object({
      schema: z.record(z.string(), z.unknown()).optional(),
      prompt: z.string().optional(),
      systemPrompt: z.string().optional(),
    })
    .optional(),
  schema: z.record(z.string(), z.unknown()).optional(),
  prompt: z.string().optional(),
  mobile: z.boolean().optional(),
  allowedDomains: z.array(z.string()).optional(),
  prohibitedDomains: z.array(z.string()).optional(),
});

const requestMetaStorage = new AsyncLocalStorage<{ remoteAddress?: string }>();

function resolveRateLimitKey(opts: {
  apiKeyToken: string;
  remoteAddress?: string;
  forwardedFor?: string;
  trustProxy: boolean;
}): string {
  if (opts.apiKeyToken) {
    const hash = crypto.createHash('sha256').update(opts.apiKeyToken).digest('hex').slice(0, 16);
    return `key:${hash}`;
  }
  if (opts.trustProxy && opts.forwardedFor) {
    const first = opts.forwardedFor.split(',')[0]?.trim();
    if (first) return `ip:${first}`;
  }
  return `ip:${opts.remoteAddress || 'anonymous'}`;
}

export interface CreateApiAppOptions {
  engine: BrowserUsableEngine;
  webDistDir?: string;
  mcpProfile?: McpProfile;
  rateLimiter?: SlidingWindowRateLimiter;
}

export function createApiApp(options: CreateApiAppOptions): Hono {
  const { engine, mcpProfile = 'full' } = options;
  const app = new Hono();
  const webDist = resolveWebDistDir(options.webDistDir);

  const allowedOrigins = new Set(engine.config.corsOrigins ?? []);
  app.use(
    '*',
    cors({
      origin: (origin, c) => {
        if (!origin) return '';
        if (allowedOrigins.has('*') || allowedOrigins.has(origin)) return origin;
        try {
          const reqOrigin = new URL(c.req.url).origin;
          if (origin === reqOrigin) return origin;
        } catch {
          // ignore
        }
        return '';
      },
      allowHeaders: [
        'Content-Type',
        'Authorization',
        'X-API-Key',
        'X-BrowserUsable-API-Key',
        'Mcp-Session-Id',
      ],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    })
  );

  // Global streaming JSON body-size cap (5 MB) — catches both Content-Length and chunked transfers
  // without Content-Length (mitigates oversized payload / schema validation DoS, GHSA-mrhx-c7xc-m3w5).
  // Multipart uploads (/api/v1/parse) enforce their own 25 MB limit inside the route handler.
  const MAX_JSON_BYTES = 5 * 1024 * 1024;
  app.use('*', async (c, next) => {
    const ct = (c.req.header('content-type') ?? '').toLowerCase();
    const method = c.req.method.toUpperCase();
    const isJsonCandidate =
      !ct.includes('multipart/form-data') &&
      (method === 'POST' || method === 'PUT' || method === 'PATCH') &&
      c.req.path !== '/mcp' &&
      c.req.path !== '/messages';
    if (isJsonCandidate) {
      const cl = Number.parseInt(c.req.header('content-length') ?? '0', 10);
      if (Number.isFinite(cl) && cl > MAX_JSON_BYTES) {
        return c.json({ success: false, error: 'Request body exceeds 5 MB JSON limit' }, 413);
      }
      if (c.req.raw.body) {
        const reader = c.req.raw.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > MAX_JSON_BYTES) {
              await reader.cancel().catch(() => undefined);
              return c.json({ success: false, error: 'Request body exceeds 5 MB JSON limit' }, 413);
            }
            chunks.push(value);
          }
        }
        const buf = Buffer.concat(chunks.map((ch) => Buffer.from(ch)));
        const rawText = buf.toString('utf8');
        // Cache parsed JSON via Hono's body parser override so route handlers don't re-read the consumed stream
        Object.defineProperty(c.req, 'json', {
          configurable: true,
          value: async () => (rawText ? JSON.parse(rawText) : {}),
        });
      }
    }
    return next();
  });

  // Optional Bearer / x-api-key auth + sliding-window rate limiter (DISABLED by default — zero-config local use!)
  const apiRateLimiter =
    options.rateLimiter ?? new SlidingWindowRateLimiter(engine.config.rateLimitPerMinute ?? 0);
  app.use('/api/v1/*', async (c, next) => {
    const requiredKey = engine.config.apiKey;
    const isPublic = c.req.path === '/api/v1/health' || c.req.path === '/api/v1/openapi.json';
    const auth = c.req.header('authorization') ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const apiKeyHeader = c.req.header('x-api-key') ?? c.req.header('x-browserusable-api-key') ?? '';
    if (requiredKey && !isPublic && bearer !== requiredKey && apiKeyHeader !== requiredKey) {
      return c.json({ success: false, error: 'Unauthorized: invalid or missing API key' }, 401);
    }
    if (!isPublic && (engine.config.rateLimitPerMinute ?? 0) > 0) {
      const incoming = (c.env as { incoming?: http.IncomingMessage } | undefined)?.incoming;
      const remoteAddress = requestMetaStorage.getStore()?.remoteAddress ?? incoming?.socket?.remoteAddress;
      const rateKey = resolveRateLimitKey({
        // Only key on apiKeyToken when API key auth is configured AND matched; otherwise
        // unauthenticated callers could rotate bogus Bearer/x-api-key headers to bypass limits.
        apiKeyToken:
          requiredKey && (bearer === requiredKey || apiKeyHeader === requiredKey)
            ? bearer || apiKeyHeader
            : '',
        remoteAddress,
        forwardedFor: c.req.header('x-forwarded-for'),
        trustProxy: Boolean(engine.config.trustProxy),
      });
      const decision = apiRateLimiter.check(rateKey);
      if (!decision.allowed) {
        c.header('Retry-After', String(decision.retryAfterSec));
        return c.json({ success: false, error: 'Rate limit exceeded. Try again later.' }, 429);
      }
    }
    return next();
  });

  // Global clean error handler
  app.onError((err, c) => {
    if (err instanceof SyntaxError && err.message.toLowerCase().includes('json')) {
      return c.json({ success: false, error: 'Invalid JSON request body' }, 400);
    }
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
    quotaMode: 'unlimited',
  });

  app.get('/health', (c) => c.json(healthPayload()));
  app.get('/api/v1/health', (c) => c.json(healthPayload()));
  app.get('/api/v1/openapi.json', (c) => c.json(buildOpenApiSpec()));
  app.get('/api/v1/doctor', async (c) => c.json(await engine.doctor()));
  app.get('/api/v1/mcp-tools', (c) => c.json({ profile: mcpProfile, tools: getToolCatalog(mcpProfile) }));

  // ---------------- SCRAPE ----------------
  const handleScrape = async (c: {
    req: { json(): Promise<unknown> };
    json(d: unknown, s?: number): Response;
  }) => {
    const body = await c.req.json();
    const parsed = scrapeSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { success: false, error: 'Invalid scrape request', details: z.flattenError(parsed.error) },
        400
      );
    }
    const res = await engine.scrape({
      ...parsed.data,
      formats: parsed.data.formats as OutputFormat[] | undefined,
    });
    if (!res.success && res.metadata.statusCode === 0) {
      return c.json({ success: false, error: res.error, metadata: res.metadata }, 400);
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

  app.post('/api/v1/scrape', (c) => handleScrape(c as never));

  // ---------------- INTERACT & PROFILES ----------------
  registerSessionRoutes(app, engine);

  // ---------------- BATCH SCRAPE ----------------
  app.post('/api/v1/batch', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (!Array.isArray(body.urls) || body.urls.length === 0) {
      return c.json({ success: false, error: 'Provide non-empty "urls" array' }, 400);
    }
    try {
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
      return c.json({ success: true, id: job.id, url: `${base}/api/v1/batch/${job.id}` });
    } catch (err) {
      return c.json({ success: false, error: (err as Error).message }, 400);
    }
  });

  app.get('/api/v1/batch/:id', (c) => {
    const job = engine.getBatchJob(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Batch job not found' }, 404);
    return c.json(job);
  });

  app.get('/api/v1/batch/:id/errors', (c) => {
    const job = engine.getBatchJob(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Batch job not found' }, 404);
    return c.json({ errors: job.errors, robotsBlocked: [] });
  });

  app.delete('/api/v1/batch/:id', (c) => {
    const ok = engine.cancelBatchJob(c.req.param('id'));
    return c.json({ success: ok, status: ok ? 'cancelled' : 'not_found' }, ok ? 200 : 404);
  });

  // ---------------- MAP ----------------
  const handleMap = async (c: {
    req: { json(): Promise<unknown> };
    json(d: unknown, s?: number): Response;
  }) => {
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
      prohibitedDomains: Array.isArray(body.prohibitedDomains)
        ? body.prohibitedDomains.map(String)
        : undefined,
    });
    return c.json(res, res.success ? 200 : 400);
  };
  app.post('/api/v1/map', (c) => handleMap(c as never));

  // ---------------- CRAWL ----------------
  const handleStartCrawl = async (c: {
    req: { json(): Promise<unknown>; url: string };
    json(d: unknown, s?: number): Response;
  }) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.url !== 'string' || !body.url.trim()) {
      return c.json({ success: false, error: 'Provide "url"' }, 400);
    }
    try {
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
        prohibitedDomains: Array.isArray(body.prohibitedDomains)
          ? body.prohibitedDomains.map(String)
          : undefined,
      });
      const base = new URL(c.req.url).origin;
      return c.json({ success: true, id: job.id, url: `${base}/api/v1/crawl/${job.id}` });
    } catch (err) {
      return c.json({ success: false, error: (err as Error).message }, 400);
    }
  };
  app.post('/api/v1/crawl', (c) => handleStartCrawl(c as never));

  app.get('/api/v1/crawl/active', (c) => c.json({ success: true, crawls: engine.listActiveCrawls() }));

  app.get('/api/v1/crawl/:id', (c) => {
    const job = engine.getCrawlJob(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Crawl job not found' }, 404);
    const skip = Number.parseInt(c.req.query('skip') ?? '0', 10) || 0;
    const limit = Number.parseInt(c.req.query('limit') ?? '0', 10) || 0;
    if (limit > 0) {
      const slice = job.data.slice(skip, skip + limit);
      const hasMore = skip + limit < job.data.length;
      const next = hasMore ? `/api/v1/crawl/${job.id}?skip=${skip + limit}&limit=${limit}` : null;
      return c.json({ ...job, data: slice, next });
    }
    return c.json(job);
  });

  app.get('/api/v1/crawl/:id/errors', (c) => {
    const job = engine.getCrawlJob(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Crawl job not found' }, 404);
    return c.json({ errors: job.errors, robotsBlocked: [] });
  });

  app.delete('/api/v1/crawl/:id', (c) => {
    const ok = engine.cancelCrawl(c.req.param('id'));
    return c.json({ success: ok, status: ok ? 'cancelled' : 'not_found' }, ok ? 200 : 404);
  });

  // Live SSE crawl progress stream (attach listener before checking status to avoid completion race)
  app.get('/api/v1/crawl/:id/stream', (c) => {
    const id = c.req.param('id');
    const existing = engine.getCrawlJob(id);
    if (!existing) return c.json({ success: false, error: 'Crawl job not found' }, 404);

    return streamSSE(c, async (stream) => {
      let done = false;
      let resolveDone: (() => void) | null = null;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const finish = () => {
        if (done) return;
        done = true;
        engine.crawler.events.off(`crawl:${id}`, listener);
        resolveDone?.();
      };
      const listener = async (ev: CrawlProgressEvent) => {
        if (done) return;
        try {
          await stream.writeSSE({ event: ev.type, data: JSON.stringify(ev) });
          if (ev.type === 'done') finish();
        } catch {
          finish();
        }
      };

      // Subscribe FIRST before checking current status so a 'done' event emitted mid-write cannot be missed
      engine.crawler.events.on(`crawl:${id}`, listener);
      c.req.raw.signal.addEventListener('abort', finish, { once: true });

      const current = engine.getCrawlJob(id) ?? existing;
      await stream.writeSSE({
        event: 'status',
        data: JSON.stringify({
          type: 'status',
          jobId: id,
          status: current.status,
          completed: current.completed,
          total: current.total,
          skipped: current.skipped,
        }),
      });
      if (['completed', 'failed', 'cancelled'].includes(current.status)) {
        if (!done) {
          await stream.writeSSE({
            event: 'done',
            data: JSON.stringify({ type: 'done', status: current.status, completed: current.completed }),
          });
        }
        finish();
        return;
      }

      await donePromise;
    });
  });

  // ---------------- SEARCH ----------------
  const handleSearch = async (c: {
    req: { json(): Promise<unknown> };
    json(d: unknown, s?: number): Response;
  }) => {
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
  app.post('/api/v1/search', (c) => handleSearch(c as never));

  // ---------------- PARSE (JSON or Multipart upload) ----------------
  const MAX_MULTIPART_FILE_BYTES = 25 * 1024 * 1024;
  const MAX_MULTIPART_TOTAL_BYTES = 26 * 1024 * 1024; // 25 MB file + 1 MB multipart framing allowance
  app.post('/api/v1/parse', async (c) => {
    const ct = c.req.header('content-type') ?? '';
    if (ct.includes('multipart/form-data')) {
      const cl = Number.parseInt(c.req.header('content-length') ?? '0', 10);
      if (Number.isFinite(cl) && cl > MAX_MULTIPART_TOTAL_BYTES) {
        return c.json({ success: false, error: 'Multipart upload exceeds 25 MB limit' }, 413);
      }
      let form: FormData;
      if (c.req.raw.body) {
        const reader = c.req.raw.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > MAX_MULTIPART_TOTAL_BYTES) {
              await reader.cancel().catch(() => undefined);
              return c.json({ success: false, error: 'Multipart upload exceeds 25 MB limit' }, 413);
            }
            chunks.push(value);
          }
        }
        const boundedBuf = Buffer.concat(chunks.map((ch) => Buffer.from(ch)));
        const boundedReq = new Request(c.req.raw.url, {
          method: 'POST',
          headers: { 'Content-Type': ct },
          body: new Uint8Array(boundedBuf),
        });
        form = await boundedReq.formData();
      } else {
        form = await c.req.formData();
      }
      const file = form.get('file');
      if (!file || !(file instanceof File)) {
        return c.json({ success: false, error: 'Missing "file" in multipart form upload' }, 400);
      }
      if (file.size > MAX_MULTIPART_FILE_BYTES) {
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
  app.post('/api/v1/extract', async (c) => {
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
  app.post('/api/v1/agent', async (c) => {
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
      prohibitedDomains: Array.isArray(body.prohibitedDomains)
        ? body.prohibitedDomains.map(String)
        : undefined,
    };
    if (body.wait === true) {
      const job = await engine.runAgent(opts);
      return c.json(job, job.status === 'failed' ? 500 : 200);
    }
    const job = await engine.startAgent(opts);
    return c.json({ success: true, id: job.id, status: job.status });
  });

  app.get('/api/v1/agent/:id', (c) => {
    const job = engine.getAgentJob(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Agent job not found' }, 404);
    return c.json(job);
  });

  // ---------------- SPECIALIZED FREE SOURCES ----------------
  app.post('/api/v1/sources/developer', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.query !== 'string' || !body.query.trim()) {
      return c.json({ success: false, error: 'Provide "query"' }, 400);
    }
    return c.json(await engine.developerSearch(body.query, typeof body.limit === 'number' ? body.limit : 12));
  });

  app.post('/api/v1/sources/gov', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.query !== 'string' || !body.query.trim()) {
      return c.json({ success: false, error: 'Provide "query"' }, 400);
    }
    return c.json(await engine.govSearch(body.query, typeof body.limit === 'number' ? body.limit : 10));
  });

  app.post('/api/v1/sources/papers', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.query !== 'string' || !body.query.trim()) {
      return c.json({ success: false, error: 'Provide "query"' }, 400);
    }
    return c.json(
      await engine.researchSearchPapers(body.query, typeof body.limit === 'number' ? body.limit : 10)
    );
  });

  app.post('/api/v1/sources/paper', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.identifier !== 'string' || !body.identifier.trim()) {
      return c.json({ success: false, error: 'Provide "identifier"' }, 400);
    }
    const res = await engine.researchInspectPaper(body.identifier);
    return c.json(res, res.success ? 200 : 404);
  });

  app.post('/api/v1/sources/paper/read', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.identifier !== 'string' || !body.identifier.trim()) {
      return c.json({ success: false, error: 'Provide "identifier"' }, 400);
    }
    const res = await engine.researchReadPaper(body.identifier);
    return c.json(res, res.success ? 200 : 404);
  });

  app.post('/api/v1/sources/paper/related', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.identifier !== 'string' || !body.identifier.trim()) {
      return c.json({ success: false, error: 'Provide "identifier"' }, 400);
    }
    const res = await engine.researchRelatedPapers(
      body.identifier,
      typeof body.limit === 'number' ? body.limit : 8
    );
    return c.json(res, res.success ? 200 : 404);
  });

  app.post('/api/v1/sources/protein', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.query !== 'string' || !body.query.trim()) {
      return c.json({ success: false, error: 'Provide "query"' }, 400);
    }
    const res = await engine.researchLookupProtein(body.query);
    return c.json(res, res.success ? 200 : 404);
  });

  // ---------------- MONITORS ----------------
  app.get('/api/v1/monitors', (c) => c.json({ success: true, monitors: engine.listMonitors() }));

  app.post('/api/v1/monitors', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.url !== 'string' || !body.url.trim()) {
      return c.json({ success: false, error: 'Provide "url"' }, 400);
    }
    try {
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
    } catch (err) {
      return c.json({ success: false, error: (err as Error).message }, 400);
    }
  });

  app.get('/api/v1/monitors/:id', (c) => {
    const m = engine.getMonitor(c.req.param('id'));
    if (!m) return c.json({ success: false, error: 'Monitor not found' }, 404);
    return c.json({ success: true, monitor: m });
  });

  app.patch('/api/v1/monitors/:id', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    try {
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
    } catch (err) {
      return c.json({ success: false, error: (err as Error).message }, 400);
    }
  });

  app.delete('/api/v1/monitors/:id', (c) => {
    const ok = engine.deleteMonitor(c.req.param('id'));
    return c.json({ success: ok }, ok ? 200 : 404);
  });

  app.post('/api/v1/monitors/:id/run', async (c) => {
    try {
      const check = await engine.runMonitor(c.req.param('id'));
      return c.json({ success: true, check });
    } catch (err) {
      return c.json({ success: false, error: (err as Error).message }, 404);
    }
  });

  app.get('/api/v1/monitors/:id/checks', (c) => {
    const limit = Number.parseInt(c.req.query('limit') ?? '50', 10) || 50;
    return c.json({ success: true, checks: engine.listMonitorChecks(c.req.param('id'), limit) });
  });

  app.get('/api/v1/monitors/:id/checks/:checkId', (c) => {
    const check = engine.getMonitorCheck(c.req.param('id'), c.req.param('checkId'));
    if (!check) return c.json({ success: false, error: 'Check not found' }, 404);
    return c.json({ success: true, check });
  });

  // ---------------- SKILLS, USAGE, JOBS, CACHE, FEEDBACK ----------------
  app.get('/api/v1/skills', (c) => c.json({ success: true, skills: engine.listSkills() }));
  app.post('/api/v1/skills', async (c) => {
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
  app.delete('/api/v1/skills/:id', (c) => {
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
  app.get('/api/v1/usage', (c) => handleUsage(c as never));

  app.get('/api/v1/jobs', (c) => {
    const type = c.req.query('type') as 'crawl' | 'batch' | 'agent' | undefined;
    const jobs = engine.listJobs(type, 50).map((j) => {
      if (j.type === 'crawl') {
        return {
          id: j.id,
          type: j.type,
          url: j.url,
          status: j.status,
          completed: j.completed,
          total: j.total,
          createdAt: j.createdAt,
        };
      }
      if (j.type === 'batch') {
        return {
          id: j.id,
          type: j.type,
          status: j.status,
          completed: j.completed,
          total: j.total,
          createdAt: j.createdAt,
        };
      }
      return {
        id: j.id,
        type: j.type,
        prompt: j.prompt,
        status: j.status,
        steps: j.steps.length,
        createdAt: j.createdAt,
      };
    });
    return c.json({ success: true, jobs });
  });

  app.get('/api/v1/cache', (c) => c.json({ success: true, ...engine.getCacheStats() }));
  app.delete('/api/v1/cache', (c) => c.json({ success: true, cleared: engine.clearCache() }));
  app.post('/api/v1/feedback', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    return c.json(engine.recordFeedback(String(body.kind ?? 'general'), body));
  });

  // ---------------- STATIC WEB PLAYGROUND ----------------
  if (webDist) {
    app.get('*', (c) => {
      const reqPath = c.req.path;
      if (reqPath.startsWith('/api/')) {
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
        docs: '/api/v1/openapi.json',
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

function applyConfiguredMcpCors(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  allowedOrigins: Set<string>
): boolean {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
  let matched = '';
  if (origin) {
    if (allowedOrigins.has('*') || allowedOrigins.has(origin)) {
      matched = origin;
    } else if (req.headers.host) {
      try {
        if (new URL(origin).host === req.headers.host) matched = origin;
      } catch {
        // ignore invalid Origin header
      }
    }
  }
  if (matched) {
    res.setHeader('Access-Control-Allow-Origin', matched);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-API-Key, X-BrowserUsable-API-Key, Mcp-Session-Id, Last-Event-Id'
    );
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(matched ? 204 : 403);
    res.end();
    return true;
  }
  return false;
}

export async function startApiServer(options: StartApiServerOptions = {}) {
  const port = options.port ?? Number.parseInt(process.env.PORT ?? '3002', 10);
  const host = options.host ?? process.env.HOST ?? '127.0.0.1';
  const mcpProfile = options.mcpProfile ?? 'full';
  const engine = await BrowserUsableEngine.create(options.engineOverrides);
  const isLoopbackBind = host === '127.0.0.1' || host === '::1' || host === 'localhost' || host === '[::1]';
  if (!isLoopbackBind && !engine.config.apiKey) {
    console.warn(
      `[browserusable:security] WARNING: binding to non-loopback host "${host}" without BROWSERUSABLE_API_KEY set. Set BROWSERUSABLE_API_KEY (and optionally BROWSERUSABLE_RATE_LIMIT_PER_MINUTE) before exposing this server to a network.`
    );
  }
  const sharedRateLimiter = new SlidingWindowRateLimiter(engine.config.rateLimitPerMinute ?? 0);
  const app = createApiApp({
    engine,
    webDistDir: options.webDistDir,
    mcpProfile,
    rateLimiter: sharedRateLimiter,
  });
  const handleMcp = createMcpNodeHandler(engine, { profile: mcpProfile });
  const honoListener = getRequestListener(app.fetch);
  const allowedOrigins = new Set(engine.config.corsOrigins ?? []);

  // Dispatch /mcp, /sse, and /messages directly to Node's IncomingMessage/ServerResponse
  // so @hono/node-server never touches already-sent responses (no RESPONSE_ALREADY_SENT workaround).
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        if (pathname === '/mcp' || pathname === '/sse' || pathname === '/messages') {
          if (applyConfiguredMcpCors(req, res, allowedOrigins)) return;
          const requiredKey = engine.config.apiKey;
          const auth = String(req.headers.authorization ?? '');
          const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
          const headerKey = String(req.headers['x-api-key'] ?? req.headers['x-browserusable-api-key'] ?? '');
          if (requiredKey && bearer !== requiredKey && headerKey !== requiredKey) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Unauthorized: invalid or missing API key' }));
            return;
          }
          if ((engine.config.rateLimitPerMinute ?? 0) > 0) {
            const xff = req.headers['x-forwarded-for'];
            const rateKey = resolveRateLimitKey({
              // Only key on apiKeyToken when API key auth is configured AND matched.
              apiKeyToken:
                requiredKey && (bearer === requiredKey || headerKey === requiredKey)
                  ? bearer || headerKey
                  : '',
              remoteAddress: req.socket.remoteAddress,
              forwardedFor: Array.isArray(xff) ? xff[0] : xff,
              trustProxy: Boolean(engine.config.trustProxy),
            });
            const decision = sharedRateLimiter.check(rateKey);
            if (!decision.allowed) {
              res.writeHead(429, {
                'Content-Type': 'application/json',
                'Retry-After': String(decision.retryAfterSec),
              });
              res.end(JSON.stringify({ success: false, error: 'Rate limit exceeded. Try again later.' }));
              return;
            }
          }
          if (await handleMcp(req, res)) return;
          res.writeHead(405, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Method Not Allowed' }));
          return;
        }
        await requestMetaStorage.run({ remoteAddress: req.socket.remoteAddress }, () =>
          honoListener(req, res)
        );
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({ success: false, error: (err as Error).message || 'Internal Server Error' })
          );
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : port;
  return { server, app, engine, port: actualPort, host };
}
