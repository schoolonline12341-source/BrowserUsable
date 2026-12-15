import React, { useState } from 'react';
import { ExternalLink, Loader2, Search, ArrowRight } from 'lucide-react';
import { apiFetch } from '../api';

type SearchMode = 'web' | 'developer' | 'gov' | 'papers' | 'protein';

export function SearchView({ onSendToScrape }: { onSendToScrape: (url: string) => void }) {
  const [mode, setMode] = useState<SearchMode>('developer');
  const [query, setQuery] = useState('model context protocol typescript');
  const [limit, setLimit] = useState(10);
  const [scrapeTop, setScrapeTop] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [data, setData] = useState<Record<string, unknown> | null>(null);

  const runSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!query.trim()) return;
    setLoading(true);
    setError('');
    setData(null);
    try {
      let endpoint = '/api/v1/search';
      let body: Record<string, unknown> = { query: query.trim(), limit };
      if (mode === 'web') {
        endpoint = '/api/v1/search';
        if (scrapeTop) body.scrapeOptions = { formats: ['markdown'] };
      } else if (mode === 'developer') {
        endpoint = '/api/v1/sources/developer';
      } else if (mode === 'gov') {
        endpoint = '/api/v1/sources/gov';
      } else if (mode === 'papers') {
        endpoint = '/api/v1/sources/papers';
      } else if (mode === 'protein') {
        endpoint = '/api/v1/sources/protein';
        body = { query: query.trim() };
      }
      const res = await apiFetch<Record<string, unknown>>(endpoint, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      setData(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const modes: Array<{ id: SearchMode; label: string; sample: string }> = [
    { id: 'web', label: 'Web Fusion', sample: 'model context protocol' },
    { id: 'developer', label: 'Developer (GitHub/npm/SO)', sample: 'model context protocol typescript' },
    { id: 'gov', label: 'Gov Index', sample: 'artificial intelligence safety' },
    { id: 'papers', label: 'Research Papers', sample: 'retrieval augmented generation' },
    { id: 'protein', label: 'UniProt Protein', sample: 'TP53 human' },
  ];

  const webItems = (data?.data as { web?: Array<Record<string, unknown>> })?.web ?? [];
  const devItems = (data?.results as Array<Record<string, unknown>>) ?? [];
  const paperItems = (data?.papers as Array<Record<string, unknown>>) ?? [];
  const protein = data?.protein as Record<string, unknown> | undefined;

  return (
    <div>
      <form className="card" onSubmit={runSearch}>
        <div className="card-header">
          <div>
            <h2 className="card-title">Free Multi-Source Search Studio</h2>
            <p className="card-desc">
              Zero API keys required. Queries open web, GitHub, npm, Stack Overflow, Federal Register,
              OpenAlex, arXiv &amp; UniProtKB.
            </p>
          </div>
        </div>

        <div className="row" style={{ marginBottom: 12 }}>
          {modes.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`pill ${mode === m.id ? 'selected' : ''}`}
              onClick={() => {
                setMode(m.id);
                setQuery(m.sample);
                setData(null);
              }}
            >
              {m.label}
            </button>
          ))}
        </div>

        <div className="row">
          <input
            className="input flex-1"
            placeholder="Enter search query..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {mode !== 'protein' && (
            <input
              className="input tabular"
              type="number"
              min={1}
              max={30}
              style={{ width: 78 }}
              value={limit}
              onChange={(e) => setLimit(Number(e.target.value) || 10)}
            />
          )}
          <button className="btn btn-primary" type="submit" disabled={loading}>
            {loading ? <Loader2 size={15} className="spin" /> : <Search size={15} />}
            Search
          </button>
        </div>

        {mode === 'web' && (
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
            <input type="checkbox" checked={scrapeTop} onChange={(e) => setScrapeTop(e.target.checked)} />
            Also scrape full Markdown for each result
          </label>
        )}

        {error && <div className="error-box">{error}</div>}
      </form>

      {data && (
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Results</h3>
            <div className="row">
              {Array.isArray(data.providersUsed) &&
                (data.providersUsed as string[]).map((p) => (
                  <span key={p} className="badge badge-blue">
                    {p}
                  </span>
                ))}
              {typeof data.durationMs === 'number' && (
                <span className="badge badge-muted tabular">{data.durationMs} ms</span>
              )}
            </div>
          </div>

          {mode === 'web' &&
            webItems.map((item, idx) => (
              <div key={idx} className="result-item">
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                  <div style={{ flex: 1 }}>
                    <a
                      href={String(item.url)}
                      target="_blank"
                      rel="noreferrer"
                      style={{ fontWeight: 600, fontSize: 14 }}
                    >
                      {String(item.title)} <ExternalLink size={12} style={{ verticalAlign: 'middle' }} />
                    </a>
                    <div
                      className="mono"
                      style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}
                    >
                      {String(item.url)}
                    </div>
                    <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--text-secondary)' }}>
                      {String(item.description || '')}
                    </p>
                  </div>
                  <button className="btn btn-sm" onClick={() => onSendToScrape(String(item.url))}>
                    Scrape <ArrowRight size={12} />
                  </button>
                </div>
                <div className="row" style={{ marginTop: 8 }}>
                  {Array.isArray(item.providers) &&
                    (item.providers as string[]).map((p) => (
                      <span key={p} className="badge badge-muted">
                        {p}
                      </span>
                    ))}
                </div>
                {typeof item.markdown === 'string' && (
                  <pre className="code-block" style={{ marginTop: 8, maxHeight: 160 }}>
                    {item.markdown.slice(0, 1200)}
                  </pre>
                )}
              </div>
            ))}

          {(mode === 'developer' || mode === 'gov') &&
            devItems.map((item, idx) => (
              <div key={idx} className="result-item">
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                  <div style={{ flex: 1 }}>
                    <div className="row" style={{ gap: 6, marginBottom: 4 }}>
                      <span className="badge badge-orange">{String(item.source)}</span>
                      {item.stars !== undefined && (
                        <span className="badge badge-amber tabular">★ {String(item.stars)}</span>
                      )}
                      {typeof item.language === 'string' && (
                        <span className="badge badge-muted">{item.language}</span>
                      )}
                      {typeof item.agency === 'string' && (
                        <span className="badge badge-muted">{item.agency}</span>
                      )}
                      {typeof item.publicationDate === 'string' && (
                        <span className="badge badge-muted tabular">{item.publicationDate}</span>
                      )}
                    </div>
                    <a href={String(item.url)} target="_blank" rel="noreferrer" style={{ fontWeight: 600 }}>
                      {String(item.title)}
                    </a>
                    <p style={{ margin: '5px 0 0', fontSize: 13, color: 'var(--text-secondary)' }}>
                      {String(item.snippet || '')}
                    </p>
                  </div>
                  <button className="btn btn-sm" onClick={() => onSendToScrape(String(item.url))}>
                    Scrape <ArrowRight size={12} />
                  </button>
                </div>
              </div>
            ))}

          {mode === 'papers' &&
            paperItems.map((p, idx) => (
              <div key={idx} className="result-item">
                <div className="row" style={{ gap: 6, marginBottom: 4 }}>
                  <span className="badge badge-blue">{String(p.source)}</span>
                  {p.year !== undefined && (
                    <span className="badge badge-muted tabular">{String(p.year)}</span>
                  )}
                  {p.citedByCount !== undefined && (
                    <span className="badge badge-green tabular">{String(p.citedByCount)} citations</span>
                  )}
                  {Boolean(p.openAccess) && <span className="badge badge-orange">Open Access</span>}
                </div>
                <a href={String(p.url)} target="_blank" rel="noreferrer" style={{ fontWeight: 600 }}>
                  {String(p.title)}
                </a>
                {Array.isArray(p.authors) && (
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                    {(p.authors as string[]).join(', ')}
                  </div>
                )}
                {typeof p.abstract === 'string' && (
                  <p style={{ margin: '6px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                    {p.abstract.slice(0, 400)}
                    {p.abstract.length > 400 ? '...' : ''}
                  </p>
                )}
              </div>
            ))}

          {mode === 'protein' && protein && (
            <div>
              <h3 style={{ marginTop: 0 }}>
                {String(protein.name)} <span className="badge badge-blue">{String(protein.accession)}</span>
              </h3>
              <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                {String(protein.organism)} · {String(protein.length)} aa · Genes:{' '}
                {Array.isArray(protein.geneNames) ? (protein.geneNames as string[]).join(', ') : ''}
              </p>
              {typeof protein.function === 'string' && <p style={{ fontSize: 13 }}>{protein.function}</p>}
              <pre className="code-block">{JSON.stringify(protein, null, 2)}</pre>
            </div>
          )}

          {mode === 'web' && webItems.length === 0 && (
            <div className="empty-state">No results returned (check network access or query).</div>
          )}
          {(mode === 'developer' || mode === 'gov') && devItems.length === 0 && (
            <div className="empty-state">No results returned.</div>
          )}
          {mode === 'papers' && paperItems.length === 0 && (
            <div className="empty-state">No papers returned.</div>
          )}
        </div>
      )}
    </div>
  );
}
