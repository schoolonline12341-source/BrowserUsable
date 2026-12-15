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
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  parsed.hash = '';
  return parsed.toString();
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

export function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fe80:') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
    return true; // link-local fe80::/10
  }
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA fc00::/7
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) return isPrivateIpv4(mapped);
  }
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
    throw new Error(`Blocked private/metadata host "${hostname}" (set BROWSERUSABLE_ALLOW_PRIVATE_NETWORK=true to allow local targets)`);
  }

  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      throw new Error(`Blocked private IP "${hostname}" (set BROWSERUSABLE_ALLOW_PRIVATE_NETWORK=true to allow local targets)`);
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
  const twoPart = new Set(['co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'co.jp', 'com.br', 'co.in', 'co.nz']);
  const lastTwo = parts.slice(-2).join('.');
  if (twoPart.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}
