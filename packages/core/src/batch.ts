import crypto from 'node:crypto';
import type { ScraperService } from './scrape.js';
import { assertSafeUrl, normalizeUrl } from './security.js';
import type { BrowserUsableStore } from './store.js';
import type { BatchScrapeJob, BatchScrapeOptions, BrowserUsableConfig } from './types.js';

export class BatchScrapeService {
  private controllers = new Map<string, { cancelled: boolean }>();

  constructor(
    private readonly config: BrowserUsableConfig,
    private readonly scraper: ScraperService,
    private readonly store: BrowserUsableStore
  ) {}

  async startBatch(options: BatchScrapeOptions): Promise<BatchScrapeJob> {
    const validUrls: string[] = [];
    const errors: BatchScrapeJob['errors'] = [];

    for (const raw of options.urls) {
      try {
        validUrls.push(normalizeUrl(raw));
      } catch (err) {
        if (!options.ignoreInvalidURLs) {
          throw new Error(`Invalid URL in batch "${raw}": ${(err as Error).message}`);
        }
        errors.push({
          id: crypto.randomUUID(),
          url: raw,
          error: (err as Error).message,
          timestamp: new Date().toISOString(),
        });
      }
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const job: BatchScrapeJob = {
      id,
      type: 'batch',
      status: 'scraping',
      total: validUrls.length,
      completed: 0,
      creditsUsed: 0,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      createdAt: now,
      updatedAt: now,
      data: [],
      errors,
      urls: validUrls,
    };

    const ctrl = { cancelled: false };
    this.controllers.set(id, ctrl);
    this.store.saveJob(job);

    void this.runBatch(job, options, ctrl);
    return job;
  }

  async batchAndWait(options: BatchScrapeOptions, timeoutMs = 120_000): Promise<BatchScrapeJob> {
    const job = await this.startBatch(options);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const latest = this.getJob(job.id);
      if (!latest) return job;
      if (['completed', 'failed', 'cancelled'].includes(latest.status)) return latest;
      await new Promise((r) => setTimeout(r, 100));
    }
    return this.getJob(job.id) ?? job;
  }

  getJob(id: string): BatchScrapeJob | null {
    return this.store.getJob<BatchScrapeJob>(id, 'batch');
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
    return true;
  }

  private async runBatch(job: BatchScrapeJob, options: BatchScrapeOptions, ctrl: { cancelled: boolean }): Promise<void> {
    const concurrency = Math.min(Math.max(options.concurrency ?? this.config.maxConcurrentCrawls, 1), 16);
    const queue = [...job.urls];

    const worker = async () => {
      while (queue.length > 0 && !ctrl.cancelled) {
        const url = queue.shift()!;
        const res = await this.scraper.scrape({ ...options.scrapeOptions, url });
        if (ctrl.cancelled) return;
        if (res.success) {
          job.data.push(res);
        } else {
          job.errors.push({
            id: crypto.randomUUID(),
            url,
            error: res.error ?? 'Scrape failed',
            timestamp: new Date().toISOString(),
          });
        }
        job.completed++;
        job.updatedAt = new Date().toISOString();
        this.store.saveJob(job);
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker()));
      if (!ctrl.cancelled) {
        job.status = job.data.length === 0 && job.errors.length > 0 ? 'failed' : 'completed';
        job.updatedAt = new Date().toISOString();
        job.finishedAt = job.updatedAt;
        this.store.saveJob(job);
      }
      if (options.webhook) {
        try {
          await assertSafeUrl(options.webhook, { allowPrivateNetwork: this.config.allowPrivateNetwork });
          await fetch(options.webhook, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: `batch_scrape.${job.status}`, id: job.id, completed: job.completed, total: job.total }),
            signal: AbortSignal.timeout(8000),
          });
        } catch {
          // ignore
        }
      }
    } finally {
      this.controllers.delete(job.id);
    }
  }
}
