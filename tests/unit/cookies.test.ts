import { describe, expect, it } from 'vitest';
import {
  formatCookieHeaderForUrl,
  mergeSetCookies,
  normalizeCookieJar,
  summarizeCookieJar,
} from '../../packages/core/src/index.js';

describe('scoped cookie jar unit tests', () => {
  it('prevents cross-domain cookie leakage between 127.0.0.1, localhost, and other hosts', () => {
    const jar = mergeSetCookies([], ['session=secret123; Path=/; HttpOnly'], 'http://127.0.0.1:3000/login');
    expect(formatCookieHeaderForUrl(jar, 'http://127.0.0.1:3000/dashboard')).toBe('session=secret123');
    expect(formatCookieHeaderForUrl(jar, 'http://localhost:3000/dashboard')).toBe('');
    expect(formatCookieHeaderForUrl(jar, 'https://evil.example.com/')).toBe('');
  });

  it('enforces Domain ownership (rejects cookie tossing), Path boundaries, Secure, and Max-Age=0 deletion', () => {
    const jar1 = mergeSetCookies(
      [],
      [
        'tossed=bad; Domain=other.com',
        'tld_com=bad; Domain=com',
        'tld_couk=bad; Domain=co.uk',
        'psl_priv=bad; Domain=github.io',
        'sub=ok; Domain=.example.com; Path=/docs; Secure',
        'temp=1; Path=/',
      ],
      'https://app.example.com/docs/intro'
    );
    expect(jar1.some((c) => c.name === 'tossed')).toBe(false);
    expect(jar1.some((c) => c.name === 'tld_com')).toBe(false);
    expect(jar1.some((c) => c.name === 'tld_couk')).toBe(false);
    expect(jar1.some((c) => c.name === 'psl_priv')).toBe(false);
    expect(formatCookieHeaderForUrl(jar1, 'https://docs.example.com/docs/v2')).toContain('sub=ok');
    expect(formatCookieHeaderForUrl(jar1, 'https://docs.example.com/docs-evil')).not.toContain('sub=ok');
    expect(formatCookieHeaderForUrl(jar1, 'http://docs.example.com/docs/v2')).not.toContain('sub=ok');

    const jar2 = mergeSetCookies(jar1, ['temp=deleted; Path=/; Max-Age=0'], 'https://app.example.com/');
    expect(jar2.some((c) => c.name === 'temp')).toBe(false);
  });

  it('migrates legacy flat Record<string,string> strictly scoped as hostOnly to fallbackUrl', () => {
    const migrated = normalizeCookieJar({ tok: 'abc' }, 'https://portal.example.org/app');
    expect(formatCookieHeaderForUrl(migrated, 'https://portal.example.org/next')).toBe('tok=abc');
    expect(formatCookieHeaderForUrl(migrated, 'https://sub.portal.example.org/next')).toBe('');
    expect(summarizeCookieJar(migrated)).toEqual({
      cookieCount: 1,
      cookieNames: ['tok'],
      cookieDomains: ['portal.example.org'],
    });
  });

  it('rejects public-suffix Domain attributes even when host matches suffix', () => {
    const j1 = mergeSetCookies([], ['bad=1; Domain=com'], 'https://foo.com/');
    const j2 = mergeSetCookies([], ['bad=2; Domain=co.uk'], 'https://example.co.uk/');
    expect(j1).toEqual([]);
    expect(j2).toEqual([]);
  });
});
