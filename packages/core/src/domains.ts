import { canonicalizeIpv4MappedIpv6 } from './security.js';

/**
 * BrowserUsable domain allow/prohibit policy matcher & secret redactor.
 *
 * Supported patterns:
 * - "example.com"              -> example.com and www.example.com (http/https, any port)
 * - "mail.example.com"         -> exact host mail.example.com (no www added)
 * - "*.example.com"            -> example.com and any subdomain
 * - "localhost:8080"           -> host + exact port
 * - "https://example.com"      -> scheme + host on default port
 * - "https://example.com/docs" -> scheme + host + path prefix
 * - "https://*.example.com/*"  -> full glob across scheme/host/path
 */

export interface DomainPolicy {
  allowedDomains?: string[];
  prohibitedDomains?: string[];
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

export function matchesDomainPattern(
  urlStr: string,
  rawPattern: string,
  mode: 'allow' | 'prohibit' = 'allow'
): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) return false;

  let u: URL;
  try {
    u = new URL(urlStr);
  } catch {
    return false;
  }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;

  const rawHost = u.hostname.toLowerCase().replace(/\.+$/, '');
  const mappedHost = canonicalizeIpv4MappedIpv6(rawHost);
  // Canonicalize IPv4-mapped IPv6 (e.g. [::ffff:127.0.0.1] or [::ffff:7f00:1]) to dotted IPv4
  const host = mappedHost !== rawHost.replace(/^\[|\]$/g, '') ? mappedHost : rawHost;
  const hostPort = u.port ? `${host}:${u.port}` : host;
  const rawHostPort = u.port ? `${rawHost}:${u.port}` : rawHost;
  const fullNoHash = `${u.protocol}//${hostPort}${u.pathname}${u.search}`.toLowerCase();

  // Scheme-qualified pattern (e.g. "https://example.com/docs", "https://*.example.com", or "https://*.example.com/*")
  if (pattern.includes('://')) {
    if (pattern.includes('*')) {
      const schemeIdx = pattern.indexOf('://');
      const afterScheme = pattern.slice(schemeIdx + 3);
      const hasPath = afterScheme.includes('/');
      const candidate = hasPath ? fullNoHash : `${u.protocol}//${hostPort}`;
      const candidateNoPort = hasPath
        ? `${u.protocol}//${host}${u.pathname}`.toLowerCase()
        : `${u.protocol}//${host}`;
      const re = globToRegex(pattern);
      return re.test(candidate) || re.test(candidateNoPort);
    }
    try {
      const pUrl = new URL(pattern);
      if (pUrl.protocol !== u.protocol) return false;
      const pHostRaw = pUrl.hostname.toLowerCase().replace(/\.+$/, '');
      const pHostMapped = canonicalizeIpv4MappedIpv6(pHostRaw);
      const pHost = pHostMapped !== pHostRaw.replace(/^\[|\]$/g, '') ? pHostMapped : pHostRaw;
      if (pHost !== host) return false;
      if (pUrl.port && pUrl.port !== u.port) return false;
      if (pUrl.pathname && pUrl.pathname !== '/') {
        const prefix = pUrl.pathname.replace(/\/+$/, '').toLowerCase();
        const candidatePath = u.pathname.toLowerCase();
        // Enforce segment boundary so /docs does not match /docs-evil
        return candidatePath === prefix || candidatePath.startsWith(`${prefix}/`);
      }
      return true;
    } catch {
      return false;
    }
  }

  // Wildcard host pattern (e.g. "*.example.com")
  if (pattern.startsWith('*.')) {
    const base = pattern.slice(2).split('/')[0].replace(/\.+$/, '');
    return host === base || host.endsWith(`.${base}`);
  }

  // Host with optional port (e.g. "localhost:8080") — require exactly one colon so bare IPv6 (e.g. "::1") falls through to plain host matching
  if ((pattern.match(/:/g) ?? []).length === 1 && !pattern.startsWith('[')) {
    const normalizedPattern = pattern.replace(/\.+(?=:)/, '');
    return hostPort === normalizedPattern || rawHostPort === normalizedPattern;
  }

  // Host with path (e.g. "example.com/docs/*")
  if (pattern.includes('/')) {
    const candidate = `${host}${u.pathname}`.toLowerCase();
    if (pattern.includes('*')) return globToRegex(pattern).test(candidate);
    return candidate.startsWith(pattern);
  }

  // Plain host (e.g. "example.com", "mail.example.com", "127.0.0.1", "::1", or "[::ffff:127.0.0.1]")
  const plainRaw = pattern.replace(/\.+$/, '');
  const plainMapped = canonicalizeIpv4MappedIpv6(plainRaw);
  const plain = plainMapped !== plainRaw.replace(/^\[|\]$/g, '') ? plainMapped : plainRaw;
  if (host === plain || rawHost === plainRaw || mappedHost === plainMapped) return true;
  if (mode === 'prohibit' && host.endsWith(`.${plain}`)) return true;
  const dotCount = (plain.match(/\./g) ?? []).length;
  if (dotCount === 1 && host === `www.${plain}`) return true;
  return false;
}

export function isUrlAllowedByPolicy(urlStr: string, policy?: DomainPolicy): boolean {
  if (!policy) return true;
  // Deny always wins over allow
  const prohibited = policy.prohibitedDomains?.filter((p) => p.trim().length > 0) ?? [];
  if (prohibited.length > 0 && prohibited.some((p) => matchesDomainPattern(urlStr, p, 'prohibit'))) {
    return false;
  }
  const allowed = policy.allowedDomains?.filter((p) => p.trim().length > 0) ?? [];
  if (allowed.length > 0) {
    return allowed.some((p) => matchesDomainPattern(urlStr, p, 'allow'));
  }
  return true;
}

export function assertUrlAllowedByPolicy(urlStr: string, policy?: DomainPolicy): void {
  if (!isUrlAllowedByPolicy(urlStr, policy)) {
    const prohibited = policy?.prohibitedDomains?.filter((p) => p.trim().length > 0) ?? [];
    const matchedProhibit = prohibited.some((p) => matchesDomainPattern(urlStr, p, 'prohibit'));
    const reason = matchedProhibit
      ? `matched prohibitedDomains [${prohibited.join(', ')}]`
      : `not in allowedDomains [${policy?.allowedDomains?.join(', ') ?? ''}]`;
    throw new Error(`Blocked by domain policy: "${urlStr}" is ${reason}`);
  }
}

export type SecretVault = Record<string, string | Record<string, string>>;

/**
 * Resolves a secret key for a specific URL, enforcing domain scoping when configured:
 * - Global:  { password: "secret" }
 * - Scoped:  { "https://*.example.com": { password: "secret" } }
 */
export function resolveScopedSecret(
  vault: SecretVault | undefined,
  secretKey: string,
  currentUrl: string
): string | null {
  if (!vault) return null;
  // First check domain-scoped entries (more specific wins)
  for (const [key, val] of Object.entries(vault)) {
    if (val && typeof val === 'object') {
      if (
        matchesDomainPattern(currentUrl, key, 'allow') &&
        secretKey in val &&
        typeof val[secretKey] === 'string'
      ) {
        return val[secretKey];
      }
    }
  }
  // Then check top-level unscoped key
  const direct = vault[secretKey];
  if (typeof direct === 'string') return direct;
  return null;
}

/** Collects all secret value->name pairs for redaction from output/logs/markdown. */
export function collectSecretEntries(vault: SecretVault | undefined): Array<{ name: string; value: string }> {
  if (!vault) return [];
  const entries: Array<{ name: string; value: string }> = [];
  for (const [key, val] of Object.entries(vault)) {
    if (typeof val === 'string' && val.length >= 3) {
      entries.push({ name: key, value: val });
    } else if (val && typeof val === 'object') {
      for (const [innerKey, innerVal] of Object.entries(val)) {
        if (typeof innerVal === 'string' && innerVal.length >= 3) {
          entries.push({ name: innerKey, value: innerVal });
        }
      }
    }
  }
  // Replace longest values first to prevent partial leaks
  entries.sort((a, b) => b.value.length - a.value.length);
  return entries;
}

export function redactSecrets(text: string, vault: SecretVault | undefined): string {
  const entries = collectSecretEntries(vault);
  if (!text || entries.length === 0) return text;
  let out = text;
  for (const { name, value } of entries) {
    if (out.includes(value)) {
      out = out.split(value).join(`<secret:${name}>`);
    }
  }
  return out;
}
