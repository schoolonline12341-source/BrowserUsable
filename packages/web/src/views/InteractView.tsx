import React, { useState } from 'react';
import { Loader2, MousePointerClick, Play, StopCircle } from 'lucide-react';
import { apiFetch } from '../api';

interface InteractPayload {
  success: boolean;
  scrapeId: string;
  url: string;
  title?: string;
  mode: string;
  output: string;
  markdown?: string;
  forms?: Array<{
    name?: string;
    action: string;
    method: string;
    fields: Array<{ name: string; type: string; value?: string; placeholder?: string }>;
  }>;
  interactiveElements?: Array<{
    index: number;
    tag: string;
    text: string;
    href?: string;
    selector: string;
  }>;
  actionsExecuted: string[];
  warnings?: string[];
  error?: string;
}

export function InteractView() {
  const [url, setUrl] = useState('https://github.com/firecrawl/firecrawl');
  const [prompt, setPrompt] = useState('');
  const [session, setSession] = useState<InteractPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const callInteract = async (body: Record<string, unknown>) => {
    setLoading(true);
    setError('');
    try {
      const endpoint = session?.scrapeId && !body.url ? `/v2/scrape/${session.scrapeId}/interact` : '/v2/interact';
      const res = await apiFetch<InteractPayload>(endpoint, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      setSession(res);
      setPrompt('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const stopSession = async () => {
    if (!session?.scrapeId) return;
    await apiFetch(`/v2/scrape/${session.scrapeId}/interact`, { method: 'DELETE' });
    setSession(null);
  };

  return (
    <div>
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title"><MousePointerClick size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />Stateful Interactive Session</h2>
            <p className="card-desc">Navigate links, fill &amp; submit HTML forms, and persist cookies across turns — works with zero Chrome via Virtual DOM (auto-uses Playwright if installed).</p>
          </div>
          {session && (
            <button className="btn btn-danger btn-sm" onClick={stopSession}>
              <StopCircle size={14} /> Stop Session
            </button>
          )}
        </div>

        {!session ? (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              void callInteract({ url: url.trim() });
            }}
          >
            <input className="input flex-1 mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com" />
            <button className="btn btn-primary" type="submit" disabled={loading}>
              {loading ? <Loader2 size={15} className="spin" /> : <Play size={15} />}
              Open Session
            </button>
          </form>
        ) : (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              if (prompt.trim()) void callInteract({ prompt: prompt.trim() });
            }}
          >
            <input
              className="input flex-1"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder='Try: "click README", "search for mcp", "go back"...'
            />
            <button className="btn btn-primary" type="submit" disabled={loading}>
              {loading ? <Loader2 size={15} className="spin" /> : null}
              Execute
            </button>
          </form>
        )}

        {error && <div className="error-box">{error}</div>}
      </div>

      {session && (
        <div className="grid-2">
          <div className="card">
            <div className="card-header">
              <div>
                <h3 className="card-title">{session.title || session.url}</h3>
                <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', wordBreak: 'break-all' }}>{session.url}</div>
              </div>
              <span className="badge badge-blue">{session.mode}</span>
            </div>
            <div style={{ padding: '8px 12px', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 6, marginBottom: 12, fontSize: 12.5 }}>
              {session.output}
            </div>
            <div className="stat-label" style={{ marginBottom: 6 }}>Page Markdown Snapshot</div>
            <pre className="code-block" style={{ maxHeight: 380 }}>{session.markdown}</pre>
          </div>

          <div className="card">
            <div className="card-header">
              <h3 className="card-title">Interactive Elements ({session.interactiveElements?.length ?? 0})</h3>
              <span className="badge badge-muted mono">{session.scrapeId.slice(0, 8)}</span>
            </div>
            <div style={{ maxHeight: 440, overflowY: 'auto' }}>
              {(session.interactiveElements ?? []).slice(0, 35).map((el) => (
                <div key={el.index} className="result-item row" style={{ justifyContent: 'space-between', padding: '7px 10px' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="row" style={{ gap: 6 }}>
                      <span className="badge badge-muted">{el.tag}</span>
                      <span style={{ fontSize: 12.5, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {el.text || el.selector}
                      </span>
                    </div>
                  </div>
                  <button
                    className="btn btn-sm"
                    disabled={loading}
                    onClick={() => void callInteract({ actions: [{ type: 'click', selector: el.selector }] })}
                  >
                    Click
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
