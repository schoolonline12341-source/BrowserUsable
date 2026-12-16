import path from 'node:path';
import os from 'node:os';
import type { BrowserUsableConfig, CdpInterceptMode } from './types.js';

export const VERSION = '1.0.0';

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function parseIntOr(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function parseCdpHeaders(raw: string | undefined): Record<string, string> | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (k.trim() && v !== undefined && v !== null) out[k.trim()] = String(v);
      }
      return Object.keys(out).length > 0 ? out : undefined;
    } catch {
      return undefined;
    }
  }
  const out: Record<string, string> = {};
  for (const part of trimmed.split(',')) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key && val) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseCdpInterceptMode(raw: string | undefined): CdpInterceptMode {
  const val = (raw ?? '').trim().toLowerCase();
  if (val === 'document' || val === 'doc') return 'document';
  if (val === 'off' || val === 'false' || val === '0' || val === 'none') return 'off';
  return 'all';
}

export function resolveConfig(overrides: Partial<BrowserUsableConfig> = {}): BrowserUsableConfig {
  const defaultDataDir = process.env.BROWSERUSABLE_DATA_DIR || path.join(process.cwd(), '.browserusable');

  return {
    dataDir: overrides.dataDir ?? defaultDataDir,
    allowPrivateNetwork:
      overrides.allowPrivateNetwork ?? parseBool(process.env.BROWSERUSABLE_ALLOW_PRIVATE_NETWORK, false),
    respectRobotsTxt: overrides.respectRobotsTxt ?? parseBool(process.env.BROWSERUSABLE_RESPECT_ROBOTS, true),
    defaultTimeoutMs: overrides.defaultTimeoutMs ?? parseIntOr(process.env.BROWSERUSABLE_TIMEOUT_MS, 25_000),
    defaultCacheTtlMs:
      overrides.defaultCacheTtlMs ?? parseIntOr(process.env.BROWSERUSABLE_CACHE_TTL_MS, 10 * 60 * 1000),
    defaultUserAgent:
      overrides.defaultUserAgent ??
      process.env.BROWSERUSABLE_USER_AGENT ??
      `Mozilla/5.0 (compatible; BrowserUsable/${VERSION}; +https://github.com/schoolonline12341-source/BrowserUsable)`,
    maxBodyBytes:
      overrides.maxBodyBytes ?? parseIntOr(process.env.BROWSERUSABLE_MAX_BODY_BYTES, 15 * 1024 * 1024),
    maxConcurrentCrawls:
      overrides.maxConcurrentCrawls ?? parseIntOr(process.env.BROWSERUSABLE_MAX_CONCURRENCY, 6),
    perDomainDelayMs:
      overrides.perDomainDelayMs ?? parseIntOr(process.env.BROWSERUSABLE_DOMAIN_DELAY_MS, 150),
    chromePath: overrides.chromePath ?? process.env.BROWSERUSABLE_CHROME_PATH ?? process.env.CHROME_PATH,
    cdpUrl: overrides.cdpUrl ?? process.env.BROWSERUSABLE_CDP_URL,
    cdpHeaders: overrides.cdpHeaders ?? parseCdpHeaders(process.env.BROWSERUSABLE_CDP_HEADERS),
    cdpInterceptMode:
      overrides.cdpInterceptMode ?? parseCdpInterceptMode(process.env.BROWSERUSABLE_CDP_INTERCEPT),
    allowInsecureCdp:
      overrides.allowInsecureCdp ?? parseBool(process.env.BROWSERUSABLE_ALLOW_INSECURE_CDP, false),
    closeRemoteCdp: overrides.closeRemoteCdp ?? parseBool(process.env.BROWSERUSABLE_CDP_CLOSE_REMOTE, false),
    cdpStopUrl: overrides.cdpStopUrl ?? process.env.BROWSERUSABLE_CDP_STOP_URL ?? undefined,
    cdpStopHeaders: overrides.cdpStopHeaders ?? parseCdpHeaders(process.env.BROWSERUSABLE_CDP_STOP_HEADERS),
    allowCdpEval: overrides.allowCdpEval ?? parseBool(process.env.BROWSERUSABLE_ALLOW_CDP_EVAL, false),
    allowCookieExport:
      overrides.allowCookieExport ?? parseBool(process.env.BROWSERUSABLE_ALLOW_COOKIE_EXPORT, false),
    maxCdpSessions: overrides.maxCdpSessions ?? parseIntOr(process.env.BROWSERUSABLE_MAX_CDP_SESSIONS, 4),
    maxCdpTabsPerSession:
      overrides.maxCdpTabsPerSession ?? parseIntOr(process.env.BROWSERUSABLE_MAX_CDP_TABS, 8),
    rateLimitPerMinute:
      overrides.rateLimitPerMinute ?? parseIntOr(process.env.BROWSERUSABLE_RATE_LIMIT_PER_MINUTE, 0),
    trustProxy: overrides.trustProxy ?? parseBool(process.env.BROWSERUSABLE_TRUST_PROXY, false),
    enableScheduler: overrides.enableScheduler ?? parseBool(process.env.BROWSERUSABLE_ENABLE_SCHEDULER, true),
    allowLocalFileParse:
      overrides.allowLocalFileParse ?? parseBool(process.env.BROWSERUSABLE_ALLOW_LOCAL_FILES, false),
    allowedFileRoot: overrides.allowedFileRoot ?? process.env.BROWSERUSABLE_FILE_ROOT ?? process.cwd(),
    apiKey: overrides.apiKey ?? process.env.BROWSERUSABLE_API_KEY ?? undefined,
    corsOrigins: (
      overrides.corsOrigins ??
      (process.env.BROWSERUSABLE_CORS_ORIGINS ? process.env.BROWSERUSABLE_CORS_ORIGINS.split(',') : [])
    )
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean),
    searxngUrl: overrides.searxngUrl ?? process.env.SEARXNG_URL,
    braveApiKey: overrides.braveApiKey ?? process.env.BRAVE_API_KEY,
    tavilyApiKey: overrides.tavilyApiKey ?? process.env.TAVILY_API_KEY,
    serperApiKey: overrides.serperApiKey ?? process.env.SERPER_API_KEY,
    openaiApiKey: overrides.openaiApiKey ?? process.env.OPENAI_API_KEY,
    openaiBaseUrl: overrides.openaiBaseUrl ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    openaiModel: overrides.openaiModel ?? process.env.OPENAI_MODEL ?? 'gpt-4o-mini',
    anthropicApiKey: overrides.anthropicApiKey ?? process.env.ANTHROPIC_API_KEY,
    anthropicModel: overrides.anthropicModel ?? process.env.ANTHROPIC_MODEL ?? 'claude-3-5-haiku-latest',
    ollamaUrl: overrides.ollamaUrl ?? process.env.OLLAMA_URL,
    ollamaModel: overrides.ollamaModel ?? process.env.OLLAMA_MODEL ?? 'llama3.2',
  };
}

export function getHomeDataDir(): string {
  return path.join(os.homedir(), '.browserusable');
}
