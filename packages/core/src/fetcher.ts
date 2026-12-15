import { assertSafeUrl } from './security.js';
import type { BrowserUsableConfig } from './types.js';

export interface FetchPageResponse {
  url: string;
  finalUrl: string;
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
  text: string;
  contentType: string;
  redirectChain: string[];
  setCookies: string[];
}

export class DomainRateLimiter {
  private lastHit = new Map<string, number>();

  async wait(hostname: string, minDelayMs: number): Promise<void> {
    if (minDelayMs <= 0) return;
    const now = Date.now();
    const prev = this.lastHit.get(hostname) ?? 0;
    const waitMs = prev + minDelayMs - now;
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    this.lastHit.set(hostname, Date.now());
  }
}

export function detectCharset(contentType: string, buf: Buffer): string {
  const headerMatch = contentType.match(/charset=([^\s;]+)/i);
  if (headerMatch) {
    const cs = headerMatch[1].replace(/["']/g, '').toLowerCase();
    if (cs === 'iso-8859-1' || cs === 'latin1' || cs === 'windows-1252') return 'latin1';
    if (cs === 'utf8' || cs === 'utf-8') return 'utf8';
  }
  const head = buf.subarray(0, 2048).toString('latin1');
  const metaMatch = head.match(/<meta[^>]+charset=["']?([a-zA-Z0-9_-]+)/i);
  if (metaMatch) {
    const cs = metaMatch[1].toLowerCase();
    if (cs === 'iso-8859-1' || cs === 'latin1' || cs === 'windows-1252') return 'latin1';
  }
  return 'utf8';
}

export function decodeBody(buf: Buffer, contentType: string): string {
  const cs = detectCharset(contentType, buf);
  if (cs === 'latin1') {
    return buf.toString('latin1');
  }
  return buf.toString('utf8');
}

function formatCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

export function parseSetCookies(setCookies: string[], existing: Record<string, string> = {}): Record<string, string> {
  const out = { ...existing };
  for (const line of setCookies) {
    const first = line.split(';')[0];
    const eq = first.indexOf('=');
    if (eq === -1) continue;
    const name = first.slice(0, eq).trim();
    const val = first.slice(eq + 1).trim();
    if (name) out[name] = val;
  }
  return out;
}

export class SmartFetcher {
  private limiter = new DomainRateLimiter();

  constructor(private readonly config: BrowserUsableConfig) {}

  async fetch(
    rawUrl: string,
    options: {
      method?: string;
      headers?: Record<string, string>;
      body?: string | URLSearchParams | Buffer;
      timeoutMs?: number;
      followRedirects?: boolean;
      maxRedirects?: number;
      cookies?: Record<string, string>;
      retries?: number;
      maxBytes?: number;
      userAgent?: string;
      skipRateLimit?: boolean;
    } = {}
  ): Promise<FetchPageResponse> {
    const retries = options.retries ?? 2;
    const maxBytes = options.maxBytes ?? this.config.maxBodyBytes;
    const timeoutMs = options.timeoutMs ?? this.config.defaultTimeoutMs;
    const followRedirects = options.followRedirects ?? true;
    const maxRedirects = options.maxRedirects ?? 8;

    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        let currentUrl = (await assertSafeUrl(rawUrl, { allowPrivateNetwork: this.config.allowPrivateNetwork })).toString();
        let method = options.method ?? 'GET';
        let body = options.body;
        const redirectChain: string[] = [];
        const allSetCookies: string[] = [];
        let jar = { ...(options.cookies ?? {}) };

        for (let hop = 0; hop <= maxRedirects; hop++) {
          const parsed = new URL(currentUrl);
          if (!options.skipRateLimit) {
            await this.limiter.wait(parsed.hostname, this.config.perDomainDelayMs);
          }

          const reqHeaders: Record<string, string> = {
            'User-Agent': options.userAgent ?? this.config.defaultUserAgent,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
            'Accept-Language': 'en-US,en;q=0.9',
            ...options.headers,
          };
          const cookieStr = formatCookieHeader(jar);
          if (cookieStr && !reqHeaders.Cookie && !reqHeaders.cookie) {
            reqHeaders.Cookie = cookieStr;
          }

          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          let res: Response;
          try {
            res = await fetch(currentUrl, {
              method,
              headers: reqHeaders,
              body: body as BodyInit | undefined,
              redirect: 'manual',
              signal: controller.signal,
            });
          } finally {
            clearTimeout(timer);
          }

          // Collect Set-Cookie headers
          const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
          const setCookies = typeof getSetCookie === 'function' ? getSetCookie.call(res.headers) : [];
          if (setCookies.length > 0) {
            allSetCookies.push(...setCookies);
            jar = parseSetCookies(setCookies, jar);
          }

          const location = res.headers.get('location');
          if (followRedirects && location && res.status >= 300 && res.status < 400) {
            const nextUrl = new URL(location, currentUrl).toString();
            await assertSafeUrl(nextUrl, { allowPrivateNetwork: this.config.allowPrivateNetwork });
            redirectChain.push(currentUrl);
            currentUrl = nextUrl;
            if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
              method = 'GET';
              body = undefined;
            }
            continue;
          }

          // Read body up to maxBytes
          const chunks: Uint8Array[] = [];
          let total = 0;
          if (res.body) {
            const reader = res.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                total += value.byteLength;
                if (total > maxBytes) {
                  await reader.cancel();
                  const room = maxBytes - (total - value.byteLength);
                  if (room > 0) chunks.push(value.subarray(0, room));
                  break;
                }
                chunks.push(value);
              }
            }
          }
          const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
          const headersObj: Record<string, string> = {};
          res.headers.forEach((v, k) => {
            headersObj[k.toLowerCase()] = v;
          });
          const contentType = headersObj['content-type'] ?? '';

          // Retry transient 429 / 502 / 503 / 504 on idempotent GET
          if (
            method === 'GET' &&
            [429, 502, 503, 504].includes(res.status) &&
            attempt < retries
          ) {
            const retryAfter = Number.parseFloat(headersObj['retry-after'] ?? '');
            const backoff = Number.isFinite(retryAfter)
              ? Math.min(retryAfter * 1000, 5000)
              : 300 * Math.pow(2, attempt) + Math.floor(Math.random() * 150);
            await new Promise((r) => setTimeout(r, backoff));
            throw new Error(`HTTP ${res.status}`);
          }

          return {
            url: rawUrl,
            finalUrl: currentUrl,
            statusCode: res.status,
            headers: headersObj,
            body: buf,
            text: decodeBody(buf, contentType),
            contentType,
            redirectChain,
            setCookies: allSetCookies,
          };
        }
        throw new Error(`Too many redirects (>${maxRedirects}) fetching ${rawUrl}`);
      } catch (err) {
        const rawErr = err as Error & { cause?: { message?: string; code?: string } };
        const causeMsg = rawErr.cause?.message || rawErr.cause?.code;
        if (causeMsg && rawErr.message === 'fetch failed') {
          const hint =
            rawErr.cause?.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || rawErr.cause?.code === 'SELF_SIGNED_CERT_IN_CHAIN'
              ? ' (hint: set NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt if running behind a proxy)'
              : '';
          lastError = new Error(`fetch failed: ${causeMsg}${hint}`);
        } else {
          lastError = rawErr;
        }
        const msg = lastError.message || '';
        // Never retry SSRF blocks or invalid URLs
        if (
          msg.startsWith('Blocked ') ||
          msg.startsWith('Invalid URL') ||
          msg.startsWith('Disallowed protocol') ||
          msg.startsWith('URLs with embedded')
        ) {
          throw lastError;
        }
        if (attempt < retries) {
          const backoff = 250 * Math.pow(2, attempt) + Math.floor(Math.random() * 150);
          await new Promise((r) => setTimeout(r, backoff));
          continue;
        }
      }
    }
    throw lastError ?? new Error(`Failed to fetch ${rawUrl}`);
  }
}
