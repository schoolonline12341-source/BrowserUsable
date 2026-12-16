import { pinnedNodeFetch } from './fetcher.js';
import { assertSafeUrl } from './security.js';

/**
 * Delivers a JSON webhook safely:
 * - validates every target URL hop against SSRF policy
 * - pins DNS resolution via `pinnedNodeFetch` (prevents DNS rebinding TOCTOU)
 * - disables automatic redirects and re-validates every redirect hop (max 3)
 * - strips caller-supplied custom headers on cross-origin redirects so credentials cannot leak
 */
export async function deliverSafeWebhook(
  webhookUrl: string,
  payload: unknown,
  options: {
    allowPrivateNetwork?: boolean;
    timeoutMs?: number;
    maxRedirects?: number;
    headers?: Record<string, string>;
  } = {}
): Promise<boolean> {
  const maxRedirects = options.maxRedirects ?? 3;
  const timeoutMs = options.timeoutMs ?? 8000;
  let currentUrl = webhookUrl;

  try {
    const initialOrigin = new URL(webhookUrl).origin;
    const body = JSON.stringify(payload);
    for (let hop = 0; hop <= maxRedirects; hop++) {
      await assertSafeUrl(currentUrl, { allowPrivateNetwork: options.allowPrivateNetwork });
      const sameOrigin = new URL(currentUrl).origin === initialOrigin;
      const reqHeaders: Record<string, string> = sameOrigin
        ? { ...(options.headers ?? {}), 'Content-Type': 'application/json' }
        : { 'Content-Type': 'application/json' };
      const res = await pinnedNodeFetch(currentUrl, {
        method: 'POST',
        headers: reqHeaders,
        body,
        timeoutMs,
        maxBytes: 64 * 1024,
        allowPrivateNetwork: options.allowPrivateNetwork,
      });
      const loc = res.headers['location'];
      if (loc && res.status >= 300 && res.status < 400) {
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      return res.status >= 200 && res.status < 300;
    }
    return false;
  } catch {
    return false;
  }
}
