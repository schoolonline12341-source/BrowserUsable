import { describe, expect, it } from 'vitest';
import {
  convertHtmlToDocument,
  extractStructuredData,
  hammingDistanceHex64,
  resolveConfig,
  simHash64,
} from '../../packages/core/src/index.js';

describe('markdown & heuristic extraction unit tests', () => {
  it('preserves h1 headings, code language fences, tables, and strips cookie/nav clutter', () => {
    const html = `<!doctype html>
      <html><head><title>Docs</title></head>
      <body>
        <nav><a href="/home">Nav noise</a></nav>
        <div class="cookie-banner">Accept cookies</div>
        <main>
          <article>
            <h1>Quick_Start Guide</h1>
            <p>BrowserUsable turns messy pages into compact markdown without losing code formatting or structured tables.</p>
            <pre><code class="language-python">print("hello world")</code></pre>
            <table><thead><tr><th>Key</th><th>Val</th></tr></thead><tbody><tr><td>Cost</td><td>$0</td></tr></tbody></table>
          </article>
        </main>
      </body></html>`;
    const doc = convertHtmlToDocument(html, 'https://example.com/docs', { onlyMainContent: true });
    expect(doc.markdown).toContain('# Quick_Start Guide');
    expect(doc.markdown).toContain('```python');
    expect(doc.markdown).toContain('| Cost | $0 |');
    expect(doc.markdown).not.toContain('Accept cookies');
    expect(doc.wordCount).toBeGreaterThan(10);
  });

  it('produces matching SimHash fingerprints for identical text', () => {
    const text = 'one two three four five six seven eight nine ten eleven twelve';
    expect(hammingDistanceHex64(simHash64(text), simHash64(text))).toBe(0);
  });

  it('extracts JSON-LD, price, email, and headings using free local heuristics', async () => {
    const config = resolveConfig({ dataDir: '/tmp/bu-unit-none' });
    const html = `<html><head><script type="application/ld+json">{"@type":"Product","name":"Widget","offers":{"price":"19.99"},"author":{"name":"Grace"}}</script></head><body><h1>Widget</h1><p>Email team@example.com for details.</p></body></html>`;
    const out = await extractStructuredData({
      config,
      html,
      markdown: '# Widget\nEmail team@example.com for details.',
      meta: {
        title: 'Widget',
        url: 'https://example.com/widget',
        jsonLd: [
          { '@type': 'Product', name: 'Widget', offers: { price: '19.99' }, author: { name: 'Grace' } },
        ],
      },
      schema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          author: { type: 'string' },
          price: { type: 'number' },
          email: { type: 'string' },
        },
      },
    });
    expect(out.mode).toBe('heuristic');
    const data = out.data as Record<string, unknown>;
    expect(data.title).toBe('Widget');
    expect(data.author).toBe('Grace');
    expect(data.price).toBe(19.99);
    expect(data.email).toBe('team@example.com');
  });
});
