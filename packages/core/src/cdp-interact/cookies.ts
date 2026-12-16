import type { RawCdpClient } from '../cdp.js';
import { isUrlAllowedByPolicy, type DomainPolicy } from '../domains.js';
import type { CdpCookieParam, CdpCookieSummary } from '../types.js';

interface RawCdpCookie {
  name?: string;
  value?: string;
  domain?: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
  expires?: number;
}

async function fetchAllCookies(client: RawCdpClient, sendTarget: string | false): Promise<RawCdpCookie[]> {
  try {
    const res = await client.send('Network.getAllCookies', {}, 10_000, sendTarget);
    if (Array.isArray(res.cookies)) return res.cookies as RawCdpCookie[];
  } catch {
    // Fallback to Storage.getCookies for targets where Network.getAllCookies is unavailable
  }
  const res = await client.send('Storage.getCookies', {}, 10_000, sendTarget);
  return Array.isArray(res.cookies) ? (res.cookies as RawCdpCookie[]) : [];
}

/** Returns cookie metadata only (never values) — safe default for inspection & persistence. */
export async function getRemoteCookieSummary(
  client: RawCdpClient,
  sendTarget: string | false
): Promise<CdpCookieSummary[]> {
  const cookies = await fetchAllCookies(client, sendTarget);
  return cookies
    .filter((c) => typeof c.name === 'string' && c.name.length > 0)
    .map((c) => ({
      name: String(c.name),
      domain: String(c.domain ?? ''),
      path: String(c.path ?? '/'),
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
      ...(c.sameSite ? { sameSite: String(c.sameSite) } : {}),
      ...(typeof c.expires === 'number' && c.expires >= 0 ? { expires: c.expires } : {}),
    }));
}

/** Exports full cookie values only when explicitly opted in via BROWSERUSABLE_ALLOW_COOKIE_EXPORT=true. */
export async function exportRemoteCookies(
  client: RawCdpClient,
  sendTarget: string | false,
  allowCookieExport: boolean
): Promise<CdpCookieParam[]> {
  if (!allowCookieExport) {
    throw new Error(
      'Refusing cookie value export: disabled by default. Set BROWSERUSABLE_ALLOW_COOKIE_EXPORT=true and pass includeCookieValues: true to opt in.'
    );
  }
  const cookies = await fetchAllCookies(client, sendTarget);
  return cookies
    .filter((c) => typeof c.name === 'string' && typeof c.value === 'string')
    .map((c) => ({
      name: String(c.name),
      value: String(c.value),
      ...(c.domain ? { domain: String(c.domain) } : {}),
      path: String(c.path ?? '/'),
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
      ...(c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None'
        ? { sameSite: c.sameSite }
        : {}),
      ...(typeof c.expires === 'number' && c.expires >= 0 ? { expires: c.expires } : {}),
    }));
}

/** Imports cookies into the remote browser via Storage.setCookies, filtered against session.policy. */
export async function importRemoteCookies(
  client: RawCdpClient,
  sendTarget: string | false,
  cookies: CdpCookieParam[],
  policy: DomainPolicy
): Promise<{ imported: number; rejected: number }> {
  const allowed: CdpCookieParam[] = [];
  let rejected = 0;

  for (const cookie of cookies) {
    if (!cookie.name || typeof cookie.value !== 'string') {
      rejected += 1;
      continue;
    }
    const candidateUrl =
      cookie.url ?? (cookie.domain ? `https://${cookie.domain.replace(/^\./, '')}${cookie.path ?? '/'}` : '');
    if (!candidateUrl || !isUrlAllowedByPolicy(candidateUrl, policy)) {
      rejected += 1;
      continue;
    }
    allowed.push({
      name: cookie.name,
      value: cookie.value,
      ...(cookie.url ? { url: cookie.url } : {}),
      ...(cookie.domain ? { domain: cookie.domain } : {}),
      path: cookie.path ?? '/',
      ...(cookie.secure !== undefined ? { secure: cookie.secure } : {}),
      ...(cookie.httpOnly !== undefined ? { httpOnly: cookie.httpOnly } : {}),
      ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
      ...(typeof cookie.expires === 'number' ? { expires: cookie.expires } : {}),
    });
  }

  if (allowed.length > 0) {
    await client.send('Storage.setCookies', { cookies: allowed }, 10_000, sendTarget);
  }
  return { imported: allowed.length, rejected };
}
