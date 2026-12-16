import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';

const METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata.aws.internal',
  'instance-data',
]);

export function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('URL is empty');
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Disallowed protocol "${parsed.protocol}" (only http/https are supported)`);
  }
  parsed.hash = '';
  return parsed.toString();
}

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'apikey',
  'api_key',
  'key',
  'secret',
  'sig',
  'signature',
  'authorization',
  'auth',
  'access_token',
  'password',
  'pass',
  'session',
  'sessionid',
]);

/**
 * Redacts userinfo credentials and sensitive query parameter values (and ALL query values on ws/wss URLs)
 * with `[redacted]` before displaying URLs in doctor responses, UI views, warnings, or error messages.
 */
export function redactUrlSecrets(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const hasCreds = Boolean(parsed.username || parsed.password);
    if (hasCreds) {
      parsed.username = 'redacted';
      parsed.password = '';
    }
    parsed.hash = '';
    const isWs = parsed.protocol === 'wss:' || parsed.protocol === 'ws:';
    if (parsed.search) {
      const pairs: string[] = [];
      for (const [key, value] of parsed.searchParams.entries()) {
        if (isWs || SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
          pairs.push(`${encodeURIComponent(key)}=[redacted]`);
        } else {
          pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
        }
      }
      parsed.search = `?${pairs.join('&')}`;
    }
    let out = parsed.toString();
    if (hasCreds) out = out.replace('://redacted@', '://[redacted]@');
    return out.replace(/%5Bredacted%5D/gi, '[redacted]');
  } catch {
    return trimmed
      .replace(/:\/\/[^/@\s]+@/, '://[redacted]@')
      .replace(/\?[^#\s]*/, '?[redacted]')
      .replace(/#.*$/, '');
  }
}

export function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a >= 224) return true; // multicast/reserved
  return false;
}

function parseIpv6Hextets(raw: string): number[] | null {
  let ip = raw.toLowerCase().replace(/^\[|\]$/g, '');
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);

  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) into two hextets
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = ip.slice(lastColon + 1);
    if (!net.isIPv4(v4)) return null;
    const octets = v4.split('.').map((o) => Number.parseInt(o, 10));
    const h1 = ((octets[0] << 8) | octets[1]).toString(16);
    const h2 = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${h1}:${h2}`;
  }

  const dblIdx = ip.indexOf('::');
  if (dblIdx !== -1) {
    if (ip.indexOf('::', dblIdx + 1) !== -1) return null;
    const left = ip.slice(0, dblIdx).split(':').filter(Boolean);
    const right = ip
      .slice(dblIdx + 2)
      .split(':')
      .filter(Boolean);
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    const full = [...left, ...Array(missing).fill('0'), ...right];
    const nums = full.map((h) => Number.parseInt(h, 16));
    return nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff) ? null : nums;
  }

  const parts = ip.split(':');
  if (parts.length !== 8) return null;
  const nums = parts.map((h) => Number.parseInt(h, 16));
  return nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff) ? null : nums;
}

function hextetsToIpv4(high: number, low: number): string {
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

/**
 * Canonicalizes IPv4-mapped IPv6 literals (e.g. "[::ffff:127.0.0.1]" or "[::ffff:7f00:1]")
 * to dotted IPv4 ("127.0.0.1"). Non-mapped hosts are returned stripped of brackets and lowercased.
 */
export function canonicalizeIpv4MappedIpv6(raw: string): string {
  const clean = raw.toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean.includes(':')) return clean;
  const h = parseIpv6Hextets(clean);
  if (!h) return clean;
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return hextetsToIpv4(h[6], h[7]);
  }
  return clean;
}

export function isPrivateIpv6(ip: string): boolean {
  const h = parseIpv6Hextets(ip);
  if (!h) return true; // fail closed on unparseable IPv6

  const allZeroPrefix6 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
  // Unspecified :: or loopback ::1
  if (allZeroPrefix6 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
  // IPv4-compatible ::a.b.c.d
  if (allZeroPrefix6) return isPrivateIpv4(hextetsToIpv4(h[6], h[7]));
  // IPv4-mapped ::ffff:a.b.c.d or ::ffff:7f00:1
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return isPrivateIpv4(hextetsToIpv4(h[6], h[7]));
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return isPrivateIpv4(hextetsToIpv4(h[6], h[7]));
  }
  // NAT64 local-use prefix 64:ff9b:1::/48
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true;
  // Discard prefix 100::/64
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  // Teredo 2001:0000::/32 (client/server IPv4 obscured in low 32 bits)
  if (h[0] === 0x2001 && h[1] === 0x0000) return true;
  // Documentation 2001:db8::/32
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
  // 6to4 2002::/16 embeds IPv4 in h[1], h[2]
  if (h[0] === 0x2002) return isPrivateIpv4(hextetsToIpv4(h[1], h[2]));
  // Unique local fc00::/7
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // Multicast ff00::/8
  if ((h[0] & 0xff00) === 0xff00) return true;
  return false;
}

export function isPrivateIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
  if (version === 4) return isPrivateIpv4(clean);
  if (version === 6) return isPrivateIpv6(clean);
  return false;
}

export async function assertSafeUrl(
  rawUrl: string,
  options: { allowPrivateNetwork?: boolean } = {}
): Promise<URL> {
  let normalized: string;
  try {
    normalized = normalizeUrl(rawUrl);
  } catch (err) {
    throw new Error(`Invalid URL "${rawUrl}": ${(err as Error).message}`, { cause: err });
  }
  const url = new URL(normalized);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Disallowed protocol "${url.protocol}" — only http: and https: are supported`);
  }
  if (url.username || url.password) {
    throw new Error('URLs with embedded credentials are not allowed');
  }

  if (options.allowPrivateNetwork) {
    return url;
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    METADATA_HOSTNAMES.has(hostname)
  ) {
    throw new Error(
      `Blocked private/metadata host "${hostname}" (set BROWSERUSABLE_ALLOW_PRIVATE_NETWORK=true to allow local targets)`
    );
  }

  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      throw new Error(
        `Blocked private IP "${hostname}" (set BROWSERUSABLE_ALLOW_PRIVATE_NETWORK=true to allow local targets)`
      );
    }
    return url;
  }

  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    for (const record of records) {
      if (isPrivateIp(record.address)) {
        throw new Error(`Blocked URL resolving to private IP ${record.address} (${hostname})`);
      }
    }
  } catch (err) {
    if ((err as Error).message.startsWith('Blocked ')) throw err;
    // Allow DNS failures to surface naturally from fetch with a clearer message
  }

  return url;
}

export function assertSafeLocalFilePath(filePath: string, allowedRoot?: string): string {
  const resolved = path.resolve(filePath);
  const base = allowedRoot ? path.resolve(allowedRoot) : process.cwd();
  const normalizedBase = base.endsWith(path.sep) ? base : base + path.sep;
  if (resolved !== base && !resolved.startsWith(normalizedBase)) {
    throw new Error(`Local file path must be inside "${base}" (set BROWSERUSABLE_FILE_ROOT to change)`);
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`File not found: ${resolved}`);
  }
  const real = fs.realpathSync(resolved);
  const realBase = fs.realpathSync(base);
  const realBaseSep = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
  if (real !== realBase && !real.startsWith(realBaseSep)) {
    throw new Error(`Symlink escapes allowed directory "${base}"`);
  }
  return real;
}

export function sanitizeUrlForPattern(urlStr: string, ignoreQueryParameters = false): string {
  const u = new URL(urlStr);
  u.hash = '';
  if (ignoreQueryParameters) {
    u.search = '';
  } else {
    // Drop common tracking parameters for cleaner dedup
    const trackingPrefixes = ['utm_', 'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'ref_src'];
    const keys = [...u.searchParams.keys()];
    for (const k of keys) {
      const lower = k.toLowerCase();
      if (trackingPrefixes.some((p) => lower === p || lower.startsWith(p))) {
        u.searchParams.delete(k);
      }
    }
    u.searchParams.sort();
  }
  // Remove default ports
  if ((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')) {
    u.port = '';
  }
  // Normalize trailing slash except root
  if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
    u.pathname = u.pathname.slice(0, -1);
  }
  return u.toString();
}

export function compilePathPattern(pattern: string): RegExp {
  const trimmed = pattern.trim();
  // Support regex literals or plain regex syntax if it starts with ^ or contains regex groups
  if (trimmed.startsWith('^') || trimmed.endsWith('$')) {
    return new RegExp(trimmed, 'i');
  }
  // Convert glob (** / * / ?) into regex while leaving simple regex characters safe
  const escaped = trimmed
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '.');
  return new RegExp(escaped.startsWith('/') ? `^${escaped}` : escaped, 'i');
}

export function matchesPathFilters(
  urlStr: string,
  includePaths?: string[],
  excludePaths?: string[]
): boolean {
  let pathname = '/';
  let pathAndQuery = '/';
  try {
    const u = new URL(urlStr);
    pathname = u.pathname;
    pathAndQuery = u.pathname + u.search;
  } catch {
    return false;
  }
  if (excludePaths && excludePaths.length > 0) {
    for (const p of excludePaths) {
      const re = compilePathPattern(p);
      if (re.test(pathname) || re.test(pathAndQuery) || re.test(urlStr)) return false;
    }
  }
  if (includePaths && includePaths.length > 0) {
    return includePaths.some((p) => {
      const re = compilePathPattern(p);
      return re.test(pathname) || re.test(pathAndQuery) || re.test(urlStr);
    });
  }
  return true;
}

export function getRootDomain(hostname: string): string {
  const clean = hostname.toLowerCase();
  const parts = clean.split('.');
  if (parts.length <= 2) return clean;
  // Handle common two-part public suffixes
  const twoPart = new Set([
    'co.uk',
    'org.uk',
    'ac.uk',
    'gov.uk',
    'com.au',
    'net.au',
    'co.jp',
    'com.br',
    'co.in',
    'co.nz',
  ]);
  const lastTwo = parts.slice(-2).join('.');
  if (twoPart.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}
