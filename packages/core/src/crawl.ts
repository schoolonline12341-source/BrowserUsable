import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { assertUrlAllowedByPolicy, isUrlAllowedByPolicy } from './domains.js';
import { hammingDistanceHex64 } from './markdown.js';
import type { MapperService } from './map.js';
import type { ScraperService } from './scrape.js';
import { getRootDomain, matchesPathFilters, normalizeUrl, sanitizeUrlForPattern } from './security.js';
import type { BrowserUsableStore } from './store.js';
import type { BrowserUsableConfig, CrawlJob, CrawlOptions, ScrapeResult } from './types.js';
import { deliverSafeWebhook } from './webhook.js';

export interface CrawlProgressEvent {
  type: 'status' | 'page' | 'error' | 'done';
  jobId: string;
  status: CrawlJob['status'];
  completed: number;
  total: number;
  skipped: number;
  page?: ScrapeResult;
  error?: { url: string; error: string };
}

export class CrawlerService {
  private controllers = new Map<string, { cancelled: boolean }>();
  public readonly events = new EventEmitter();

  constructor(
    private readonly config: BrowserUsableConfig,
    private readonly scraper: ScraperService,
    private readonly mapper: MapperService,
    private readonly store: BrowserUsableStore
  ) {
    this.events.setMaxListeners(100);
  }

  async startCrawl(options: CrawlOptions): Promise<CrawlJob> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const seedUrl = normalizeUrl(options.url);
    assertUrlAllowedByPolicy(seedUrl, {
      allowedDomains: options.allowedDomains,
      prohibitedDomains: options.prohibitedDomains,
    });

    const job: CrawlJob = {
      id,
      type: 'crawl',
      url: seedUrl,
      status: 'scraping',
      total: 1,
      completed: 0,
      skipped: 0,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      createdAt: now,
      updatedAt: now,
      data: [],
      errors: [],
      options: { ...options, url: seedUrl },
      next: null,
    };

    const ctrl = { cancelled: false };
    this.controllers.set(id, ctrl);
    this.store.saveJob(job);

    // Run crawl asynchronously in background
    void this.runCrawl(job, ctrl);
    return job;
  }

  async crawlAndWait(options: CrawlOptions, timeoutMs = 120_000): Promise<CrawlJob> {
    const job = await this.startCrawl(options);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const latest = this.getJob(job.id);
      if (!latest) return job;
      if (latest.status === 'completed' || latest.status === 'failed' || latest.status === 'cancelled') {
        return latest;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return this.getJob(job.id) ?? job;
  }

  getJob(id: string): CrawlJob | null {
    return this.store.getJob<CrawlJob>(id, 'crawl');
  }

  listActive(): CrawlJob[] {
    return this.store
      .listJobs('crawl', 50)
      .filter(
        (j): j is CrawlJob => j.type === 'crawl' && (j.status === 'pending' || j.status === 'scraping')
      );
  }

  cancel(id: string): boolean {
    const ctrl = this.controllers.get(id);
    const job = this.getJob(id);
    if (!job) return false;
    if (ctrl) ctrl.cancelled = true;
    job.status = 'cancelled';
    job.updatedAt = new Date().toISOString();
    job.finishedAt = job.updatedAt;
    this.store.saveJob(job);
    this.events.emit(`crawl:${id}`, {
      type: 'done',
      jobId: id,
      status: 'cancelled',
      completed: job.completed,
      total: job.total,
      skipped: job.skipped,
    } satisfies CrawlProgressEvent);
    return true;
  }

  private async runCrawl(job: CrawlJob, ctrl: { cancelled: boolean }): Promise<void> {
    const opts = job.options;
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 1000);
    const maxDepth = opts.maxDiscoveryDepth ?? opts.maxDepth ?? 3;
    const concurrency = Math.min(Math.max(opts.concurrency ?? this.config.maxConcurrentCrawls, 1), 12);
    const ignoreQuery = opts.ignoreQueryParameters ?? true;
    const allowExternal = opts.allowExternalLinks ?? false;
    const allowSubdomains = opts.allowSubdomains ?? false;
    const deduplicate = opts.deduplicateSimilarURLs ?? true;
    const delayMs = opts.delay ?? 0;

    const seed = new URL(job.url);
    const seedHost = seed.hostname.toLowerCase();
    const seedRoot = getRootDomain(seedHost);
    const seedPathPrefix = opts.crawlEntireDomain
      ? '/'
      : seed.pathname.endsWith('/')
        ? seed.pathname
        : seed.pathname.includes('/')
          ? seed.pathname.slice(0, seed.pathname.lastIndexOf('/') + 1)
          : '/';

    const visited = new Set<string>();
    const seenSimHashes: string[] = [];
    const queue: Array<{ url: string; depth: number }> = [{ url: job.url, depth: 0 }];
    visited.add(sanitizeUrlForPattern(job.url, ignoreQuery));

    const canEnqueue = (candidate: string, depth: number): boolean => {
      if (depth > maxDepth) return false;
      if (
        /\.(png|jpe?g|gif|webp|svg|ico|zip|gz|tar|mp4|mp3|avi|woff2?|ttf|css|js|exe|dmg)$/i.test(candidate)
      ) {
        return false;
      }
      let u: URL;
      try {
        u = new URL(candidate);
      } catch {
        return false;
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      const host = u.hostname.toLowerCase();
      if (!allowExternal) {
        const sameHost = host === seedHost;
        const sameRoot = allowSubdomains && getRootDomain(host) === seedRoot;
        if (!sameHost && !sameRoot) return false;
        if (
          !opts.crawlEntireDomain &&
          sameHost &&
          seedPathPrefix !== '/' &&
          !u.pathname.startsWith(seedPathPrefix)
        ) {
          return false;
        }
      }
      if (
        !isUrlAllowedByPolicy(candidate, {
          allowedDomains: opts.allowedDomains,
          prohibitedDomains: opts.prohibitedDomains,
        })
      ) {
        return false;
      }
      if (!matchesPathFilters(candidate, opts.includePaths, opts.excludePaths)) return false;
      const key = sanitizeUrlForPattern(candidate, ignoreQuery);
      if (visited.has(key)) return false;
      return true;
    };

    try {
      // Optionally seed queue from sitemap.xml
      if (!opts.ignoreSitemap) {
        try {
          const mapRes = await this.mapper.map({
            url: job.url,
            limit: Math.min(limit, 100),
            sitemapOnly: true,
            includeSubdomains: allowSubdomains,
            ignoreQueryParameters: ignoreQuery,
            includePaths: opts.includePaths,
            excludePaths: opts.excludePaths,
          });
          for (const link of mapRes.links) {
            if (queue.length >= limit * 2) break;
            if (canEnqueue(link.url, 1)) {
              visited.add(sanitizeUrlForPattern(link.url, ignoreQuery));
              queue.push({ url: link.url, depth: 1 });
            }
          }
        } catch {
          // continue with seed URL
        }
      }

      job.total = Math.min(Math.max(queue.length, 1), limit);
      this.store.saveJob(job);
      let lastPersistAt = Date.now();
      const persistJobThrottled = () => {
        const nowMs = Date.now();
        if (nowMs - lastPersistAt >= 500) {
          lastPersistAt = nowMs;
          this.store.saveJob(job);
        }
      };

      const processOne = async (item: { url: string; depth: number }) => {
        if (ctrl.cancelled || job.completed >= limit) return;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));

        const baseFormats = opts.scrapeOptions?.formats ?? ['markdown'];
        const formatsWithLinks = baseFormats.includes('links')
          ? baseFormats
          : [...baseFormats, 'links' as const];

        const res = await this.scraper.scrape({
          ...opts.scrapeOptions,
          url: item.url,
          formats: formatsWithLinks,
          respectRobotsTxt: opts.respectRobotsTxt ?? opts.scrapeOptions?.respectRobotsTxt,
          allowedDomains: opts.allowedDomains ?? opts.scrapeOptions?.allowedDomains,
          prohibitedDomains: opts.prohibitedDomains ?? opts.scrapeOptions?.prohibitedDomains,
        });

        if (ctrl.cancelled) return;

        if (!res.success) {
          job.errors.push({
            id: crypto.randomUUID(),
            url: item.url,
            error: res.error ?? 'Unknown scrape error',
            timestamp: new Date().toISOString(),
          });
          this.events.emit(`crawl:${job.id}`, {
            type: 'error',
            jobId: job.id,
            status: 'scraping',
            completed: job.completed,
            total: job.total,
            skipped: job.skipped,
            error: { url: item.url, error: res.error ?? 'Unknown scrape error' },
          } satisfies CrawlProgressEvent);
          return;
        }

        // Near-duplicate content skip via SimHash (Hamming distance <= 3)
        if (deduplicate && res.metadata.simHash && res.metadata.wordCount >= 20) {
          const isDup = seenSimHashes.some((h) => hammingDistanceHex64(h, res.metadata.simHash!) <= 3);
          if (isDup) {
            job.skipped++;
            return;
          }
          seenSimHashes.push(res.metadata.simHash);
        }

        // Strip links if caller did not ask for them
        if (!baseFormats.includes('links')) {
          const discoveredLinks = res.links ?? [];
          delete res.links;
          for (const link of discoveredLinks) {
            if (queue.length + job.completed >= limit * 3) break;
            if (canEnqueue(link, item.depth + 1)) {
              visited.add(sanitizeUrlForPattern(link, ignoreQuery));
              queue.push({ url: link, depth: item.depth + 1 });
            }
          }
        } else {
          for (const link of res.links ?? []) {
            if (queue.length + job.completed >= limit * 3) break;
            if (canEnqueue(link, item.depth + 1)) {
              visited.add(sanitizeUrlForPattern(link, ignoreQuery));
              queue.push({ url: link, depth: item.depth + 1 });
            }
          }
        }

        if (job.completed < limit) {
          job.data.push(res);
          job.completed++;
          job.total = Math.min(Math.max(job.total, job.completed + queue.length), limit);
          job.updatedAt = new Date().toISOString();
          persistJobThrottled();

          this.events.emit(`crawl:${job.id}`, {
            type: 'page',
            jobId: job.id,
            status: 'scraping',
            completed: job.completed,
            total: job.total,
            skipped: job.skipped,
            page: res,
          } satisfies CrawlProgressEvent);
        }
      };

      while (queue.length > 0 && job.completed < limit && !ctrl.cancelled) {
        const remaining = limit - job.completed;
        const batch = queue.splice(0, Math.min(concurrency, remaining));
        await Promise.all(batch.map((item) => processOne(item)));
      }

      if (!ctrl.cancelled) {
        job.status = job.completed === 0 && job.errors.length > 0 ? 'failed' : 'completed';
        job.total = job.completed;
        job.updatedAt = new Date().toISOString();
        job.finishedAt = job.updatedAt;
        this.store.saveJob(job);
      }

      this.events.emit(`crawl:${job.id}`, {
        type: 'done',
        jobId: job.id,
        status: job.status,
        completed: job.completed,
        total: job.total,
        skipped: job.skipped,
      } satisfies CrawlProgressEvent);

      if (opts.webhook) {
        await deliverSafeWebhook(
          opts.webhook,
          {
            type: `crawl.${job.status}`,
            id: job.id,
            url: job.url,
            completed: job.completed,
            errors: job.errors.length,
          },
          { allowPrivateNetwork: this.config.allowPrivateNetwork }
        );
      }
    } catch (err) {
      job.status = 'failed';
      job.errors.push({
        id: crypto.randomUUID(),
        url: job.url,
        error: (err as Error).message,
        timestamp: new Date().toISOString(),
      });
      job.updatedAt = new Date().toISOString();
      job.finishedAt = job.updatedAt;
      this.store.saveJob(job);
      this.events.emit(`crawl:${job.id}`, {
        type: 'done',
        jobId: job.id,
        status: 'failed',
        completed: job.completed,
        total: job.total,
        skipped: job.skipped,
      } satisfies CrawlProgressEvent);
    } finally {
      this.controllers.delete(job.id);
    }
  }
}
