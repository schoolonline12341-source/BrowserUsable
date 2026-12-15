import crypto from 'node:crypto';
import { createTwoFilesPatch } from 'diff';
import type { ScraperService } from './scrape.js';
import { assertSafeUrl, normalizeUrl } from './security.js';
import type { BrowserUsableStore } from './store.js';
import type { BrowserUsableConfig, Monitor, MonitorCheck } from './types.js';

export class MonitorService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = new Set<string>();

  constructor(
    private readonly config: BrowserUsableConfig,
    private readonly scraper: ScraperService,
    private readonly store: BrowserUsableStore
  ) {}

  startScheduler(): void {
    if (this.timer || !this.config.enableScheduler) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, 30_000);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    const monitors = this.store.listMonitors();
    for (const m of monitors) {
      if (!m.enabled || this.running.has(m.id)) continue;
      const lastMs = m.lastCheckAt ? Date.parse(m.lastCheckAt) : 0;
      if (now - lastMs >= m.intervalSeconds * 1000) {
        void this.runCheck(m.id);
      }
    }
  }

  create(input: {
    name?: string;
    url: string;
    intervalSeconds?: number;
    enabled?: boolean;
    onlyMainContent?: boolean;
    selector?: string;
    webhook?: string;
    tags?: string[];
  }): Monitor {
    const now = new Date().toISOString();
    const url = normalizeUrl(input.url);
    const monitor: Monitor = {
      id: crypto.randomUUID(),
      name: input.name?.trim() || new URL(url).hostname,
      url,
      intervalSeconds: Math.max(60, input.intervalSeconds ?? 3600),
      enabled: input.enabled ?? true,
      onlyMainContent: input.onlyMainContent ?? true,
      selector: input.selector,
      webhook: input.webhook,
      tags: input.tags ?? [],
      checkCount: 0,
      changeCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveMonitor(monitor);
    return monitor;
  }

  list(): Monitor[] {
    return this.store.listMonitors();
  }

  get(id: string): Monitor | null {
    return this.store.getMonitor(id);
  }

  update(
    id: string,
    patch: Partial<Pick<Monitor, 'name' | 'url' | 'intervalSeconds' | 'enabled' | 'onlyMainContent' | 'selector' | 'webhook' | 'tags'>>
  ): Monitor | null {
    const existing = this.store.getMonitor(id);
    if (!existing) return null;
    const updated: Monitor = {
      ...existing,
      ...patch,
      url: patch.url ? normalizeUrl(patch.url) : existing.url,
      intervalSeconds: patch.intervalSeconds !== undefined ? Math.max(60, patch.intervalSeconds) : existing.intervalSeconds,
      updatedAt: new Date().toISOString(),
    };
    this.store.saveMonitor(updated);
    return updated;
  }

  delete(id: string): boolean {
    return this.store.deleteMonitor(id);
  }

  listChecks(monitorId: string, limit = 50): MonitorCheck[] {
    return this.store.listMonitorChecks(monitorId, limit);
  }

  getCheck(monitorId: string, checkId: string): MonitorCheck | null {
    return this.store.getMonitorCheck(monitorId, checkId);
  }

  async runCheck(monitorId: string): Promise<MonitorCheck> {
    const monitor = this.store.getMonitor(monitorId);
    if (!monitor) throw new Error(`Monitor not found: ${monitorId}`);

    this.running.add(monitorId);
    const start = Date.now();
    const now = new Date().toISOString();
    const checkId = crypto.randomUUID();

    try {
      const prevChecks = this.store.listMonitorChecks(monitorId, 1);
      const prev = prevChecks[0];
      const scraped = await this.scraper.scrape({
        url: monitor.url,
        formats: ['markdown'],
        onlyMainContent: monitor.onlyMainContent,
        includeTags: monitor.selector ? [monitor.selector] : undefined,
        maxAge: 0, // always fresh for change monitoring!
        storeInCache: false,
      });

      if (!scraped.success) {
        const errCheck: MonitorCheck = {
          id: checkId,
          monitorId,
          url: monitor.url,
          status: 'error',
          summary: `Check failed: ${scraped.error ?? 'Unknown error'}`,
          addedLines: 0,
          removedLines: 0,
          wordDelta: 0,
          error: scraped.error,
          durationMs: Date.now() - start,
          checkedAt: now,
        };
        this.store.saveMonitorCheck(errCheck);
        monitor.lastCheckAt = now;
        monitor.lastStatus = 'error';
        monitor.checkCount++;
        monitor.updatedAt = now;
        this.store.saveMonitor(monitor);
        return errCheck;
      }

      const currentMd = scraped.markdown ?? '';
      const currentHash = scraped.metadata.contentHash;
      let status: MonitorCheck['status'];
      let diffText: string | undefined;
      let addedLines = 0;
      let removedLines = 0;
      let wordDelta = 0;
      let summary = '';

      if (!prev || prev.markdownSnapshot === undefined) {
        status = 'added';
        summary = `Baseline captured (${scraped.metadata.wordCount} words).`;
      } else if (prev.contentHash === currentHash) {
        status = 'unchanged';
        summary = 'No content changes detected.';
      } else {
        const oldMd = prev.markdownSnapshot;
        const patch = createTwoFilesPatch(
          `previous (${prev.checkedAt.slice(0, 19)})`,
          `current (${now.slice(0, 19)})`,
          oldMd,
          currentMd,
          '',
          '',
          { context: 3 }
        );
        diffText = patch;
        for (const line of patch.split('\n')) {
          if (line.startsWith('+') && !line.startsWith('+++')) addedLines++;
          else if (line.startsWith('-') && !line.startsWith('---')) removedLines++;
        }
        const oldWords = oldMd.split(/\s+/).filter(Boolean).length;
        const newWords = currentMd.split(/\s+/).filter(Boolean).length;
        wordDelta = newWords - oldWords;
        status = addedLines > 0 && removedLines === 0 ? 'added' : removedLines > 0 && addedLines === 0 ? 'removed' : 'modified';
        summary = `Content ${status}: +${addedLines} / -${removedLines} lines (${wordDelta >= 0 ? '+' : ''}${wordDelta} words).`;
      }

      const check: MonitorCheck = {
        id: checkId,
        monitorId,
        url: monitor.url,
        status,
        contentHash: currentHash,
        previousHash: prev?.contentHash,
        diff: diffText,
        summary,
        addedLines,
        removedLines,
        wordDelta,
        markdownSnapshot: currentMd,
        durationMs: Date.now() - start,
        checkedAt: now,
      };
      this.store.saveMonitorCheck(check);

      monitor.lastCheckAt = now;
      monitor.lastStatus = status;
      monitor.lastHash = currentHash;
      monitor.checkCount++;
      if (status !== 'unchanged' && prev) {
        monitor.lastChangeAt = now;
        monitor.changeCount++;
        if (monitor.webhook) {
          void this.notifyWebhook(monitor.webhook, {
            event: 'monitor.change',
            monitor: { id: monitor.id, name: monitor.name, url: monitor.url },
            check: { id: check.id, status, summary, addedLines, removedLines, wordDelta, checkedAt: now },
          });
        }
      }
      monitor.updatedAt = now;
      this.store.saveMonitor(monitor);

      return check;
    } finally {
      this.running.delete(monitorId);
    }
  }

  private async notifyWebhook(webhookUrl: string, payload: unknown): Promise<void> {
    try {
      await assertSafeUrl(webhookUrl, { allowPrivateNetwork: this.config.allowPrivateNetwork });
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      // ignore webhook error
    }
  }
}
