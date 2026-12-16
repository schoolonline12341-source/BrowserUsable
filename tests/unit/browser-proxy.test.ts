import http from 'node:http';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPinnedBrowserProxy } from '../../packages/core/src/browser-proxy.js';

describe('startPinnedBrowserProxy', () => {
  let targetHttp: http.Server;
  let targetHttpPort = 0;
  let echoTcp: net.Server;
  let echoTcpPort = 0;

  beforeAll(async () => {
    targetHttp = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`ok:${req.url}:${req.headers.host}`);
    });
    await new Promise<void>((resolve) => targetHttp.listen(0, '127.0.0.1', resolve));
    targetHttpPort = (targetHttp.address() as net.AddressInfo).port;

    echoTcp = net.createServer((sock) => sock.pipe(sock));
    await new Promise<void>((resolve) => echoTcp.listen(0, '127.0.0.1', resolve));
    echoTcpPort = (echoTcp.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((resolve) => targetHttp.close(() => resolve())),
      new Promise<void>((resolve) => echoTcp.close(() => resolve())),
    ]);
  });

  function sendRawProxyRequest(
    proxyPort: number,
    rawRequest: string,
    extraAfterEstablished?: string
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const sock = net.connect(proxyPort, '127.0.0.1');
      let buf = '';
      let sentExtra = false;
      sock.setTimeout(3000);
      sock.on('connect', () => sock.write(rawRequest));
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (extraAfterEstablished && !sentExtra && buf.includes('\r\n\r\n')) {
          sentExtra = true;
          sock.write(extraAfterEstablished);
        }
        if (extraAfterEstablished && sentExtra && buf.includes(extraAfterEstablished)) {
          sock.end();
        }
      });
      sock.on('end', () => resolve(buf));
      sock.on('timeout', () => {
        sock.destroy();
        reject(new Error(`proxy test timed out; received=${JSON.stringify(buf)}`));
      });
      sock.on('error', reject);
    });
  }

  it('blocks private IPv4 HTTP and CONNECT requests when allowPrivateNetwork is false', async () => {
    const proxy = await startPinnedBrowserProxy({ allowPrivateNetwork: false });
    try {
      const httpResp = await sendRawProxyRequest(
        proxy.port,
        `GET http://127.0.0.1:${targetHttpPort}/secret HTTP/1.1\r\nHost: 127.0.0.1:${targetHttpPort}\r\nConnection: close\r\n\r\n`
      );
      expect(httpResp).toMatch(/^HTTP\/1\.1 403 /);

      const connectResp = await sendRawProxyRequest(
        proxy.port,
        `CONNECT 127.0.0.1:${echoTcpPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoTcpPort}\r\n\r\n`
      );
      expect(connectResp).toMatch(/^HTTP\/1\.1 403 /);
    } finally {
      await proxy.close();
    }
  });

  it('blocks prohibitedDomains on HTTP and CONNECT even when allowPrivateNetwork is true', async () => {
    const proxy = await startPinnedBrowserProxy({
      allowPrivateNetwork: true,
      domainPolicy: { prohibitedDomains: ['127.0.0.1'] },
    });
    try {
      const httpResp = await sendRawProxyRequest(
        proxy.port,
        `GET http://127.0.0.1:${targetHttpPort}/blocked HTTP/1.1\r\nHost: 127.0.0.1:${targetHttpPort}\r\nConnection: close\r\n\r\n`
      );
      expect(httpResp).toMatch(/^HTTP\/1\.1 403 /);

      const connectResp = await sendRawProxyRequest(
        proxy.port,
        `CONNECT 127.0.0.1:${echoTcpPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoTcpPort}\r\n\r\n`
      );
      expect(connectResp).toMatch(/^HTTP\/1\.1 403 /);
    } finally {
      await proxy.close();
    }
  });

  it('forwards HTTP and tunnels CONNECT traffic when allowed, and rejects invalid CONNECT ports', async () => {
    const proxy = await startPinnedBrowserProxy({ allowPrivateNetwork: true });
    try {
      const httpResp = await sendRawProxyRequest(
        proxy.port,
        `GET http://127.0.0.1:${targetHttpPort}/hello HTTP/1.1\r\nHost: 127.0.0.1:${targetHttpPort}\r\nConnection: close\r\n\r\n`
      );
      expect(httpResp).toMatch(/^HTTP\/1\.1 200 /);
      expect(httpResp).toContain(`ok:/hello:127.0.0.1:${targetHttpPort}`);

      const tunnelResp = await sendRawProxyRequest(
        proxy.port,
        `CONNECT 127.0.0.1:${echoTcpPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoTcpPort}\r\n\r\n`,
        'PING-PINNED-PROXY'
      );
      expect(tunnelResp).toContain('HTTP/1.1 200 Connection Established');
      expect(tunnelResp).toContain('PING-PINNED-PROXY');

      const badPort = await sendRawProxyRequest(
        proxy.port,
        `CONNECT example.com:99999 HTTP/1.1\r\nHost: example.com:99999\r\n\r\n`
      );
      expect(badPort).toMatch(/^HTTP\/1\.1 400 /);
    } finally {
      await proxy.close();
    }
  });

  it('does not crash or emit uncaughtException on CONNECT followed by immediate TCP RST', async () => {
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    const proxy = await startPinnedBrowserProxy({ allowPrivateNetwork: false });
    try {
      for (let i = 0; i < 3; i++) {
        await new Promise<void>((resolve) => {
          const sock = net.connect(proxy.port, '127.0.0.1');
          sock.on('error', () => undefined);
          sock.once('connect', () => {
            sock.write(`CONNECT 127.0.0.1:${echoTcpPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoTcpPort}\r\n\r\n`);
            sock.resetAndDestroy();
            setTimeout(resolve, 40);
          });
        });
      }
      await new Promise((r) => setTimeout(r, 80));
      expect(uncaught).toHaveLength(0);
    } finally {
      process.off('uncaughtException', onUncaught);
      await proxy.close();
    }
  });

  it('blocks IPv4-mapped IPv6 and resolved pinned IPs matching prohibitedDomains when allowPrivateNetwork is true', async () => {
    const proxy = await startPinnedBrowserProxy({
      allowPrivateNetwork: true,
      domainPolicy: { prohibitedDomains: ['127.0.0.1', '::1'] },
    });
    try {
      const mappedResp = await sendRawProxyRequest(
        proxy.port,
        `GET http://[::ffff:127.0.0.1]:${targetHttpPort}/p HTTP/1.1\r\nHost: [::ffff:127.0.0.1]:${targetHttpPort}\r\nConnection: close\r\n\r\n`
      );
      expect(mappedResp).toMatch(/^HTTP\/1\.1 403 /);

      const localhostResp = await sendRawProxyRequest(
        proxy.port,
        `GET http://localhost:${targetHttpPort}/p HTTP/1.1\r\nHost: localhost:${targetHttpPort}\r\nConnection: close\r\n\r\n`
      );
      expect(localhostResp).toMatch(/^HTTP\/1\.1 403 /);
    } finally {
      await proxy.close();
    }
  });

  it('closes slow HTTP upstream connections promptly when the client aborts mid-stream', async () => {
    let upstreamClosed = false;
    let upstreamStarted!: () => void;
    const started = new Promise<void>((r) => {
      upstreamStarted = r;
    });
    const slowUpstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('partial');
      res.on('close', () => {
        upstreamClosed = true;
      });
      upstreamStarted();
      const t = setInterval(() => {
        if (res.writableEnded || res.destroyed) clearInterval(t);
      }, 50);
    });
    await new Promise<void>((r) => slowUpstream.listen(0, '127.0.0.1', r));
    const slowPort = (slowUpstream.address() as net.AddressInfo).port;
    const proxy = await startPinnedBrowserProxy({ allowPrivateNetwork: true });
    try {
      const sock = net.connect(proxy.port, '127.0.0.1');
      sock.on('error', () => undefined);
      await new Promise<void>((r) => sock.once('connect', r));
      sock.write(`GET http://127.0.0.1:${slowPort}/slow HTTP/1.1\r\nHost: 127.0.0.1:${slowPort}\r\n\r\n`);
      await started;
      await new Promise((r) => setTimeout(r, 50));
      sock.destroy();
      const deadline = Date.now() + 500;
      while (!upstreamClosed && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(upstreamClosed).toBe(true);
    } finally {
      await proxy.close();
      await new Promise<void>((r) => slowUpstream.close(() => r()));
    }
  });
});
