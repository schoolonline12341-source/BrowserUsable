import { getDomain } from 'tldts';

/**
 * RFC 6265-style domain/path/secure-scoped cookie jar for BrowserUsable sessions & profiles.
 * Prevents cross-domain cookie leakage (e.g. cookies from 127.0.0.1 are never sent to localhost
 * or third-party hosts, and a response cannot set cookies for a domain it does not own or for a
 * public suffix such as "com" or "co.uk").
 */

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  hostOnly: boolean;
  secure: boolean;
  expiresAt?: number;
}

export type LegacyOrScopedCookies = StoredCookie[] | Record<string, string>;

function defaultCookiePath(urlPath: string): string {
  if (!urlPath || !urlPath.startsWith('/')) return '/';
  if (urlPath === '/') return '/';
  const lastSlash = urlPath.lastIndexOf('/');
  return lastSlash <= 0 ? '/' : urlPath.slice(0, lastSlash);
}

function domainMatches(requestHost: string, cookieDomain: string, hostOnly: boolean): boolean {
  const req = requestHost.toLowerCase().replace(/^\[|\]$/g, '');
  const dom = cookieDomain
    .toLowerCase()
    .replace(/^\./, '')
    .replace(/^\[|\]$/g, '');
  if (!dom) return false;
  if (hostOnly) return req === dom;
  if (req === dom) return true;
  // IP addresses must only exact-match
  if (/^[\d.]+$/.test(req) || req.includes(':')) return false;
  return req.endsWith(`.${dom}`);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  const req = requestPath || '/';
  const cp = cookiePath || '/';
  if (req === cp) return true;
  if (req.startsWith(cp)) {
    if (cp.endsWith('/')) return true;
    return req[cp.length] === '/';
  }
  return false;
}

export function normalizeCookieJar(
  raw: LegacyOrScopedCookies | undefined,
  fallbackUrl?: string
): StoredCookie[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    const now = Date.now();
    return raw.filter((c) => c && c.name && c.domain && (!c.expiresAt || c.expiresAt > now));
  }
  // Legacy flat Record<string, string>: scope strictly as hostOnly to fallbackUrl
  if (!fallbackUrl) return [];
  let host: string;
  try {
    host = new URL(fallbackUrl).hostname.toLowerCase();
  } catch {
    return [];
  }
  return Object.entries(raw).map(([name, value]) => ({
    name,
    value,
    domain: host,
    path: '/',
    hostOnly: true,
    secure: false,
  }));
}

export function mergeSetCookies(
  existing: LegacyOrScopedCookies | undefined,
  setCookies: string[],
  responseUrl: string
): StoredCookie[] {
  let u: URL;
  try {
    u = new URL(responseUrl);
  } catch {
    return normalizeCookieJar(existing);
  }
  const respHost = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const now = Date.now();
  const jar = normalizeCookieJar(existing, responseUrl).filter((c) => !c.expiresAt || c.expiresAt > now);

  for (const line of setCookies) {
    const segments = line
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length === 0) continue;
    const eq = segments[0].indexOf('=');
    if (eq <= 0) continue;
    const name = segments[0].slice(0, eq).trim();
    const value = segments[0].slice(eq + 1).trim();
    if (!name) continue;

    let domain = respHost;
    let hostOnly = true;
    let path = defaultCookiePath(u.pathname);
    let secure = false;
    let expiresAt: number | undefined;
    let expired = false;

    for (let i = 1; i < segments.length; i++) {
      const attr = segments[i];
      const attrEq = attr.indexOf('=');
      const attrName = (attrEq === -1 ? attr : attr.slice(0, attrEq)).trim().toLowerCase();
      const attrVal = attrEq === -1 ? '' : attr.slice(attrEq + 1).trim();

      if (attrName === 'domain' && attrVal) {
        const cleaned = attrVal
          .toLowerCase()
          .replace(/^\./, '')
          .replace(/^\[|\]$/g, '');
        // Reject public-suffix Domain attributes (e.g. Domain=com, Domain=co.uk, Domain=github.io)
        const isIp = /^[\d.]+$/.test(cleaned) || cleaned.includes(':');
        if (!isIp && cleaned !== 'localhost' && getDomain(cleaned, { allowPrivateDomains: true }) === null) {
          domain = '';
          break;
        }
        // Reject cookie tossing: response host must domain-match the requested Domain attribute
        if (!domainMatches(respHost, cleaned, false)) {
          domain = '';
          break;
        }
        domain = cleaned;
        hostOnly = false;
      } else if (attrName === 'path' && attrVal.startsWith('/')) {
        path = attrVal;
      } else if (attrName === 'secure') {
        secure = true;
      } else if (attrName === 'max-age') {
        const sec = Number.parseInt(attrVal, 10);
        if (Number.isFinite(sec)) {
          if (sec <= 0) expired = true;
          else expiresAt = now + sec * 1000;
        }
      } else if (attrName === 'expires' && expiresAt === undefined) {
        const ts = Date.parse(attrVal);
        if (Number.isFinite(ts)) {
          if (ts <= now) expired = true;
          else expiresAt = ts;
        }
      }
    }

    if (!domain) continue;

    const idx = jar.findIndex((c) => c.name === name && c.domain === domain && c.path === path);
    if (expired) {
      if (idx !== -1) jar.splice(idx, 1);
      continue;
    }

    const cookie: StoredCookie = { name, value, domain, path, hostOnly, secure, expiresAt };
    if (idx !== -1) jar[idx] = cookie;
    else jar.push(cookie);
  }

  return jar;
}

export function formatCookieHeaderForUrl(jar: LegacyOrScopedCookies | undefined, requestUrl: string): string {
  let u: URL;
  try {
    u = new URL(requestUrl);
  } catch {
    return '';
  }
  const now = Date.now();
  const isHttps = u.protocol === 'https:';
  const reqHost = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const reqPath = u.pathname || '/';

  const scoped = normalizeCookieJar(jar, requestUrl);
  const matching = scoped.filter((c) => {
    if (c.expiresAt && c.expiresAt <= now) return false;
    if (c.secure && !isHttps) return false;
    if (!domainMatches(reqHost, c.domain, c.hostOnly)) return false;
    if (!pathMatches(reqPath, c.path)) return false;
    return true;
  });

  return matching.map((c) => `${c.name}=${c.value}`).join('; ');
}

export function summarizeCookieJar(jar: LegacyOrScopedCookies | undefined): {
  cookieCount: number;
  cookieNames: string[];
  cookieDomains: string[];
} {
  const list = Array.isArray(jar) ? jar : jar ? Object.keys(jar).map((name) => ({ name, domain: '' })) : [];
  return {
    cookieCount: list.length,
    cookieNames: [...new Set(list.map((c) => c.name))],
    cookieDomains: [...new Set(list.map((c) => c.domain).filter(Boolean))],
  };
}
