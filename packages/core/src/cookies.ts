import { Cookie, CookieJar, canonicalDomain } from 'tough-cookie';

/**
 * RFC 6265 cookie jar backed by `tough-cookie` with `rejectPublicSuffixes: true`.
 * Preserves BrowserUsable's `StoredCookie[]` serialization format while delegating
 * parsing, domain/path matching, expiry, Secure, and public-suffix rejection to RFC-compliant code.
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

function createJar(): CookieJar {
  return new CookieJar(undefined, {
    rejectPublicSuffixes: true,
    allowSpecialUseDomain: true,
    looseMode: false,
  });
}

function hydrateJar(raw: LegacyOrScopedCookies | undefined, fallbackUrl?: string): CookieJar {
  const jar = createJar();
  const list = normalizeCookieJar(raw, fallbackUrl);
  for (const c of list) {
    const cookie = new Cookie({
      key: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      hostOnly: c.hostOnly,
      secure: c.secure,
      ...(c.expiresAt ? { expires: new Date(c.expiresAt) } : {}),
    });
    const hostUrl = `${c.secure ? 'https' : 'http'}://${c.domain.replace(/^\./, '')}${c.path || '/'}`;
    try {
      jar.setCookieSync(cookie, hostUrl, { ignoreError: true });
    } catch {
      // skip invalid persisted entry
    }
  }
  return jar;
}

function dumpJar(jar: CookieJar): StoredCookie[] {
  const serialized = jar.toJSON();
  const now = Date.now();
  const out: StoredCookie[] = [];
  for (const entry of serialized.cookies ?? []) {
    if (!entry.key || !entry.domain) continue;
    const rawMaxAge = typeof entry.maxAge === 'number' ? entry.maxAge : undefined;
    if (rawMaxAge !== undefined && rawMaxAge <= 0) continue;
    const expiresTs =
      rawMaxAge !== undefined && Number.isFinite(rawMaxAge)
        ? now + rawMaxAge * 1000
        : typeof entry.expires === 'string' && entry.expires !== 'Infinity'
          ? Date.parse(entry.expires)
          : undefined;
    if (expiresTs !== undefined && Number.isFinite(expiresTs) && expiresTs <= now) continue;
    out.push({
      name: String(entry.key),
      value: String(entry.value ?? ''),
      domain: canonicalDomain(String(entry.domain)) ?? String(entry.domain).toLowerCase(),
      path: String(entry.path || '/'),
      hostOnly: Boolean(entry.hostOnly),
      secure: Boolean(entry.secure),
      ...(expiresTs !== undefined && Number.isFinite(expiresTs) ? { expiresAt: expiresTs } : {}),
    });
  }
  return out;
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
    host = new URL(fallbackUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '');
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
  try {
    new URL(responseUrl);
  } catch {
    return normalizeCookieJar(existing);
  }
  const jar = hydrateJar(existing, responseUrl);
  for (const line of setCookies) {
    if (!line || !line.trim()) continue;
    try {
      // tough-cookie enforces RFC 6265 domain matching, cookie-tossing defense, public-suffix rejection,
      // Max-Age/Expires precedence, and default-path calculation.
      jar.setCookieSync(line, responseUrl, { ignoreError: true });
    } catch {
      // ignore malformed or rejected cookie
    }
  }
  return dumpJar(jar);
}

export function formatCookieHeaderForUrl(jar: LegacyOrScopedCookies | undefined, requestUrl: string): string {
  try {
    new URL(requestUrl);
  } catch {
    return '';
  }
  const hydrated = hydrateJar(jar, requestUrl);
  try {
    return hydrated.getCookieStringSync(requestUrl);
  } catch {
    return '';
  }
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
