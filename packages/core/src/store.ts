import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentJob,
  BatchScrapeJob,
  BrowserProfile,
  CrawlJob,
  InteractSessionState,
  Monitor,
  MonitorCheck,
  SavedSkill,
  ScrapeResult,
  UsageEvent,
  UsageSummary,
} from './types.js';

interface CacheRow {
  key: string;
  url: string;
  resultJson: string;
  etag?: string;
  lastModified?: string;
  expiresAt: number;
  createdAt: number;
}

interface StoredJob {
  id: string;
  type: 'crawl' | 'batch' | 'agent';
  status: string;
  payloadJson: string;
  createdAt: string;
  updatedAt: string;
}

interface FeedbackRow {
  id: string;
  kind: string;
  payloadJson: string;
  createdAt: string;
}

interface JsonSnapshot {
  cache: Record<string, CacheRow>;
  jobs: Record<string, StoredJob>;
  monitors: Record<string, Monitor>;
  monitorChecks: Record<string, MonitorCheck[]>;
  sessions: Record<string, InteractSessionState>;
  profiles: Record<string, BrowserProfile>;
  usage: UsageEvent[];
  skills: Record<string, SavedSkill>;
  feedback: FeedbackRow[];
}

type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Record<string, unknown>[];
  };
  close(): void;
};

export class BrowserUsableStore {
  public readonly backend: 'sqlite' | 'json';
  public readonly dbPath: string;
  private db: SqliteDb | null = null;
  private mem: JsonSnapshot = {
    cache: {},
    jobs: {},
    monitors: {},
    monitorChecks: {},
    sessions: {},
    profiles: {},
    usage: [],
    skills: {},
    feedback: [],
  };
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  private constructor(backend: 'sqlite' | 'json', dbPath: string, db: SqliteDb | null) {
    this.backend = backend;
    this.dbPath = dbPath;
    this.db = db;
    if (backend === 'json') {
      this.loadJson();
    }
  }

  static async create(dataDir: string): Promise<BrowserUsableStore> {
    fs.mkdirSync(dataDir, { recursive: true });
    const sqlitePath = path.join(dataDir, 'browserusable.sqlite');

    if (process.env.BROWSERUSABLE_STORE !== 'json') {
      try {
        const mod = await import('node:sqlite');
        const DatabaseSync = mod.DatabaseSync;
        const db = new DatabaseSync(sqlitePath) as unknown as SqliteDb;
        db.exec(`
          PRAGMA journal_mode = WAL;
          PRAGMA synchronous = NORMAL;
          PRAGMA busy_timeout = 5000;
          CREATE TABLE IF NOT EXISTS scrape_cache (
            key TEXT PRIMARY KEY,
            url TEXT NOT NULL,
            result_json TEXT NOT NULL,
            etag TEXT,
            last_modified TEXT,
            expires_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS jobs (
            id TEXT PRIMARY KEY,
            type TEXT NOT NULL,
            status TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_jobs_type_created ON jobs(type, created_at DESC);
          CREATE TABLE IF NOT EXISTS monitors (
            id TEXT PRIMARY KEY,
            payload_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS monitor_checks (
            id TEXT PRIMARY KEY,
            monitor_id TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            checked_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_checks_monitor ON monitor_checks(monitor_id, checked_at DESC);
          CREATE TABLE IF NOT EXISTS interact_sessions (
            scrape_id TEXT PRIMARY KEY,
            payload_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS usage_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            operation TEXT NOT NULL,
            target TEXT NOT NULL,
            status TEXT NOT NULL,
            duration_ms INTEGER NOT NULL,
            raw_bytes INTEGER NOT NULL,
            markdown_bytes INTEGER NOT NULL,
            estimated_raw_tokens INTEGER NOT NULL,
            estimated_markdown_tokens INTEGER NOT NULL,
            cache_hit INTEGER NOT NULL,
            engine TEXT,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_events(created_at DESC);
          CREATE TABLE IF NOT EXISTS skills (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS feedback (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS browser_profiles (
            name TEXT PRIMARY KEY,
            payload_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
        `);
        return new BrowserUsableStore('sqlite', sqlitePath, db);
      } catch {
        // Fallback to JSON store if node:sqlite is unavailable
      }
    }

    const jsonPath = path.join(dataDir, 'browserusable-store.json');
    return new BrowserUsableStore('json', jsonPath, null);
  }

  private loadJson(): void {
    try {
      if (fs.existsSync(this.dbPath)) {
        const raw = fs.readFileSync(this.dbPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<JsonSnapshot>;
        this.mem = {
          cache: parsed.cache ?? {},
          jobs: parsed.jobs ?? {},
          monitors: parsed.monitors ?? {},
          monitorChecks: parsed.monitorChecks ?? {},
          sessions: parsed.sessions ?? {},
          profiles: parsed.profiles ?? {},
          usage: Array.isArray(parsed.usage) ? parsed.usage : [],
          skills: parsed.skills ?? {},
          feedback: Array.isArray(parsed.feedback) ? parsed.feedback : [],
        };
      }
    } catch {
      // Start fresh on corrupt snapshot
    }
  }

  private scheduleFlush(): void {
    if (this.backend !== 'json') return;
    this.dirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushJson();
    }, 100);
    if (typeof this.flushTimer.unref === 'function') this.flushTimer.unref();
  }

  private flushJson(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.dirty || this.backend !== 'json') return;
    this.dirty = false;
    const tmp = `${this.dbPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.mem), 'utf8');
    fs.renameSync(tmp, this.dbPath);
  }

  close(): void {
    if (this.backend === 'json') {
      this.flushJson();
    } else if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore double-close
      }
      this.db = null;
    }
  }

  // ---- Scrape Cache ----
  getCache(
    key: string,
    maxAgeMs?: number
  ): { result: ScrapeResult; ageMs: number; etag?: string; lastModified?: string } | null {
    const now = Date.now();
    if (this.db) {
      const row = this.db
        .prepare(
          'SELECT result_json, etag, last_modified, expires_at, created_at FROM scrape_cache WHERE key = ?'
        )
        .get(key);
      if (!row) return null;
      const createdAt = Number(row.created_at);
      const expiresAt = Number(row.expires_at);
      const ageMs = now - createdAt;
      const effectiveExpired = maxAgeMs !== undefined ? ageMs > maxAgeMs : now > expiresAt;
      if (effectiveExpired) {
        return null;
      }
      return {
        result: JSON.parse(String(row.result_json)) as ScrapeResult,
        ageMs,
        etag: row.etag ? String(row.etag) : undefined,
        lastModified: row.last_modified ? String(row.last_modified) : undefined,
      };
    }
    const row = this.mem.cache[key];
    if (!row) return null;
    const ageMs = now - row.createdAt;
    const effectiveExpired = maxAgeMs !== undefined ? ageMs > maxAgeMs : now > row.expiresAt;
    if (effectiveExpired) return null;
    return {
      result: JSON.parse(row.resultJson) as ScrapeResult,
      ageMs,
      etag: row.etag,
      lastModified: row.lastModified,
    };
  }

  private cacheWrites = 0;

  setCache(
    key: string,
    url: string,
    result: ScrapeResult,
    ttlMs: number,
    etag?: string,
    lastModified?: string
  ): void {
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const resultJson = JSON.stringify(result);
    if (this.db) {
      this.db
        .prepare(
          `INSERT INTO scrape_cache (key, url, result_json, etag, last_modified, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           url=excluded.url, result_json=excluded.result_json, etag=excluded.etag,
           last_modified=excluded.last_modified, expires_at=excluded.expires_at, created_at=excluded.created_at`
        )
        .run(key, url, resultJson, etag ?? null, lastModified ?? null, expiresAt, now);
      if (++this.cacheWrites % 25 === 0) {
        this.db.prepare('DELETE FROM scrape_cache WHERE expires_at < ?').run(now);
      }
      return;
    }
    this.mem.cache[key] = { key, url, resultJson, etag, lastModified, expiresAt, createdAt: now };
    if (++this.cacheWrites % 25 === 0) {
      for (const [k, row] of Object.entries(this.mem.cache)) {
        if (row.expiresAt < now) delete this.mem.cache[k];
      }
    }
    this.scheduleFlush();
  }

  getCacheStats(): { entries: number; bytes: number } {
    if (this.db) {
      const row = this.db
        .prepare('SELECT COUNT(*) as cnt, COALESCE(SUM(LENGTH(result_json)), 0) as bytes FROM scrape_cache')
        .get();
      return { entries: Number(row?.cnt ?? 0), bytes: Number(row?.bytes ?? 0) };
    }
    const vals = Object.values(this.mem.cache);
    return { entries: vals.length, bytes: vals.reduce((a, b) => a + b.resultJson.length, 0) };
  }

  clearCache(): number {
    if (this.db) {
      const before = this.getCacheStats().entries;
      this.db.exec('DELETE FROM scrape_cache');
      return before;
    }
    const count = Object.keys(this.mem.cache).length;
    this.mem.cache = {};
    this.scheduleFlush();
    return count;
  }

  // ---- Jobs (crawl, batch, agent) ----
  saveJob(job: CrawlJob | BatchScrapeJob | AgentJob): void {
    const payload = JSON.stringify(job);
    if (this.db) {
      this.db
        .prepare(
          `INSERT INTO jobs (id, type, status, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, payload_json=excluded.payload_json, updated_at=excluded.updated_at`
        )
        .run(job.id, job.type, job.status, payload, job.createdAt, job.updatedAt);
      return;
    }
    this.mem.jobs[job.id] = {
      id: job.id,
      type: job.type,
      status: job.status,
      payloadJson: payload,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    };
    this.scheduleFlush();
  }

  getJob<T extends CrawlJob | BatchScrapeJob | AgentJob>(
    id: string,
    type?: 'crawl' | 'batch' | 'agent'
  ): T | null {
    if (this.db) {
      const row = type
        ? this.db.prepare('SELECT payload_json FROM jobs WHERE id = ? AND type = ?').get(id, type)
        : this.db.prepare('SELECT payload_json FROM jobs WHERE id = ?').get(id);
      if (!row) return null;
      return JSON.parse(String(row.payload_json)) as T;
    }
    const row = this.mem.jobs[id];
    if (!row || (type && row.type !== type)) return null;
    return JSON.parse(row.payloadJson) as T;
  }

  listJobs(type?: 'crawl' | 'batch' | 'agent', limit = 50): Array<CrawlJob | BatchScrapeJob | AgentJob> {
    if (this.db) {
      const rows = type
        ? this.db
            .prepare('SELECT payload_json FROM jobs WHERE type = ? ORDER BY created_at DESC LIMIT ?')
            .all(type, limit)
        : this.db.prepare('SELECT payload_json FROM jobs ORDER BY created_at DESC LIMIT ?').all(limit);
      return rows.map((r) => JSON.parse(String(r.payload_json)));
    }
    return Object.values(this.mem.jobs)
      .filter((j) => !type || j.type === type)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((j) => JSON.parse(j.payloadJson));
  }

  // ---- Monitors ----
  saveMonitor(monitor: Monitor): void {
    const payload = JSON.stringify(monitor);
    if (this.db) {
      this.db
        .prepare(
          `INSERT INTO monitors (id, payload_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET payload_json=excluded.payload_json, updated_at=excluded.updated_at`
        )
        .run(monitor.id, payload, monitor.updatedAt);
      return;
    }
    this.mem.monitors[monitor.id] = monitor;
    this.scheduleFlush();
  }

  getMonitor(id: string): Monitor | null {
    if (this.db) {
      const row = this.db.prepare('SELECT payload_json FROM monitors WHERE id = ?').get(id);
      return row ? (JSON.parse(String(row.payload_json)) as Monitor) : null;
    }
    return this.mem.monitors[id] ?? null;
  }

  listMonitors(): Monitor[] {
    if (this.db) {
      const rows = this.db.prepare('SELECT payload_json FROM monitors ORDER BY updated_at DESC').all();
      return rows.map((r) => JSON.parse(String(r.payload_json)) as Monitor);
    }
    return Object.values(this.mem.monitors).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  deleteMonitor(id: string): boolean {
    if (this.db) {
      const existing = this.getMonitor(id);
      if (!existing) return false;
      this.db.prepare('DELETE FROM monitor_checks WHERE monitor_id = ?').run(id);
      this.db.prepare('DELETE FROM monitors WHERE id = ?').run(id);
      return true;
    }
    if (!this.mem.monitors[id]) return false;
    delete this.mem.monitors[id];
    delete this.mem.monitorChecks[id];
    this.scheduleFlush();
    return true;
  }

  saveMonitorCheck(check: MonitorCheck): void {
    const payload = JSON.stringify(check);
    if (this.db) {
      this.db
        .prepare('INSERT INTO monitor_checks (id, monitor_id, payload_json, checked_at) VALUES (?, ?, ?, ?)')
        .run(check.id, check.monitorId, payload, check.checkedAt);
      // Keep only the latest 200 checks per monitor to bound SQLite growth
      this.db
        .prepare(
          `DELETE FROM monitor_checks WHERE monitor_id = ? AND id NOT IN (
           SELECT id FROM monitor_checks WHERE monitor_id = ? ORDER BY checked_at DESC LIMIT 200
         )`
        )
        .run(check.monitorId, check.monitorId);
      return;
    }
    if (!this.mem.monitorChecks[check.monitorId]) this.mem.monitorChecks[check.monitorId] = [];
    this.mem.monitorChecks[check.monitorId].unshift(check);
    if (this.mem.monitorChecks[check.monitorId].length > 200) {
      this.mem.monitorChecks[check.monitorId].length = 200;
    }
    this.scheduleFlush();
  }

  listMonitorChecks(monitorId: string, limit = 50): MonitorCheck[] {
    if (this.db) {
      const rows = this.db
        .prepare(
          'SELECT payload_json FROM monitor_checks WHERE monitor_id = ? ORDER BY checked_at DESC LIMIT ?'
        )
        .all(monitorId, limit);
      return rows.map((r) => JSON.parse(String(r.payload_json)) as MonitorCheck);
    }
    return (this.mem.monitorChecks[monitorId] ?? []).slice(0, limit);
  }

  getMonitorCheck(monitorId: string, checkId: string): MonitorCheck | null {
    if (this.db) {
      const row = this.db
        .prepare('SELECT payload_json FROM monitor_checks WHERE monitor_id = ? AND id = ?')
        .get(monitorId, checkId);
      return row ? (JSON.parse(String(row.payload_json)) as MonitorCheck) : null;
    }
    return (this.mem.monitorChecks[monitorId] ?? []).find((c) => c.id === checkId) ?? null;
  }

  // ---- Interact Sessions ----
  saveSession(session: InteractSessionState): void {
    const payload = JSON.stringify(session);
    if (this.db) {
      this.db
        .prepare(
          `INSERT INTO interact_sessions (scrape_id, payload_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(scrape_id) DO UPDATE SET payload_json=excluded.payload_json, updated_at=excluded.updated_at`
        )
        .run(session.sessionId, payload, session.updatedAt);
      return;
    }
    this.mem.sessions[session.sessionId] = session;
    this.scheduleFlush();
  }

  getSession(sessionId: string): InteractSessionState | null {
    if (this.db) {
      const row = this.db
        .prepare('SELECT payload_json FROM interact_sessions WHERE scrape_id = ?')
        .get(sessionId);
      return row ? (JSON.parse(String(row.payload_json)) as InteractSessionState) : null;
    }
    return this.mem.sessions[sessionId] ?? null;
  }

  deleteSession(sessionId: string): void {
    if (this.db) {
      this.db.prepare('DELETE FROM interact_sessions WHERE scrape_id = ?').run(sessionId);
      return;
    }
    delete this.mem.sessions[sessionId];
    this.scheduleFlush();
  }

  // ---- Persistent Browser Profiles (cookies/session reuse across runs) ----
  saveProfile(profile: BrowserProfile): void {
    const payload = JSON.stringify(profile);
    if (this.db) {
      this.db
        .prepare(
          `INSERT INTO browser_profiles (name, payload_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET payload_json=excluded.payload_json, updated_at=excluded.updated_at`
        )
        .run(profile.name, payload, profile.updatedAt);
      return;
    }
    this.mem.profiles[profile.name] = profile;
    this.scheduleFlush();
  }

  getProfile(name: string): BrowserProfile | null {
    if (this.db) {
      const row = this.db.prepare('SELECT payload_json FROM browser_profiles WHERE name = ?').get(name);
      return row ? (JSON.parse(String(row.payload_json)) as BrowserProfile) : null;
    }
    return this.mem.profiles[name] ?? null;
  }

  listProfiles(): BrowserProfile[] {
    if (this.db) {
      const rows = this.db
        .prepare('SELECT payload_json FROM browser_profiles ORDER BY updated_at DESC')
        .all();
      return rows.map((r) => JSON.parse(String(r.payload_json)) as BrowserProfile);
    }
    return Object.values(this.mem.profiles).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  deleteProfile(name: string): boolean {
    if (this.db) {
      const existing = this.getProfile(name);
      if (!existing) return false;
      this.db.prepare('DELETE FROM browser_profiles WHERE name = ?').run(name);
      return true;
    }
    if (!this.mem.profiles[name]) return false;
    delete this.mem.profiles[name];
    this.scheduleFlush();
    return true;
  }

  // ---- Usage Telemetry ----
  recordUsage(event: UsageEvent): void {
    if (this.db) {
      this.db
        .prepare(
          `INSERT INTO usage_events (
          operation, target, status, duration_ms, raw_bytes, markdown_bytes,
          estimated_raw_tokens, estimated_markdown_tokens, cache_hit, engine, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          event.operation,
          event.target.slice(0, 500),
          event.status,
          Math.round(event.durationMs),
          event.rawBytes,
          event.markdownBytes,
          event.estimatedRawTokens,
          event.estimatedMarkdownTokens,
          event.cacheHit ? 1 : 0,
          event.engine ?? null,
          event.createdAt
        );
      return;
    }
    this.mem.usage.push({ ...event, id: this.mem.usage.length + 1 });
    if (this.mem.usage.length > 5000) {
      this.mem.usage = this.mem.usage.slice(-5000);
    }
    this.scheduleFlush();
  }

  getUsageSummary(days = 30): UsageSummary {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    let events: UsageEvent[];
    if (this.db) {
      const rows = this.db
        .prepare('SELECT * FROM usage_events WHERE created_at >= ? ORDER BY created_at DESC')
        .all(cutoff);
      events = rows.map((r) => ({
        id: Number(r.id),
        operation: String(r.operation),
        target: String(r.target),
        status: String(r.status) as 'success' | 'error',
        durationMs: Number(r.duration_ms),
        rawBytes: Number(r.raw_bytes),
        markdownBytes: Number(r.markdown_bytes),
        estimatedRawTokens: Number(r.estimated_raw_tokens),
        estimatedMarkdownTokens: Number(r.estimated_markdown_tokens),
        cacheHit: Boolean(r.cache_hit),
        engine: r.engine ? String(r.engine) : undefined,
        createdAt: String(r.created_at),
      }));
    } else {
      events = this.mem.usage.filter((e) => e.createdAt >= cutoff);
    }

    let successfulRequests = 0;
    let failedRequests = 0;
    let cacheHits = 0;
    let totalRawBytes = 0;
    let totalMarkdownBytes = 0;
    let totalRawTokens = 0;
    let totalMarkdownTokens = 0;
    const byOpAccum = new Map<
      string,
      { count: number; totalDur: number; errors: number; tokensSaved: number }
    >();
    const dailyAccum = new Map<string, { requests: number; cacheHits: number; tokensSaved: number }>();

    for (const ev of events) {
      if (ev.status === 'success') successfulRequests++;
      else failedRequests++;
      if (ev.cacheHit) cacheHits++;
      totalRawBytes += ev.rawBytes;
      totalMarkdownBytes += ev.markdownBytes;
      totalRawTokens += ev.estimatedRawTokens;
      totalMarkdownTokens += ev.estimatedMarkdownTokens;
      const saved = Math.max(0, ev.estimatedRawTokens - ev.estimatedMarkdownTokens);

      const op = byOpAccum.get(ev.operation) ?? { count: 0, totalDur: 0, errors: 0, tokensSaved: 0 };
      op.count++;
      op.totalDur += ev.durationMs;
      if (ev.status === 'error') op.errors++;
      op.tokensSaved += saved;
      byOpAccum.set(ev.operation, op);

      const day = ev.createdAt.slice(0, 10);
      const d = dailyAccum.get(day) ?? { requests: 0, cacheHits: 0, tokensSaved: 0 };
      d.requests++;
      if (ev.cacheHit) d.cacheHits++;
      d.tokensSaved += saved;
      dailyAccum.set(day, d);
    }

    const byOperation: UsageSummary['byOperation'] = {};
    for (const [k, v] of byOpAccum.entries()) {
      byOperation[k] = {
        count: v.count,
        avgDurationMs: v.count > 0 ? Math.round(v.totalDur / v.count) : 0,
        errors: v.errors,
        tokensSaved: v.tokensSaved,
      };
    }

    const totalRequests = events.length;
    const tokensSaved = Math.max(0, totalRawTokens - totalMarkdownTokens);
    const tokenSavingsPercent =
      totalRawTokens > 0 ? Math.round((tokensSaved / totalRawTokens) * 1000) / 10 : 0;
    // Rough comparison: ~$0.001 per credit on hosted scraping APIs
    const estimatedCloudCostSavedUsd = Math.round(successfulRequests * 0.0016 * 1000) / 1000;

    return {
      totalRequests,
      successfulRequests,
      failedRequests,
      cacheHits,
      cacheHitRate: totalRequests > 0 ? Math.round((cacheHits / totalRequests) * 1000) / 10 : 0,
      totalRawBytes,
      totalMarkdownBytes,
      totalRawTokens,
      totalMarkdownTokens,
      tokensSaved,
      tokenSavingsPercent,
      quotaMode: 'unlimited',
      costUsd: 0,
      estimatedCloudCostSavedUsd,
      byOperation,
      daily: [...dailyAccum.entries()]
        .map(([date, stats]) => ({ date, ...stats }))
        .sort((a, b) => a.date.localeCompare(b.date)),
    };
  }

  // ---- Skills ----
  saveSkill(skill: SavedSkill): void {
    const payload = JSON.stringify(skill);
    if (this.db) {
      this.db
        .prepare(
          `INSERT INTO skills (id, name, payload_json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, payload_json=excluded.payload_json, updated_at=excluded.updated_at`
        )
        .run(skill.id, skill.name, payload, skill.updatedAt);
      return;
    }
    this.mem.skills[skill.id] = skill;
    this.scheduleFlush();
  }

  listSkills(): SavedSkill[] {
    if (this.db) {
      const rows = this.db.prepare('SELECT payload_json FROM skills ORDER BY updated_at DESC').all();
      return rows.map((r) => JSON.parse(String(r.payload_json)) as SavedSkill);
    }
    return Object.values(this.mem.skills).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  deleteSkill(id: string): boolean {
    if (this.db) {
      const rows = this.db.prepare('SELECT id FROM skills WHERE id = ?').all(id);
      if (rows.length === 0) return false;
      this.db.prepare('DELETE FROM skills WHERE id = ?').run(id);
      return true;
    }
    if (!this.mem.skills[id]) return false;
    delete this.mem.skills[id];
    this.scheduleFlush();
    return true;
  }

  // ---- Feedback ----
  recordFeedback(id: string, kind: string, payload: unknown): void {
    const now = new Date().toISOString();
    const payloadJson = JSON.stringify(payload);
    if (this.db) {
      this.db
        .prepare('INSERT INTO feedback (id, kind, payload_json, created_at) VALUES (?, ?, ?, ?)')
        .run(id, kind, payloadJson, now);
      return;
    }
    this.mem.feedback.push({ id, kind, payloadJson, createdAt: now });
    this.scheduleFlush();
  }
}
