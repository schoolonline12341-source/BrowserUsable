import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertSafeLocalFilePath,
  assertSafeUrl,
  getRootDomain,
  isAllowedByRobots,
  matchesPathFilters,
  normalizeUrl,
  parseRobotsTxt,
  sanitizeUrlForPattern,
} from '../../packages/core/dist/index.js';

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

  it('sanitizes query params optionally and extracts root domains', () => {
    expect(sanitizeUrlForPattern('https://docs.example.com/a?b=1', true)).toBe(
      'https://docs.example.com/a'
    );
    expect(sanitizeUrlForPattern('https://docs.example.com/a?b=1', false)).toBe(
      'https://docs.example.com/a?b=1'
    );
    expect(getRootDomain('sub.docs.example.com')).toBe('example.com');
  });

  it('filters paths with include/exclude patterns', () => {
    expect(matchesPathFilters('https://example.com/docs/intro', ['/docs/*'], undefined)).toBe(true);
    expect(matchesPathFilters('https://example.com/blog/post', ['/docs/*'], undefined)).toBe(false);
    expect(matchesPathFilters('https://example.com/docs/private', undefined, ['/docs/private*'])).toBe(
      false
    );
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
