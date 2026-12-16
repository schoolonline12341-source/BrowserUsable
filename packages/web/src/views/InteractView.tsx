import React, { useState } from 'react';
import { Loader2, MousePointerClick, Play, Plus, Shield, StopCircle, X } from 'lucide-react';
import { apiFetch } from '../api';

interface TabSummary {
  id: string;
  url: string;
  title?: string;
  active: boolean;
}

interface ActionTrace {
  timestamp: string;
  tabId: string;
  resultUrl: string;
  summary: string;
  action: { type: string; index?: number; selector?: string; secretKey?: string; url?: string };
}

interface InteractPayload {
  success: boolean;
  sessionId: string;
  url: string;
  title?: string;
  mode: string;
  output: string;
  markdown?: string;
  axState?: string;
  stateDiff?: {
    urlChanged: boolean;
    previousUrl?: string;
    newUrl: string;
    titleChanged: boolean;
    addedElements: Array<{ index: number; role: string; text: string }>;
    removedElements: Array<{ role: string; text: string }>;
    summary: string;
  };
  tabs?: TabSummary[];
  activeTabId?: string;
  profile?: string;
  actionLog?: ActionTrace[];
  forms?: Array<{
    index?: number;
    name?: string;
    action: string;
    method: string;
    fields: Array<{ index?: number; name: string; type: string; value?: string; placeholder?: string }>;
  }>;
  interactiveElements?: Array<{
    index: number;
    role?: string;
    tag: string;
    text: string;
    href?: string;
    selector: string;
    type?: string;
    name?: string;
  }>;
  actionsExecuted: string[];
  warnings?: string[];
  error?: string;
}

export function InteractView() {
  const [url, setUrl] = useState('https://example.com');
  const [newTabUrl, setNewTabUrl] = useState('');
  const [prompt, setPrompt] = useState('');
  const [profile, setProfile] = useState('');
  const [backend, setBackend] = useState<'virtual-dom' | 'auto' | 'cdp'>('virtual-dom');
  const [allowedDomains, setAllowedDomains] = useState('');
  const [prohibitedDomains, setProhibitedDomains] = useState('');
  const [showPolicies, setShowPolicies] = useState(false);
  const [session, setSession] = useState<InteractPayload | null>(null);
  const [leftTab, setLeftTab] = useState<'ax' | 'markdown' | 'log'>('ax');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const policyPayload = () => ({
    backend,
    profile: profile.trim() || undefined,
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
  });

  const callInteract = async (body: Record<string, unknown>, forceNew = false) => {
    setLoading(true);
    setError('');
    try {
      const endpoint =
        session?.sessionId && !forceNew ? `/api/v1/session/${session.sessionId}` : '/api/v1/session';
      const res = await apiFetch<InteractPayload>(endpoint, {
        method: 'POST',
        body: JSON.stringify({ ...policyPayload(), ...body }),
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
    if (!session?.sessionId) return;
    await apiFetch(`/api/v1/session/${session.sessionId}`, { method: 'DELETE' });
    setSession(null);
  };

  return (
    <div>
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <MousePointerClick size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              Stateful Multi-Tab Session (Indexed AX Tree)
            </h2>
            <p className="card-desc">
              Navigate by numeric element index <code>[N]</code>, manage multiple tabs, persist named cookie
              profiles, enforce domain allow/prohibit policies, and inspect <code>stateDiff</code> +
              replayable action logs.
            </p>
          </div>
          <div className="row">
            <select
              className="input mono"
              aria-label="Session backend"
              style={{ fontSize: 12, padding: '4px 8px' }}
              value={backend}
              onChange={(e) => setBackend(e.target.value as 'virtual-dom' | 'auto' | 'cdp')}
            >
              <option value="virtual-dom">Backend: Virtual DOM</option>
              <option value="auto">Backend: Auto (CDP if set)</option>
              <option value="cdp">Backend: CDP (strict)</option>
            </select>
            <button type="button" className="btn btn-sm" onClick={() => setShowPolicies((s) => !s)}>
              <Shield size={13} /> {showPolicies ? 'Hide Policies' : 'Profile & Policies'}
            </button>
            {session && (
              <button className="btn btn-danger btn-sm" onClick={stopSession}>
                <StopCircle size={14} /> Stop Session
              </button>
            )}
          </div>
        </div>

        {showPolicies && (
          <div className="grid-3" style={{ marginBottom: 12 }}>
            <label style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Cookie Profile Name
              <input
                className="input mono"
                style={{ width: '100%', marginTop: 4 }}
                value={profile}
                onChange={(e) => setProfile(e.target.value)}
                placeholder="e.g. research-bot"
              />
            </label>
            <label style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Allowed Domains (comma-sep)
              <input
                className="input mono"
                style={{ width: '100%', marginTop: 4 }}
                value={allowedDomains}
                onChange={(e) => setAllowedDomains(e.target.value)}
                placeholder="github.com, *.npmjs.com"
              />
            </label>
            <label style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Prohibited Domains (comma-sep)
              <input
                className="input mono"
                style={{ width: '100%', marginTop: 4 }}
                value={prohibitedDomains}
                onChange={(e) => setProhibitedDomains(e.target.value)}
                placeholder="ads.example.com"
              />
            </label>
          </div>
        )}

        {!session ? (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              void callInteract({ url: url.trim() }, true);
            }}
          >
            <input
              className="input flex-1 mono"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com"
            />
            <button className="btn btn-primary" type="submit" disabled={loading}>
              {loading ? <Loader2 size={15} className="spin" /> : <Play size={15} />}
              Open Session
            </button>
          </form>
        ) : (
          <>
            {session.tabs && (
              <div className="row" style={{ marginBottom: 10, gap: 6, flexWrap: 'wrap' }}>
                {session.tabs.map((t) => (
                  <div
                    key={t.id}
                    className={`pill ${t.active ? 'selected' : ''}`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      paddingRight: session.tabs!.length > 1 ? 6 : undefined,
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => !t.active && void callInteract({ tabAction: 'switch', tabId: t.id })}
                      aria-current={t.active ? 'page' : undefined}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        background: 'none',
                        border: 'none',
                        color: 'inherit',
                        font: 'inherit',
                        padding: 0,
                        cursor: t.active ? 'default' : 'pointer',
                      }}
                    >
                      <span className="mono">{t.id}</span>
                      <span
                        style={{
                          maxWidth: 160,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {t.title || t.url}
                      </span>
                    </button>
                    {session.tabs!.length > 1 && (
                      <button
                        type="button"
                        aria-label={`Close ${t.id}`}
                        onClick={() => void callInteract({ tabAction: 'close', tabId: t.id })}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          background: 'none',
                          border: 'none',
                          color: 'inherit',
                          padding: 2,
                          cursor: 'pointer',
                        }}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                ))}
                <form
                  className="row"
                  style={{ gap: 4 }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    const target = newTabUrl.trim() || session.url;
                    void callInteract({ tabAction: 'new', url: target });
                    setNewTabUrl('');
                  }}
                >
                  <input
                    className="input mono"
                    style={{ width: 170, padding: '4px 8px', fontSize: 12 }}
                    placeholder="https://... (new tab)"
                    value={newTabUrl}
                    onChange={(e) => setNewTabUrl(e.target.value)}
                  />
                  <button className="btn btn-sm" type="submit" disabled={loading}>
                    <Plus size={12} /> Tab
                  </button>
                </form>
              </div>
            )}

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
                placeholder='Try: "click 3", "fill 2 with hello", "search for mcp", "go back"...'
              />
              <button className="btn btn-primary" type="submit" disabled={loading}>
                {loading ? <Loader2 size={15} className="spin" /> : null}
                Execute
              </button>
            </form>
          </>
        )}

        {error && <div className="error-box">{error}</div>}
      </div>

      {session && (
        <div className="grid-2">
          <div className="card">
            <div className="card-header">
              <div>
                <h3 className="card-title">{session.title || session.url}</h3>
                <div
                  className="mono"
                  style={{ fontSize: 11.5, color: 'var(--text-muted)', wordBreak: 'break-all' }}
                >
                  {session.url}
                </div>
              </div>
              <div className="row" style={{ gap: 6 }}>
                {session.profile && <span className="badge badge-green">profile: {session.profile}</span>}
                <span className="badge badge-blue">{session.mode}</span>
              </div>
            </div>

            <div
              style={{
                padding: '8px 12px',
                background: 'var(--bg)',
                border: '1px solid var(--border)',
                borderRadius: 6,
                marginBottom: 10,
                fontSize: 12.5,
              }}
            >
              {session.output}
            </div>

            {session.stateDiff && (
              <div
                style={{
                  padding: '6px 10px',
                  background: 'var(--accent-soft)',
                  border: '1px solid rgba(249,115,22,0.2)',
                  borderRadius: 6,
                  marginBottom: 10,
                  fontSize: 12,
                }}
              >
                <strong style={{ color: 'var(--accent)' }}>State Diff: </strong>
                {session.stateDiff.summary}
              </div>
            )}

            {session.warnings && session.warnings.length > 0 && (
              <div
                style={{
                  padding: '6px 10px',
                  background: 'var(--amber-soft)',
                  color: 'var(--amber)',
                  borderRadius: 6,
                  marginBottom: 10,
                  fontSize: 12,
                }}
              >
                {session.warnings.join(' · ')}
              </div>
            )}

            <div className="tabs">
              <button className={`tab ${leftTab === 'ax' ? 'active' : ''}`} onClick={() => setLeftTab('ax')}>
                AX Tree
              </button>
              <button
                className={`tab ${leftTab === 'markdown' ? 'active' : ''}`}
                onClick={() => setLeftTab('markdown')}
              >
                Markdown
              </button>
              <button
                className={`tab ${leftTab === 'log' ? 'active' : ''}`}
                onClick={() => setLeftTab('log')}
              >
                Replay Log ({session.actionLog?.length ?? 0})
              </button>
            </div>

            {leftTab === 'ax' && (
              <pre className="code-block" style={{ maxHeight: 380 }}>
                {session.axState ?? 'No AX state returned'}
              </pre>
            )}
            {leftTab === 'markdown' && (
              <pre className="code-block" style={{ maxHeight: 380 }}>
                {session.markdown}
              </pre>
            )}
            {leftTab === 'log' && (
              <div style={{ maxHeight: 380, overflowY: 'auto' }}>
                {(session.actionLog ?? []).length === 0 ? (
                  <div className="empty-state">No actions executed yet.</div>
                ) : (
                  (session.actionLog ?? []).map((entry, idx) => (
                    <div key={idx} className="result-item" style={{ padding: '7px 10px' }}>
                      <div className="row" style={{ justifyContent: 'space-between' }}>
                        <span className="badge badge-muted mono">
                          {entry.tabId} · {entry.action.type}
                          {entry.action.index !== undefined ? ` [${entry.action.index}]` : ''}
                        </span>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {entry.timestamp.slice(11, 19)}
                        </span>
                      </div>
                      <div style={{ fontSize: 12, marginTop: 4 }}>{entry.summary}</div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          <div className="card">
            <div className="card-header">
              <h3 className="card-title">Indexed Elements ({session.interactiveElements?.length ?? 0})</h3>
              <span className="badge badge-muted mono">{session.sessionId.slice(0, 8)}</span>
            </div>
            <div style={{ maxHeight: 480, overflowY: 'auto' }}>
              {(session.interactiveElements ?? []).slice(0, 50).map((el) => (
                <div
                  key={el.index}
                  className="result-item row"
                  style={{ justifyContent: 'space-between', padding: '7px 10px' }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="row" style={{ gap: 6 }}>
                      <span className="badge badge-orange mono">[{el.index}]</span>
                      <span className="badge badge-muted">{el.role || el.tag}</span>
                      <span
                        style={{
                          fontSize: 12.5,
                          fontWeight: 500,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {el.text || el.name || el.selector}
                      </span>
                    </div>
                  </div>
                  <button
                    className="btn btn-sm"
                    disabled={loading}
                    onClick={() => void callInteract({ actions: [{ type: 'click', index: el.index }] })}
                  >
                    Click [{el.index}]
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
