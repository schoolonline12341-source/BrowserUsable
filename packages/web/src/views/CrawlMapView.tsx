import React, { useState, useRef } from 'react';
import { GitBranch, Loader2, Map as MapIcon, StopCircle, ArrowRight, Download } from 'lucide-react';
import { apiFetch, downloadFile } from '../api';

interface MapLink {
  url: string;
  title?: string;
  source: string;
  score?: number;
}

interface CrawlPage {
  markdown?: string;
  metadata: {
    url: string;
    title?: string;
    wordCount: number;
    tokenSavingsPercent: number;
    statusCode: number;
  };
}

export function CrawlMapView({ onSendToScrape }: { onSendToScrape: (url: string) => void }) {
  const [mode, setMode] = useState<'map' | 'crawl'>('map');
  const [url, setUrl] = useState('https://github.com/schoolonline12341-source/BrowserUsable');
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(15);
  const [maxDepth, setMaxDepth] = useState(2);
  const [includePaths, setIncludePaths] = useState('');
  const [excludePaths, setExcludePaths] = useState('');
  const [entireDomain, setEntireDomain] = useState(false);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [mapResult, setMapResult] = useState<{
    links: MapLink[];
    total: number;
    sources: Record<string, number>;
    llmsTxtUrl?: string;
    durationMs: number;
  } | null>(null);

  const [crawlId, setCrawlId] = useState<string | null>(null);
  const [crawlStatus, setCrawlStatus] = useState<string>('');
  const [crawlStats, setCrawlStats] = useState({ completed: 0, total: 0, skipped: 0 });
  const [crawlPages, setCrawlPages] = useState<CrawlPage[]>([]);
  const [selectedPage, setSelectedPage] = useState<CrawlPage | null>(null);
  const esRef = useRef<EventSource | null>(null);

  const runMap = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const res = await apiFetch<{
        success: boolean;
        links: MapLink[];
        total: number;
        sources: Record<string, number>;
        llmsTxtUrl?: string;
        durationMs: number;
      }>('/api/v1/map', {
        method: 'POST',
        body: JSON.stringify({
          url: url.trim(),
          search: search.trim() || undefined,
          limit,
          maxDepth,
          includePaths: includePaths.trim() ? includePaths.split(',').map((s) => s.trim()) : undefined,
          excludePaths: excludePaths.trim() ? excludePaths.split(',').map((s) => s.trim()) : undefined,
        }),
      });
      setMapResult(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const runCrawl = async (e: React.FormEvent) => {
    e.preventDefault();
    esRef.current?.close();
    setLoading(true);
    setError('');
    setCrawlPages([]);
    setSelectedPage(null);
    setCrawlStats({ completed: 0, total: limit, skipped: 0 });
    try {
      const started = await apiFetch<{ success: boolean; id: string }>('/api/v1/crawl', {
        method: 'POST',
        body: JSON.stringify({
          url: url.trim(),
          limit,
          maxDiscoveryDepth: maxDepth,
          crawlEntireDomain: entireDomain,
          includePaths: includePaths.trim() ? includePaths.split(',').map((s) => s.trim()) : undefined,
          excludePaths: excludePaths.trim() ? excludePaths.split(',').map((s) => s.trim()) : undefined,
        }),
      });
      setCrawlId(started.id);
      setCrawlStatus('scraping');

      const es = new EventSource(`/api/v1/crawl/${started.id}/stream`);
      esRef.current = es;
      es.addEventListener('page', (ev) => {
        const d = JSON.parse((ev as MessageEvent).data) as {
          completed: number;
          total: number;
          skipped: number;
          page?: CrawlPage;
        };
        setCrawlStats({ completed: d.completed, total: d.total, skipped: d.skipped });
        if (d.page) {
          setCrawlPages((prev) => [...prev, d.page!]);
          setSelectedPage((cur) => cur ?? d.page!);
        }
      });
      es.addEventListener('done', (ev) => {
        const d = JSON.parse((ev as MessageEvent).data) as {
          status: string;
          completed: number;
          total: number;
          skipped: number;
        };
        setCrawlStatus(d.status);
        setCrawlStats({ completed: d.completed, total: d.total ?? d.completed, skipped: d.skipped ?? 0 });
        setLoading(false);
        es.close();
      });
      es.onerror = () => {
        // Fallback poll on SSE close
        setLoading(false);
        es.close();
      };
    } catch (err) {
      setError((err as Error).message);
      setLoading(false);
    }
  };

  const stopCrawl = async () => {
    if (!crawlId) return;
    await apiFetch(`/api/v1/crawl/${crawlId}`, { method: 'DELETE' });
    esRef.current?.close();
    setCrawlStatus('cancelled');
    setLoading(false);
  };

  return (
    <div>
      <form className="card" onSubmit={mode === 'map' ? runMap : runCrawl}>
        <div className="card-header">
          <div>
            <h2 className="card-title">
              {mode === 'map' ? 'Site URL Mapper' : 'Live Streaming Site Crawler'}
            </h2>
            <p className="card-desc">
              {mode === 'map'
                ? 'Instantly discover URLs via robots.txt, sitemap.xml (.gz supported), RSS/Atom feeds, and HTML links.'
                : 'BFS crawl with live SSE progress streaming, path filters, and SimHash near-duplicate skipping.'}
            </p>
          </div>
          <div className="row">
            <button
              type="button"
              className={`pill ${mode === 'map' ? 'selected' : ''}`}
              onClick={() => setMode('map')}
            >
              <MapIcon size={13} /> Map Site
            </button>
            <button
              type="button"
              className={`pill ${mode === 'crawl' ? 'selected' : ''}`}
              onClick={() => setMode('crawl')}
            >
              <GitBranch size={13} /> Crawl Site
            </button>
          </div>
        </div>

        <div className="row" style={{ marginBottom: 12 }}>
          <input
            className="input flex-1 mono"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://docs.example.com"
          />
          {mode === 'map' && (
            <input
              className="input"
              style={{ width: 180 }}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Rank by keyword..."
            />
          )}
          <button className="btn btn-primary" type="submit" disabled={loading}>
            {loading ? (
              <Loader2 size={15} className="spin" />
            ) : mode === 'map' ? (
              <MapIcon size={15} />
            ) : (
              <GitBranch size={15} />
            )}
            {mode === 'map' ? 'Map URLs' : 'Start Crawl'}
          </button>
          {mode === 'crawl' && loading && crawlId && (
            <button type="button" className="btn btn-danger" onClick={stopCrawl}>
              <StopCircle size={15} /> Cancel
            </button>
          )}
        </div>

        <div className="grid-3">
          <label style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            Limit
            <input
              className="input tabular"
              style={{ width: '100%', marginTop: 4 }}
              type="number"
              min={1}
              max={500}
              value={limit}
              onChange={(e) => setLimit(Number(e.target.value) || 10)}
            />
          </label>
          <label style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            Max Depth
            <input
              className="input tabular"
              style={{ width: '100%', marginTop: 4 }}
              type="number"
              min={0}
              max={6}
              value={maxDepth}
              onChange={(e) => setMaxDepth(Number(e.target.value) || 1)}
            />
          </label>
          <label style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            Include / Exclude Paths (comma-sep)
            <div className="row" style={{ marginTop: 4, gap: 6 }}>
              <input
                className="input flex-1 mono"
                style={{ minWidth: 80 }}
                placeholder="/docs/**"
                value={includePaths}
                onChange={(e) => setIncludePaths(e.target.value)}
              />
              <input
                className="input flex-1 mono"
                style={{ minWidth: 80 }}
                placeholder="/blog/**"
                value={excludePaths}
                onChange={(e) => setExcludePaths(e.target.value)}
              />
            </div>
          </label>
        </div>

        {mode === 'crawl' && (
          <label
            className="row"
            style={{
              marginTop: 10,
              fontSize: 12.5,
              color: 'var(--text-secondary)',
              gap: 6,
              cursor: 'pointer',
            }}
          >
            <input
              type="checkbox"
              checked={entireDomain}
              onChange={(e) => setEntireDomain(e.target.checked)}
            />
            Crawl entire domain (not just starting path prefix)
          </label>
        )}

        {error && <div className="error-box">{error}</div>}
      </form>

      {mode === 'map' && mapResult && (
        <div className="card">
          <div className="card-header">
            <div className="row">
              <h3 className="card-title tabular">{mapResult.total} URLs discovered</h3>
              <span className="badge badge-blue tabular">sitemap: {mapResult.sources.sitemap}</span>
              <span className="badge badge-orange tabular">feed: {mapResult.sources.feed}</span>
              <span className="badge badge-muted tabular">html: {mapResult.sources.html}</span>
              {(mapResult.sources.llmsTxt ?? 0) > 0 && (
                <span className="badge badge-green tabular">llms.txt: {mapResult.sources.llmsTxt}</span>
              )}
              {mapResult.llmsTxtUrl && (
                <button className="btn btn-sm" onClick={() => onSendToScrape(mapResult.llmsTxtUrl!)}>
                  Scrape /llms.txt
                </button>
              )}
              <span className="badge badge-muted tabular">{mapResult.durationMs} ms</span>
            </div>
            <button
              className="btn btn-sm"
              onClick={() => downloadFile('mapped-urls.txt', mapResult.links.map((l) => l.url).join('\n'))}
            >
              <Download size={13} /> Export List
            </button>
          </div>
          <div style={{ maxHeight: 460, overflowY: 'auto' }}>
            {mapResult.links.map((link, idx) => (
              <div
                key={idx}
                className="result-item row"
                style={{ justifyContent: 'space-between', padding: '8px 12px' }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <a
                    href={link.url}
                    target="_blank"
                    rel="noreferrer"
                    className="mono"
                    style={{ fontSize: 12.5, wordBreak: 'break-all' }}
                  >
                    {link.url}
                  </a>
                  {link.title && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{link.title}</div>}
                </div>
                <div className="row">
                  <span className="badge badge-muted">{link.source}</span>
                  {link.score !== undefined && link.score > 0 && (
                    <span className="badge badge-orange tabular">score {link.score}</span>
                  )}
                  <button className="btn btn-sm" onClick={() => onSendToScrape(link.url)}>
                    Scrape <ArrowRight size={12} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {mode === 'crawl' && crawlId && (
        <div className="card">
          <div className="card-header">
            <div className="row">
              <h3 className="card-title">Crawl Job</h3>
              <span
                className={`badge ${crawlStatus === 'completed' ? 'badge-green' : crawlStatus === 'cancelled' || crawlStatus === 'failed' ? 'badge-red' : 'badge-orange'}`}
              >
                {crawlStatus}
              </span>
              <span className="badge badge-muted tabular">{crawlStats.completed} pages</span>
              {crawlStats.skipped > 0 && (
                <span className="badge badge-amber tabular">{crawlStats.skipped} dupes skipped</span>
              )}
            </div>
            {crawlPages.length > 0 && (
              <button
                className="btn btn-sm"
                onClick={() =>
                  downloadFile('crawl-results.json', JSON.stringify(crawlPages, null, 2), 'application/json')
                }
              >
                <Download size={13} /> Export JSON
              </button>
            )}
          </div>
          <div className="grid-2">
            <div style={{ maxHeight: 460, overflowY: 'auto' }}>
              {crawlPages.map((p, idx) => (
                <div
                  key={idx}
                  className="result-item"
                  style={{
                    cursor: 'pointer',
                    borderColor: selectedPage?.metadata.url === p.metadata.url ? 'var(--accent)' : undefined,
                  }}
                  onClick={() => setSelectedPage(p)}
                >
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{p.metadata.title || p.metadata.url}</div>
                  <div
                    className="mono"
                    style={{ fontSize: 11.5, color: 'var(--text-muted)', wordBreak: 'break-all' }}
                  >
                    {p.metadata.url}
                  </div>
                  <div className="row" style={{ marginTop: 6 }}>
                    <span className="badge badge-green tabular">{p.metadata.wordCount} words</span>
                    <span className="badge badge-muted tabular">{p.metadata.tokenSavingsPercent}% saved</span>
                  </div>
                </div>
              ))}
              {crawlPages.length === 0 && (
                <div className="empty-state">Waiting for pages via SSE stream...</div>
              )}
            </div>
            <div>
              {selectedPage ? (
                <pre className="code-block" style={{ maxHeight: 460 }}>
                  {selectedPage.markdown}
                </pre>
              ) : (
                <div className="empty-state">Select a crawled page to preview its Markdown.</div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
