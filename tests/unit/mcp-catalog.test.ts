import { describe, expect, it } from 'vitest';
import { formatScrapeText } from '../../packages/mcp/src/catalog.js';
import type { ScrapeResult } from '../../packages/core/src/index.js';

function baseResult(extra: Partial<ScrapeResult>): ScrapeResult {
  return {
    success: true,
    markdown: '# Title\nHello',
    metadata: {
      sourceURL: 'https://example.com',
      url: 'https://example.com',
      statusCode: 200,
      scrapeId: 'id-1',
      engine: 'http',
      wordCount: 2,
      readingTimeMinutes: 1,
      rawBytes: 100,
      markdownBytes: 13,
      estimatedRawTokens: 25,
      estimatedMarkdownTokens: 3,
      tokenSavingsPercent: 88,
      contentHash: 'abc',
      durationMs: 10,
    },
    ...extra,
  };
}

describe('MCP catalog formatting unit tests', () => {
  it('returns compact markdown text wrapped in an untrusted-content boundary when only markdown is present', () => {
    const out = formatScrapeText(baseResult({}));
    expect(out.content[0].text).toContain('# Title');
    expect(out.content[0].text).toContain('<untrusted-web-content source="https://example.com"');
    expect(out.content[0].text).toContain('</untrusted-web-content>');
    expect(out.content[0].text).not.toContain('"metadata"');
  });

  it('preserves ax and screenshot payloads instead of dropping them', () => {
    const withAx = formatScrapeText(baseResult({ ax: '[1] link "Docs"' }));
    expect(withAx.content[0].text).toContain('"ax"');
    expect(withAx.content[0].text).toContain('[1] link \\"Docs\\"');

    const withShot = formatScrapeText(baseResult({ screenshot: 'base64data' }));
    expect(withShot.content[0].text).toContain('"screenshot"');
    expect(withShot.content[0].text).toContain('base64data');
  });
});
