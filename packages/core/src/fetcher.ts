import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import {
  formatCookieHeaderForUrl,
  type LegacyOrScopedCookies,
  mergeSetCookies,
  type StoredCookie,
} from './cookies.js';
import { assertSafeUrl, isPrivateIpv4, isPrivateIpv6 } from './security.js';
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
  setCookiesByHop: Array<{ url: string; setCookies: string[] }>;
  cookies: StoredCookie[];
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

export function decompressBody(buf: Buffer, contentEncoding: string, maxOutputLength: number): Buffer {
  const enc = contentEncoding.toLowerCase().trim();
  const opts = { maxOutputLength };
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf, opts);
    if (enc === 'deflate') return zlib.inflateSync(buf, opts);
    if (enc === 'br') return zlib.brotliDecompressSync(buf, opts);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error(`Response body exceeded maxBytes (${maxOutputLength}) after ${enc} decompression`, {
        cause: err,
      });
    }
    return buf;
  }
  return buf;
}

export async function resolvePinnedAddress(
  hostname: string,
  options: { allowPrivateNetwork?: boolean } = {}
): Promise<{ address: string; family: 4 | 6 }> {
  const allowPrivate = options.allowPrivateNetwork ?? false;
  const clean = hostname.replace(/^\[|\]$/g, '');
  const ipVer = net.isIP(clean);
  if (ipVer === 4) {
    if (!allowPrivate && isPrivateIpv4(clean)) {
      throw new Error(`Blocked private/internal IPv4 address "${clean}"`);
    }
    return { address: clean, family: 4 };
  }
  if (ipVer === 6) {
    if (!allowPrivate && isPrivateIpv6(clean)) {
      throw new Error(`Blocked private/internal IPv6 address "${clean}"`);
    }
    return { address: clean, family: 6 };
  }
  const addrs = await dns.lookup(clean, { all: true, verbatim: true });
  if (addrs.length === 0) throw new Error(`DNS resolution failed for "${hostname}"`);
  if (!allowPrivate) {
    for (const a of addrs) {
      if (a.family === 4 && isPrivateIpv4(a.address)) {
        throw new Error(`Blocked hostname "${hostname}": resolves to private IPv4 ${a.address}`);
      }
      if (a.family === 6 && isPrivateIpv6(a.address)) {
        throw new Error(`Blocked hostname "${hostname}": resolves to private IPv6 ${a.address}`);
      }
    }
  }
  return { address: addrs[0].address, family: addrs[0].family === 6 ? 6 : 4 };
}

export async function pinnedNodeFetch(
  urlStr: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string | URLSearchParams | Buffer;
    timeoutMs: number;
    maxBytes: number;
    allowPrivateNetwork?: boolean;
  }
): Promise<{
  status: number;
  headers: Record<string, string>;
  setCookies: string[];
  body: Buffer;
}> {
  const u = new URL(urlStr);
  const pinned = await resolvePinnedAddress(u.hostname, {
    allowPrivateNetwork: init.allowPrivateNetwork,
  });
  const isHttps = u.protocol === 'https:';
  const lib = isHttps ? https : http;
  const reqHeaders: Record<string, string> = {
    'Accept-Encoding': 'gzip, deflate, br',
    ...init.headers,
  };
  let bodyBuf: Buffer | undefined;
  if (init.body !== undefined) {
    bodyBuf = Buffer.isBuffer(init.body)
      ? init.body
      : Buffer.from(init.body instanceof URLSearchParams ? init.body.toString() : init.body, 'utf8');
    if (!reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
      reqHeaders['Content-Length'] = String(bodyBuf.byteLength);
    }
  }

  return await new Promise((resolve, reject) => {
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname.replace(/^\[|\]$/g, ''),
        port: u.port || (isHttps ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: init.method,
        headers: reqHeaders,
        timeout: init.timeoutMs,
        ...(isHttps ? { servername: u.hostname.replace(/^\[|\]$/g, '') } : {}),
        // Pin socket connection strictly to the pre-validated IP address (prevents DNS rebinding TOCTOU)
        lookup: (_host, _opts, cb) => {
          cb(null, pinned.address, pinned.family);
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let truncated = false;
        let finished = false;
        res.on('data', (chunk: Buffer) => {
          if (truncated) return;
          total += chunk.byteLength;
          if (total > init.maxBytes) {
            const room = init.maxBytes - (total - chunk.byteLength);
            if (room > 0) chunks.push(chunk.subarray(0, room));
            truncated = true;
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        const finish = (premature: boolean) => {
          if (finished) return;
          finished = true;
          if (premature && !truncated) {
            reject(new Error('Connection closed prematurely before response completed'));
            return;
          }
          const headersObj: Record<string, string> = {};
          const setCookies: string[] = [];
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            const lk = k.toLowerCase();
            if (lk === 'set-cookie') {
              if (Array.isArray(v)) setCookies.push(...v);
              else setCookies.push(v);
              headersObj[lk] = Array.isArray(v) ? v.join(', ') : v;
            } else {
              headersObj[lk] = Array.isArray(v) ? v.join(', ') : v;
            }
          }
          const rawBuf = Buffer.concat(chunks);
          let body: Buffer;
          try {
            body =
              truncated || !headersObj['content-encoding']
                ? rawBuf
                : decompressBody(rawBuf, headersObj['content-encoding'], init.maxBytes);
          } catch (err) {
            reject(err);
            return;
          }
          resolve({ status: res.statusCode ?? 0, headers: headersObj, setCookies, body });
        };
        res.on('end', () => finish(false));
        res.on('close', () => finish(true));
        res.on('error', (err) => {
          if (finished) return;
          finished = true;
          reject(err);
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${init.timeoutMs}ms`));
    });
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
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
      cookies?: LegacyOrScopedCookies;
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
        let currentUrl = (
          await assertSafeUrl(rawUrl, { allowPrivateNetwork: this.config.allowPrivateNetwork })
        ).toString();
        let method = options.method ?? 'GET';
        let body = options.body;
        const redirectChain: string[] = [];
        const allSetCookies: string[] = [];
        const setCookiesByHop: Array<{ url: string; setCookies: string[] }> = [];
        let jar: StoredCookie[] = mergeSetCookies(options.cookies, [], currentUrl);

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
          const cookieStr = formatCookieHeaderForUrl(jar, currentUrl);
          if (cookieStr && !reqHeaders.Cookie && !reqHeaders.cookie) {
            reqHeaders.Cookie = cookieStr;
          }

          let status: number;
          let headersObj: Record<string, string>;
          let setCookies: string[];
          let buf: Buffer;

          if (!this.config.allowPrivateNetwork) {
            // Use DNS-pinned node:http/https to eliminate DNS rebinding TOCTOU
            const pinnedRes = await pinnedNodeFetch(currentUrl, {
              method,
              headers: reqHeaders,
              body,
              timeoutMs,
              maxBytes,
            });
            status = pinnedRes.status;
            headersObj = pinnedRes.headers;
            setCookies = pinnedRes.setCookies;
            buf = pinnedRes.body;
          } else {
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
            const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
            setCookies = typeof getSetCookie === 'function' ? getSetCookie.call(res.headers) : [];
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
            buf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
            headersObj = {};
            res.headers.forEach((v, k) => {
              headersObj[k.toLowerCase()] = v;
            });
            status = res.status;
          }

          if (setCookies.length > 0) {
            allSetCookies.push(...setCookies);
            setCookiesByHop.push({ url: currentUrl, setCookies });
            jar = mergeSetCookies(jar, setCookies, currentUrl);
          }

          const location = headersObj.location;
          if (followRedirects && location && status >= 300 && status < 400) {
            const nextUrl = new URL(location, currentUrl).toString();
            await assertSafeUrl(nextUrl, { allowPrivateNetwork: this.config.allowPrivateNetwork });
            redirectChain.push(currentUrl);
            currentUrl = nextUrl;
            if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
              method = 'GET';
              body = undefined;
            }
            continue;
          }

          const contentType = headersObj['content-type'] ?? '';

          // Retry transient 429 / 502 / 503 / 504 on idempotent GET
          if (method === 'GET' && [429, 502, 503, 504].includes(status) && attempt < retries) {
            const retryAfter = Number.parseFloat(headersObj['retry-after'] ?? '');
            const backoff = Number.isFinite(retryAfter)
              ? Math.min(retryAfter * 1000, 5000)
              : 300 * Math.pow(2, attempt) + Math.floor(Math.random() * 150);
            await new Promise((r) => setTimeout(r, backoff));
            throw new Error(`HTTP ${status}`);
          }

          return {
            url: rawUrl,
            finalUrl: currentUrl,
            statusCode: status,
            headers: headersObj,
            body: buf,
            text: decodeBody(buf, contentType),
            contentType,
            redirectChain,
            setCookies: allSetCookies,
            setCookiesByHop,
            cookies: jar,
          };
        }
        throw new Error(`Too many redirects (>${maxRedirects}) fetching ${rawUrl}`);
      } catch (err) {
        const rawErr = err as Error & { cause?: { message?: string; code?: string } };
        const causeMsg = rawErr.cause?.message || rawErr.cause?.code;
        if (causeMsg && rawErr.message === 'fetch failed') {
          const hint =
            rawErr.cause?.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
            rawErr.cause?.code === 'SELF_SIGNED_CERT_IN_CHAIN'
              ? ' (hint: set NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt if running behind a proxy)'
              : '';
          lastError = new Error(`fetch failed: ${causeMsg}${hint}`);
        } else {
          lastError = rawErr;
        }
        const msg = lastError.message || '';
        // Never retry SSRF blocks, invalid URLs, or decompression bombs
        if (
          msg.startsWith('Blocked ') ||
          msg.startsWith('Invalid URL') ||
          msg.startsWith('Disallowed protocol') ||
          msg.startsWith('URLs with embedded') ||
          msg.startsWith('Response body exceeded ')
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
