import { assertSafeUrl } from './security.js';

/**
 * Delivers a JSON webhook safely:
 * - validates target URL against SSRF policy
 * - disables automatic redirects (redirect: 'manual')
 * - re-validates every redirect hop (max 3) before following
 */
export async function deliverSafeWebhook(
  webhookUrl: string,
  payload: unknown,
  options: { allowPrivateNetwork?: boolean; timeoutMs?: number; maxRedirects?: number } = {}
): Promise<boolean> {
  const maxRedirects = options.maxRedirects ?? 3;
  const timeoutMs = options.timeoutMs ?? 8000;
  let currentUrl = webhookUrl;

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      await assertSafeUrl(currentUrl, { allowPrivateNetwork: options.allowPrivateNetwork });
      const res = await fetch(currentUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const loc = res.headers.get('location');
      if (loc && res.status >= 300 && res.status < 400) {
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      return res.ok;
    }
    return false;
  } catch {
    return false;
  }
}
