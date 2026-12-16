import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertSafeLocalFilePath,
  assertSafeUrl,
  getRootDomain,
  isAllowedByRobots,
  isPrivateIpv6,
  matchesPathFilters,
  normalizeUrl,
  parseRobotsTxt,
  redactUrlSecrets,
  sanitizeUrlForPattern,
} from '../../packages/core/src/index.js';

describe('security & robots unit tests', () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-unit-sec-'));
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('normalizes URLs and strips fragments', () => {
    expect(normalizeUrl('example.com/docs#intro')).toBe('https://example.com/docs');
    expect(normalizeUrl('http://example.com/path?a=1#frag')).toBe('http://example.com/path?a=1');
  });

  it('redacts URL userinfo, sensitive query params, all ws/wss query values, and fragments', () => {
    expect(redactUrlSecrets('wss://user:supersecret@cdp.example.com/ws?apiKey=sk_live_123&sid=abc#x')).toBe(
      'wss://[redacted]@cdp.example.com/ws?apiKey=[redacted]&sid=[redacted]'
    );
    expect(redactUrlSecrets('wss://cdp.example.com/ws?token=tok_secret')).toBe(
      'wss://cdp.example.com/ws?token=[redacted]'
    );
    expect(redactUrlSecrets('https://api.example.com/cdp?token=abc&region=us')).toBe(
      'https://api.example.com/cdp?token=[redacted]&region=us'
    );
    expect(
      redactUrlSecrets('https://cdp.example.com/json/list?api-key=abc&access_token=def&custom_auth=ghi&v=1')
    ).toBe(
      'https://cdp.example.com/json/list?api-key=[redacted]&access_token=[redacted]&custom_auth=[redacted]&v=1'
    );
    expect(redactUrlSecrets('not a url?secret=xyz#frag')).toBe('not a url?[redacted]');
    expect(redactUrlSecrets('http://127.0.0.1:9222')).toBe('http://127.0.0.1:9222/');
  });

  it('sanitizes query params optionally and extracts root domains', () => {
    expect(sanitizeUrlForPattern('https://docs.example.com/a?b=1', true)).toBe('https://docs.example.com/a');
    expect(sanitizeUrlForPattern('https://docs.example.com/a?b=1', false)).toBe(
      'https://docs.example.com/a?b=1'
    );
    expect(getRootDomain('sub.docs.example.com')).toBe('example.com');
  });

  it('filters paths with include/exclude patterns', () => {
    expect(matchesPathFilters('https://example.com/docs/intro', ['/docs/*'], undefined)).toBe(true);
    expect(matchesPathFilters('https://example.com/blog/post', ['/docs/*'], undefined)).toBe(false);
    expect(matchesPathFilters('https://example.com/docs/private', undefined, ['/docs/private*'])).toBe(false);
  });

  it('blocks IPv4-mapped, hex-normalized, NAT64, 6to4, Teredo, ULA, link-local, and multicast IPv6 SSRF vectors', async () => {
    const blocked = [
      '::',
      '::1',
      '::127.0.0.1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '64:ff9b::127.0.0.1',
      '64:ff9b:1::1',
      '2002:7f00:0001::',
      '2001::1',
      '100::1',
      '2001:db8::1',
      'fe80::1',
      'fd00::1',
      'ff02::1',
    ];
    for (const addr of blocked) {
      expect(isPrivateIpv6(addr), `expected ${addr} to be blocked`).toBe(true);
    }
    expect(isPrivateIpv6('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
    await expect(assertSafeUrl('http://[::ffff:127.0.0.1]/admin')).rejects.toThrow(/Blocked/);
    await expect(assertSafeUrl('http://[::ffff:169.254.169.254]/latest/meta-data')).rejects.toThrow(
      /Blocked/
    );
    await expect(assertSafeUrl('http://[64:ff9b::127.0.0.1]/')).rejects.toThrow(/Blocked/);
  });

  it('rejects private/loopback/metadata IPs and non-HTTP protocols', async () => {
    await expect(assertSafeUrl('http://127.0.0.1/admin')).rejects.toThrow(/Blocked/);
    await expect(assertSafeUrl('http://169.254.169.254/latest/meta-data')).rejects.toThrow(/Blocked/);
    await expect(assertSafeUrl('http://192.168.1.10')).rejects.toThrow(/Blocked/);
    await expect(assertSafeUrl('file:///etc/passwd')).rejects.toThrow(/protocol/);
    await expect(assertSafeUrl('ftp://example.com/file')).rejects.toThrow(/protocol/);
    await expect(assertSafeUrl('https://alice:secret@example.com')).rejects.toThrow(/credentials/);
    expect((await assertSafeUrl('http://127.0.0.1:3002', { allowPrivateNetwork: true })).hostname).toBe(
      '127.0.0.1'
    );
  });

  it('confines local file reads to the allowed root', () => {
    const file = path.join(tmpDir, 'note.md');
    fs.writeFileSync(file, '# ok');
    expect(assertSafeLocalFilePath(file, tmpDir)).toBe(fs.realpathSync(file));
    expect(() => assertSafeLocalFilePath('/etc/passwd', tmpDir)).toThrow(/inside/);
  });

  it('evaluates robots.txt longest-match Allow override and crawl delay', () => {
    const policy = parseRobotsTxt(`
      User-agent: *
      Disallow: /api/
      Allow: /api/public
      Crawl-delay: 1.5
      Sitemap: https://example.com/sitemap.xml
    `);
    expect(isAllowedByRobots(policy, '/api/secret')).toBe(false);
    expect(isAllowedByRobots(policy, '/api/public/info')).toBe(true);
    expect(policy.crawlDelayMs).toBe(1500);
    expect(policy.sitemaps).toEqual(['https://example.com/sitemap.xml']);
  });
});
