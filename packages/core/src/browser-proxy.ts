import http from 'node:http';
import net from 'node:net';
import { matchesDomainPattern, type DomainPolicy } from './domains.js';
import { resolvePinnedAddress } from './fetcher.js';

export interface PinnedBrowserProxy {
  /** Loopback HTTP proxy URL suitable for --proxy-server / Playwright context.proxy.server */
  url: string;
  port: number;
  close(): Promise<void>;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function parseConnectAuthority(authority: string): { host: string; port: number } | null {
  let host: string;
  let portStr: string;
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx === -1 || authority[closeIdx + 1] !== ':') return null;
    host = authority.slice(1, closeIdx);
    portStr = authority.slice(closeIdx + 2);
  } else {
    const colonIdx = authority.lastIndexOf(':');
    if (colonIdx <= 0) return null;
    host = authority.slice(0, colonIdx);
    portStr = authority.slice(colonIdx + 1);
  }
  if (!host || !/^\d+$/.test(portStr)) return null;
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function isProhibited(urlStr: string, prohibited: string[]): boolean {
  return prohibited.length > 0 && prohibited.some((p) => matchesDomainPattern(urlStr, p, 'prohibit'));
}

function stripHopByHopHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  const connectionTokens = new Set(
    String(headers.connection ?? '')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lk) || connectionTokens.has(lk)) continue;
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * Starts an ephemeral loopback HTTP + HTTPS CONNECT proxy that resolves DNS once per connection,
 * checks SSRF/prohibitedDomains rules, and dials the validated IP directly.
 *
 * Pair with Chromium `--proxy-server=<url>` and `--proxy-bypass-list=<-loopback>` (or Playwright
 * `proxy: { server: url, bypass: '<-loopback>' }`) so Chromium never performs its own DNS lookups
 * for HTTP(S) traffic, closing the DNS-rebinding gap.
 */
export async function startPinnedBrowserProxy(
  options: {
    allowPrivateNetwork?: boolean;
    domainPolicy?: DomainPolicy;
    connectTimeoutMs?: number;
  } = {}
): Promise<PinnedBrowserProxy> {
  const allowPrivateNetwork = options.allowPrivateNetwork ?? false;
  const prohibited = options.domainPolicy?.prohibitedDomains?.filter((p) => p.trim().length > 0) ?? [];
  const connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
  const sockets = new Set<net.Socket>();

  const trackSocket = (sock: net.Socket) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      let targetUrl: URL;
      try {
        targetUrl = new URL(req.url ?? '');
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('Bad proxy request URL');
        return;
      }
      if (targetUrl.protocol !== 'http:') {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('Only http:// requests are supported over plain proxy forwarding');
        return;
      }
      const port = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 80;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('Invalid port');
        return;
      }
      if (isProhibited(targetUrl.href, prohibited)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Blocked by domain policy');
        return;
      }
      let pinned: { address: string; family: 4 | 6 };
      try {
        pinned = await resolvePinnedAddress(targetUrl.hostname, { allowPrivateNetwork });
      } catch (err) {
        const msg = (err as Error).message;
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(msg.startsWith('Blocked ') ? 403 : 502, { 'Content-Type': 'text/plain' });
          res.end(msg);
        }
        return;
      }
      if (res.writableEnded || res.destroyed) return;
      const pinnedHost = pinned.family === 6 ? `[${pinned.address}]` : pinned.address;
      if (isProhibited(`http://${pinnedHost}:${port}${targetUrl.pathname}${targetUrl.search}`, prohibited)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Blocked by domain policy');
        return;
      }

      const headers = stripHopByHopHeaders(req.headers);
      headers.host = targetUrl.host;
      const upstream = http.request(
        {
          host: pinned.address,
          family: pinned.family,
          port,
          method: req.method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers,
          timeout: connectTimeoutMs,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, stripHopByHopHeaders(upRes.headers));
          upRes.pipe(res);
        }
      );
      upstream.on('timeout', () => upstream.destroy(new Error('Upstream timeout')));
      upstream.on('error', (err) => {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end(err.message);
        } else {
          res.destroy();
        }
      });
      res.on('close', () => {
        if (!res.writableEnded) upstream.destroy();
      });
      req.pipe(upstream);
    })();
  });

  server.on('connection', (sock) => trackSocket(sock));

  server.on('connect', (req, clientSocket, head) => {
    const sock = clientSocket as net.Socket;
    // Attach error handler immediately before any await or sock.end() so client RSTs never crash the process
    sock.on('error', () => undefined);
    trackSocket(sock);
    const safeEnd = (response: string) => {
      if (!sock.destroyed) sock.end(response);
    };
    void (async () => {
      const target = parseConnectAuthority(req.url ?? '');
      if (!target) {
        safeEnd('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      const policyHost = target.host.includes(':') ? `[${target.host}]` : target.host;
      if (isProhibited(`https://${policyHost}:${target.port}/`, prohibited)) {
        safeEnd('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      let pinned: { address: string; family: 4 | 6 };
      try {
        pinned = await resolvePinnedAddress(target.host, { allowPrivateNetwork });
      } catch (err) {
        const blocked = (err as Error).message.startsWith('Blocked ');
        safeEnd(blocked ? 'HTTP/1.1 403 Forbidden\r\n\r\n' : 'HTTP/1.1 502 Bad Gateway\r\n\r\n');
        return;
      }
      if (sock.destroyed) return;
      const pinnedHost = pinned.family === 6 ? `[${pinned.address}]` : pinned.address;
      if (isProhibited(`https://${pinnedHost}:${target.port}/`, prohibited)) {
        safeEnd('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }

      const upstream = net.connect({ host: pinned.address, family: pinned.family, port: target.port });
      trackSocket(upstream);
      upstream.setTimeout(connectTimeoutMs);
      let established = false;

      upstream.once('connect', () => {
        established = true;
        upstream.setTimeout(0);
        if (sock.destroyed) {
          upstream.destroy();
          return;
        }
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(sock);
        sock.pipe(upstream);
      });

      const fail = (status: string) => {
        if (!established && !sock.destroyed) {
          safeEnd(`HTTP/1.1 ${status}\r\n\r\n`);
        } else {
          sock.destroy();
        }
        upstream.destroy();
      };

      upstream.on('timeout', () => fail('504 Gateway Timeout'));
      upstream.on('error', () => fail('502 Bad Gateway'));
      sock.on('close', () => upstream.destroy());
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: async () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
