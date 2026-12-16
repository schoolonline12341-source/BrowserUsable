import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BrowserUsableStore } from '../../packages/core/src/index.js';

describe('BrowserUsableStore concurrency (SQLite WAL + busy_timeout / JSON parity)', () => {
  it('handles parallel cache, monitor, session, and usage writes cleanly without SQLITE_BUSY errors', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-store-conc-'));
    const store = await BrowserUsableStore.create(dir);
    try {
      const now = new Date().toISOString();
      const tasks = Array.from({ length: 40 }, (_, i) =>
        Promise.resolve().then(() => {
          store.setCache(
            `k-${i}`,
            `https://example.com/${i}`,
            {
              success: true,
              url: `https://example.com/${i}`,
              markdown: `Page ${i}`,
              metadata: {
                url: `https://example.com/${i}`,
                statusCode: 200,
                engine: 'http',
                durationMs: 10,
                cached: false,
                wordCount: 2,
                charCount: 6,
                estimatedTokens: 2,
                contentType: 'text/html',
              },
            },
            60_000
          );
          store.recordUsage({
            operation: 'scrape',
            target: `https://example.com/${i}`,
            status: 'success',
            durationMs: 10,
            rawBytes: 100,
            markdownBytes: 20,
            estimatedRawTokens: 25,
            estimatedMarkdownTokens: 5,
            cacheHit: false,
            engine: 'http',
            createdAt: now,
          });
          store.saveSession({
            sessionId: `sess-${i % 4}`,
            url: `https://example.com/${i}`,
            mode: 'cdp',
            history: [`https://example.com/${i}`],
            historyIndex: 0,
            createdAt: now,
            updatedAt: now,
            cookies: [],
          });
          store.saveMonitor({
            id: `mon-${i % 4}`,
            url: `https://example.com/${i % 4}`,
            name: `Monitor ${i % 4}`,
            intervalMinutes: 60,
            enabled: true,
            createdAt: now,
            updatedAt: now,
          });
        })
      );
      await Promise.all(tasks);

      expect(store.getCache('k-39')?.result.url).toBe('https://example.com/39');
      expect(store.getSession('sess-0')).toBeDefined();
      expect(store.listMonitors()).toHaveLength(4);
      expect(store.getUsageSummary().totalRequests).toBe(40);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
