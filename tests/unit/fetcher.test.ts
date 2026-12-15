import http from 'node:http';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  decompressBody,
  formatCookieHeaderForUrl,
  resolveConfig,
  SmartFetcher,
} from '../../packages/core/src/index.js';

describe('SmartFetcher security unit tests', () => {
  it('enforces maxOutputLength on gzip, deflate, and brotli decompression bombs', () => {
    const big = Buffer.alloc(256 * 1024, 'A');
    const gz = zlib.gzipSync(big);
    const df = zlib.deflateSync(big);
    const br = zlib.brotliCompressSync(big);

    expect(() => decompressBody(gz, 'gzip', 4096)).toThrow(/exceeded maxBytes/);
    expect(() => decompressBody(df, 'deflate', 4096)).toThrow(/exceeded maxBytes/);
    expect(() => decompressBody(br, 'br', 4096)).toThrow(/exceeded maxBytes/);
    expect(decompressBody(gz, 'gzip', 512 * 1024).byteLength).toBe(big.byteLength);
  });

  it('attributes Set-Cookie strictly to each redirect hop origin instead of finalUrl', async () => {
    let seenCookieAtB = '';
    const srvB = http.createServer((req, res) => {
      seenCookieAtB = req.headers.cookie ?? '';
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><main>Target B</main></body></html>');
    });
    await new Promise<void>((r) => srvB.listen(0, '127.0.0.1', () => r()));
    const portB = (srvB.address() as { port: number }).port;

    const srvA = http.createServer((_req, res) => {
      res.writeHead(302, {
        'Set-Cookie': 'site_a_tok=SECRET_FROM_A; Path=/',
        Location: `http://localhost:${portB}/dest`,
      });
      res.end();
    });
    await new Promise<void>((r) => srvA.listen(0, '127.0.0.1', () => r()));
    const portA = (srvA.address() as { port: number }).port;

    try {
      const cfg = resolveConfig({ allowPrivateNetwork: true });
      const fetcher = new SmartFetcher(cfg);
      const res = await fetcher.fetch(`http://127.0.0.1:${portA}/redir`, { retries: 0 });
      expect(seenCookieAtB).toBe('');
      expect(formatCookieHeaderForUrl(res.cookies, `http://127.0.0.1:${portA}/next`)).toBe(
        'site_a_tok=SECRET_FROM_A'
      );
      expect(formatCookieHeaderForUrl(res.cookies, `http://localhost:${portB}/next`)).toBe('');
      expect(res.setCookiesByHop.length).toBe(1);
      expect(new URL(res.setCookiesByHop[0].url).hostname).toBe('127.0.0.1');
    } finally {
      srvA.close();
      srvB.close();
    }
  });
});
