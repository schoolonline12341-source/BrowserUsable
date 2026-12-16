import { describe, expect, it } from 'vitest';
import {
  assertUrlAllowedByPolicy,
  collectSecretEntries,
  isUrlAllowedByPolicy,
  matchesDomainPattern,
  redactSecrets,
  resolveScopedSecret,
} from '../../packages/core/src/index.js';

describe('domains & secrets unit tests', () => {
  it('supports plain host, www, wildcard, host:port, and scheme/path patterns', () => {
    expect(matchesDomainPattern('https://www.example.com/docs', 'example.com')).toBe(true);
    expect(matchesDomainPattern('https://sub.example.com/docs', 'example.com', 'allow')).toBe(false);
    expect(matchesDomainPattern('https://sub.example.com/docs', 'example.com', 'prohibit')).toBe(true);
    expect(matchesDomainPattern('https://sub.example.com/docs', '*.example.com')).toBe(true);
    expect(matchesDomainPattern('http://localhost:8080/a', 'localhost:8080')).toBe(true);
    expect(matchesDomainPattern('http://localhost:9000/a', 'localhost:8080')).toBe(false);
    expect(matchesDomainPattern('https://example.com/docs/v1', 'https://example.com/docs')).toBe(true);
    expect(matchesDomainPattern('https://example.com/docs-evil', 'https://example.com/docs')).toBe(false);
    expect(matchesDomainPattern('https://example.com/blog', 'https://example.com/docs')).toBe(false);
    expect(matchesDomainPattern('ftp://example.com/file', '*.example.com')).toBe(false);
    // Trailing dots & IPv4-mapped IPv6 bypass regressions
    expect(matchesDomainPattern('https://evil.com./', 'evil.com', 'prohibit')).toBe(true);
    expect(matchesDomainPattern('https://sub.evil.com./', 'evil.com', 'prohibit')).toBe(true);
    expect(matchesDomainPattern('http://[::ffff:127.0.0.1]/', '127.0.0.1', 'prohibit')).toBe(true);
    expect(matchesDomainPattern('http://[::ffff:7f00:1]/', '127.0.0.1', 'prohibit')).toBe(true);
    expect(matchesDomainPattern('http://[::1]:8080/x', '::1', 'prohibit')).toBe(true);
    expect(matchesDomainPattern('https://docs.example.com./a', '*.example.com.')).toBe(true);
  });

  it('prohibitedDomains always overrides allowedDomains', () => {
    expect(
      isUrlAllowedByPolicy('https://ads.example.com/banner', {
        allowedDomains: ['*.example.com'],
        prohibitedDomains: ['ads.example.com'],
      })
    ).toBe(false);
    expect(
      isUrlAllowedByPolicy('https://docs.example.com/guide', {
        allowedDomains: ['*.example.com'],
        prohibitedDomains: ['ads.example.com'],
      })
    ).toBe(true);
    expect(() =>
      assertUrlAllowedByPolicy('https://ads.example.com/banner', {
        allowedDomains: ['*.example.com'],
        prohibitedDomains: ['ads.example.com'],
      })
    ).toThrow(/prohibitedDomains/);
  });

  it('throws clear errors when assertUrlAllowedByPolicy rejects a URL', () => {
    expect(isUrlAllowedByPolicy('https://docs.example.com', { allowedDomains: ['*.example.com'] })).toBe(
      true
    );
    expect(() => assertUrlAllowedByPolicy('https://evil.test', { allowedDomains: ['example.com'] })).toThrow(
      /allowedDomains/
    );
    expect(() =>
      assertUrlAllowedByPolicy('https://ads.example.com/x', { prohibitedDomains: ['ads.example.com'] })
    ).toThrow(/prohibitedDomains/);
  });

  it('scopes secrets strictly by domain and redacts longest-first', () => {
    const vault = {
      'https://*.example.com': {
        apiToken: 'tok_abcdef123456',
        shortPart: 'tok_abc',
      },
    };
    expect(resolveScopedSecret(vault, 'apiToken', 'https://app.example.com/login')).toBe('tok_abcdef123456');
    expect(resolveScopedSecret(vault, 'apiToken', 'https://attacker.org/login')).toBeNull();
    expect(collectSecretEntries(vault)[0].value).toBe('tok_abcdef123456');
    expect(redactSecrets('Header: tok_abcdef123456 and tok_abc', vault)).toBe(
      'Header: <secret:apiToken> and <secret:shortPart>'
    );
  });
});
