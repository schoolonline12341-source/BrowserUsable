import React, { useState, useEffect } from 'react';
import { Copy, Download, Loader2, Play, Check, Sparkles } from 'lucide-react';
import { apiFetch, copyText, downloadFile } from '../api';
import { MarkdownView } from '../components/MarkdownView';

const ALL_FORMATS = [
  'markdown',
  'ax',
  'html',
  'links',
  'images',
  'summary',
  'branding',
  'json',
  'rawHtml',
] as const;

interface ScrapePayload {
  markdown?: string;
  html?: string;
  rawHtml?: string;
  ax?: string;
  axElements?: Array<{ index: number; role: string; tag: string; text: string; selector: string }>;
  links?: string[];
  images?: string[];
  summary?: string;
  json?: unknown;
  branding?: {
    colorScheme?: string;
    logo?: string;
    favicon?: string;
    ogImage?: string;
    themeColor?: string;
    colors: string[];
    fonts: string[];
    cssVariables: Record<string, string>;
  };
  metadata: {
    title?: string;
    description?: string;
    url: string;
    statusCode: number;
    engine: string;
    cached?: boolean;
    wordCount: number;
    readingTimeMinutes: number;
    rawBytes: number;
    markdownBytes: number;
    estimatedRawTokens: number;
    estimatedMarkdownTokens: number;
    tokenSavingsPercent: number;
    durationMs: number;
    sessionId: string;
    author?: string;
    publishedTime?: string;
    warnings?: string[];
  };
  warning?: string;
}

export function ScrapeView({ initialUrl }: { initialUrl?: string }) {
  const [url, setUrl] = useState(initialUrl || 'https://example.com');
  const [formats, setFormats] = useState<string[]>(['markdown', 'links', 'summary', 'branding']);
  const [onlyMainContent, setOnlyMainContent] = useState(true);
  const [frontmatter, setFrontmatter] = useState(false);
  const [bypassCache, setBypassCache] = useState(false);
  const [allowedDomains, setAllowedDomains] = useState('');
  const [prohibitedDomains, setProhibitedDomains] = useState('');
  const [schemaText, setSchemaText] = useState('');
  const [showSchema, setShowSchema] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<ScrapePayload | null>(null);
  const [activeTab, setActiveTab] = useState<string>('rendered');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (initialUrl) setUrl(initialUrl);
  }, [initialUrl]);

  const toggleFormat = (fmt: string) => {
    setFormats((prev) => (prev.includes(fmt) ? prev.filter((f) => f !== fmt) : [...prev, fmt]));
  };

  const runScrape = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!url.trim()) return;
    setLoading(true);
    setError('');
    try {
      let schema: Record<string, unknown> | undefined;
      if (schemaText.trim()) {
        schema = JSON.parse(schemaText);
      }
      const chosen = formats.length > 0 ? formats : ['markdown'];
      if (schema && !chosen.includes('json')) chosen.push('json');

      const res = await apiFetch<{ success: boolean; data: ScrapePayload; error?: string }>(
        '/api/v1/scrape',
        {
          method: 'POST',
          body: JSON.stringify({
            url: url.trim(),
            formats: chosen,
            onlyMainContent,
            includeFrontmatter: frontmatter,
            maxAge: bypassCache ? 0 : undefined,
            schema,
            allowedDomains: allowedDomains.trim()
              ? allowedDomains
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean)
              : undefined,
            prohibitedDomains: prohibitedDomains.trim()
              ? prohibitedDomains
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean)
              : undefined,
          }),
        }
      );
      if (!res.success && !res.data) throw new Error(res.error || 'Scrape failed');
      setResult(res.data);
      setActiveTab(res.data.markdown !== undefined ? 'rendered' : chosen[0]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const handleCopy = async () => {
    if (!result) return;
    const text =
      activeTab === 'rendered' || activeTab === 'markdown'
        ? (result.markdown ?? '')
        : activeTab === 'html'
          ? (result.html ?? '')
          : activeTab === 'rawHtml'
            ? (result.rawHtml ?? '')
            : activeTab === 'ax'
              ? (result.ax ?? '')
              : JSON.stringify(
                  activeTab === 'links'
                    ? result.links
                    : activeTab === 'images'
                      ? result.images
                      : activeTab === 'branding'
                        ? result.branding
                        : activeTab === 'json'
                          ? result.json
                          : result.metadata,
                  null,
                  2
                );
    await copyText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div>
      <form className="card" onSubmit={runScrape}>
        <div className="card-header">
          <div>
            <h2 className="card-title">Single-Page Scrape Playground</h2>
            <p className="card-desc">
              Convert any URL into clean, LLM-ready Markdown, HTML, links, branding, summary, or structured
              JSON.
            </p>
          </div>
          <div className="row">
            <button type="button" className="btn btn-sm" onClick={() => setUrl('https://example.com')}>
              Sample: example.com
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setUrl('https://github.com/schoolonline12341-source/BrowserUsable')}
            >
              Sample: BrowserUsable
            </button>
          </div>
        </div>

        <div className="row" style={{ marginBottom: 12 }}>
          <input
            className="input flex-1 mono"
            type="text"
            placeholder="https://example.com/article"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          <button className="btn btn-primary" type="submit" disabled={loading}>
            {loading ? <Loader2 size={15} className="spin" /> : <Play size={15} />}
            {loading ? 'Scraping...' : 'Scrape URL'}
          </button>
        </div>

        <div className="row" style={{ marginBottom: 10 }}>
          <span style={{ fontSize: 12, color: 'var(--text-muted)', marginRight: 4 }}>Formats:</span>
          {ALL_FORMATS.map((fmt) => (
            <button
              key={fmt}
              type="button"
              className={`pill ${formats.includes(fmt) ? 'selected' : ''}`}
              onClick={() => toggleFormat(fmt)}
            >
              {fmt}
            </button>
          ))}
        </div>

        <div className="row" style={{ fontSize: 12.5, color: 'var(--text-secondary)', gap: 16 }}>
          <label className="row" style={{ gap: 6, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={onlyMainContent}
              onChange={(e) => setOnlyMainContent(e.target.checked)}
            />
            Main content only
          </label>
          <label className="row" style={{ gap: 6, cursor: 'pointer' }}>
            <input type="checkbox" checked={frontmatter} onChange={(e) => setFrontmatter(e.target.checked)} />
            YAML frontmatter
          </label>
          <label className="row" style={{ gap: 6, cursor: 'pointer' }}>
            <input type="checkbox" checked={bypassCache} onChange={(e) => setBypassCache(e.target.checked)} />
            Bypass cache
          </label>
          <button type="button" className="btn btn-sm" onClick={() => setShowSchema((s) => !s)}>
            <Sparkles size={13} />
            {showSchema ? 'Hide Options' : 'Schema & Domains'}
          </button>
        </div>

        {showSchema && (
          <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="grid-2">
              <label style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Allowed Domains (comma-sep, e.g. github.com, *.docs.rs)
                <input
                  className="input mono"
                  style={{ width: '100%', marginTop: 4 }}
                  value={allowedDomains}
                  onChange={(e) => setAllowedDomains(e.target.value)}
                  placeholder="Optional allowlist..."
                />
              </label>
              <label style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Prohibited Domains (comma-sep)
                <input
                  className="input mono"
                  style={{ width: '100%', marginTop: 4 }}
                  value={prohibitedDomains}
                  onChange={(e) => setProhibitedDomains(e.target.value)}
                  placeholder="Optional blocklist..."
                />
              </label>
            </div>
            <textarea
              className="textarea"
              placeholder={
                '{\n  "type": "object",\n  "properties": {\n    "title": { "type": "string" },\n    "description": { "type": "string" },\n    "headings": { "type": "array" }\n  }\n}'
              }
              value={schemaText}
              onChange={(e) => setSchemaText(e.target.value)}
            />
          </div>
        )}

        {error && <div className="error-box">{error}</div>}
      </form>

      {result && (
        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">{result.metadata.title || result.metadata.url}</h3>
              <div className="row" style={{ marginTop: 6, gap: 6 }}>
                <span className="badge badge-green">HTTP {result.metadata.statusCode}</span>
                <span className="badge badge-blue">{result.metadata.engine}</span>
                {result.metadata.cached && <span className="badge badge-amber">cache hit</span>}
                <span className="badge badge-muted tabular">{result.metadata.durationMs} ms</span>
                <span className="badge badge-muted tabular">{result.metadata.wordCount} words</span>
              </div>
            </div>
            <div className="row">
              <button className="btn btn-sm" onClick={handleCopy}>
                {copied ? <Check size={14} /> : <Copy size={14} />}
                {copied ? 'Copied' : 'Copy'}
              </button>
              <button
                className="btn btn-sm"
                onClick={() =>
                  downloadFile(
                    'scraped.md',
                    result.markdown ?? JSON.stringify(result, null, 2),
                    'text/markdown'
                  )
                }
              >
                <Download size={14} />
                Export .md
              </button>
            </div>
          </div>

          <div className="savings-bar tabular">
            <span style={{ fontWeight: 600, color: 'var(--green)' }}>
              {result.metadata.tokenSavingsPercent}% fewer tokens
            </span>
            <div className="progress-track">
              <div
                className="progress-fill"
                style={{ width: `${Math.min(100, result.metadata.tokenSavingsPercent)}%` }}
              />
            </div>
            <span style={{ color: 'var(--text-secondary)' }}>
              {result.metadata.estimatedRawTokens.toLocaleString()} HTML →{' '}
              {result.metadata.estimatedMarkdownTokens.toLocaleString()} MD est. tokens
            </span>
          </div>

          {result.summary && (
            <div
              style={{
                padding: '10px 14px',
                borderRadius: 6,
                background: 'var(--accent-soft)',
                border: '1px solid rgba(249,115,22,0.2)',
                marginBottom: 14,
                fontSize: 13,
              }}
            >
              <strong style={{ color: 'var(--accent)' }}>Extractive Summary: </strong>
              {result.summary}
            </div>
          )}

          {result.warning && (
            <div
              style={{
                padding: '8px 12px',
                borderRadius: 6,
                background: 'var(--amber-soft)',
                color: 'var(--amber)',
                fontSize: 12.5,
                marginBottom: 12,
              }}
            >
              {result.warning}
            </div>
          )}

          <div className="tabs">
            {result.markdown !== undefined && (
              <>
                <button
                  className={`tab ${activeTab === 'rendered' ? 'active' : ''}`}
                  onClick={() => setActiveTab('rendered')}
                >
                  Rendered
                </button>
                <button
                  className={`tab ${activeTab === 'markdown' ? 'active' : ''}`}
                  onClick={() => setActiveTab('markdown')}
                >
                  Markdown
                </button>
              </>
            )}
            {result.ax !== undefined && (
              <button
                className={`tab ${activeTab === 'ax' ? 'active' : ''}`}
                onClick={() => setActiveTab('ax')}
              >
                AX Tree ({result.axElements?.length ?? 0})
              </button>
            )}
            {result.html !== undefined && (
              <button
                className={`tab ${activeTab === 'html' ? 'active' : ''}`}
                onClick={() => setActiveTab('html')}
              >
                HTML
              </button>
            )}
            {result.links !== undefined && (
              <button
                className={`tab ${activeTab === 'links' ? 'active' : ''}`}
                onClick={() => setActiveTab('links')}
              >
                Links ({result.links.length})
              </button>
            )}
            {result.images !== undefined && (
              <button
                className={`tab ${activeTab === 'images' ? 'active' : ''}`}
                onClick={() => setActiveTab('images')}
              >
                Images ({result.images.length})
              </button>
            )}
            {result.branding !== undefined && (
              <button
                className={`tab ${activeTab === 'branding' ? 'active' : ''}`}
                onClick={() => setActiveTab('branding')}
              >
                Branding
              </button>
            )}
            {result.json !== undefined && (
              <button
                className={`tab ${activeTab === 'json' ? 'active' : ''}`}
                onClick={() => setActiveTab('json')}
              >
                JSON
              </button>
            )}
            {result.rawHtml !== undefined && (
              <button
                className={`tab ${activeTab === 'rawHtml' ? 'active' : ''}`}
                onClick={() => setActiveTab('rawHtml')}
              >
                Raw HTML
              </button>
            )}
            <button
              className={`tab ${activeTab === 'metadata' ? 'active' : ''}`}
              onClick={() => setActiveTab('metadata')}
            >
              Metadata
            </button>
          </div>

          {activeTab === 'rendered' && <MarkdownView markdown={result.markdown ?? ''} />}
          {activeTab === 'markdown' && <pre className="code-block">{result.markdown}</pre>}
          {activeTab === 'ax' && <pre className="code-block">{result.ax}</pre>}
          {activeTab === 'html' && <pre className="code-block">{result.html}</pre>}
          {activeTab === 'rawHtml' && <pre className="code-block">{result.rawHtml?.slice(0, 50_000)}</pre>}
          {activeTab === 'json' && <pre className="code-block">{JSON.stringify(result.json, null, 2)}</pre>}
          {activeTab === 'metadata' && (
            <pre className="code-block">{JSON.stringify(result.metadata, null, 2)}</pre>
          )}
          {activeTab === 'links' && (
            <div style={{ maxHeight: 420, overflowY: 'auto' }}>
              {(result.links ?? []).map((link, idx) => (
                <div
                  key={idx}
                  className="result-item row"
                  style={{ justifyContent: 'space-between', padding: '8px 12px' }}
                >
                  <a
                    href={link}
                    target="_blank"
                    rel="noreferrer"
                    className="mono"
                    style={{ fontSize: 12, wordBreak: 'break-all' }}
                  >
                    {link}
                  </a>
                </div>
              ))}
            </div>
          )}
          {activeTab === 'images' && (
            <div style={{ maxHeight: 420, overflowY: 'auto' }}>
              {(result.images ?? []).map((img, idx) => (
                <div
                  key={idx}
                  className="result-item row"
                  style={{ justifyContent: 'space-between', padding: '8px 12px' }}
                >
                  <a
                    href={img}
                    target="_blank"
                    rel="noreferrer"
                    className="mono"
                    style={{ fontSize: 12, wordBreak: 'break-all' }}
                  >
                    {img}
                  </a>
                </div>
              ))}
            </div>
          )}
          {activeTab === 'branding' && result.branding && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div>
                <div className="stat-label" style={{ marginBottom: 8 }}>
                  Detected Palette
                </div>
                <div className="swatch-grid">
                  {result.branding.colors.length > 0 ? (
                    result.branding.colors.map((c) => (
                      <div key={c} className="swatch">
                        <span className="swatch-dot" style={{ background: c }} />
                        {c}
                      </div>
                    ))
                  ) : (
                    <span style={{ color: 'var(--text-muted)' }}>No inline/style colors detected</span>
                  )}
                </div>
              </div>
              <div className="grid-2">
                <div>
                  <div className="stat-label" style={{ marginBottom: 6 }}>
                    Fonts
                  </div>
                  <div className="row">
                    {result.branding.fonts.length > 0 ? (
                      result.branding.fonts.map((f) => (
                        <span key={f} className="badge badge-muted">
                          {f}
                        </span>
                      ))
                    ) : (
                      <span style={{ color: 'var(--text-muted)' }}>None declared</span>
                    )}
                  </div>
                </div>
                <div>
                  <div className="stat-label" style={{ marginBottom: 6 }}>
                    Assets
                  </div>
                  <div className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {result.branding.themeColor && <div>Theme Color: {result.branding.themeColor}</div>}
                    {result.branding.favicon && (
                      <div>
                        Favicon:{' '}
                        <a href={result.branding.favicon} target="_blank" rel="noreferrer">
                          {result.branding.favicon}
                        </a>
                      </div>
                    )}
                    {result.branding.logo && (
                      <div>
                        Logo:{' '}
                        <a href={result.branding.logo} target="_blank" rel="noreferrer">
                          {result.branding.logo}
                        </a>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
