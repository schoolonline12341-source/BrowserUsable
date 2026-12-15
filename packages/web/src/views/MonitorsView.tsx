import React, { useEffect, useState } from 'react';
import { Bell, Loader2, Play, Plus, Trash2 } from 'lucide-react';
import { apiFetch } from '../api';

interface Monitor {
  id: string;
  name: string;
  url: string;
  intervalSeconds: number;
  enabled: boolean;
  selector?: string;
  lastStatus?: string;
  lastCheckAt?: string;
  checkCount: number;
  changeCount: number;
}

interface MonitorCheck {
  id: string;
  status: string;
  summary: string;
  diff?: string;
  addedLines: number;
  removedLines: number;
  wordDelta: number;
  checkedAt: string;
}

export function MonitorsView() {
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [selected, setSelected] = useState<Monitor | null>(null);
  const [checks, setChecks] = useState<MonitorCheck[]>([]);
  const [newName, setNewName] = useState('');
  const [newUrl, setNewUrl] = useState('');
  const [newInterval, setNewInterval] = useState(3600);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const refresh = async () => {
    const res = await apiFetch<{ monitors: Monitor[] }>('/api/v1/monitors');
    setMonitors(res.monitors);
  };

  useEffect(() => {
    void refresh();
  }, []);

  const openMonitor = async (m: Monitor) => {
    setSelected(m);
    const res = await apiFetch<{ checks: MonitorCheck[] }>(`/api/v1/monitors/${m.id}/checks`);
    setChecks(res.checks);
  };

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newUrl.trim()) return;
    setError('');
    try {
      const res = await apiFetch<{ monitor: Monitor }>('/api/v1/monitors', {
        method: 'POST',
        body: JSON.stringify({
          name: newName.trim() || undefined,
          url: newUrl.trim(),
          intervalSeconds: newInterval,
        }),
      });
      setNewName('');
      setNewUrl('');
      await refresh();
      await openMonitor(res.monitor);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const runNow = async (id: string) => {
    setLoading(true);
    setError('');
    try {
      await apiFetch(`/api/v1/monitors/${id}/run`, { method: 'POST' });
      await refresh();
      const target = monitors.find((m) => m.id === id) ?? selected;
      if (target) await openMonitor(target);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const remove = async (id: string) => {
    await apiFetch(`/api/v1/monitors/${id}`, { method: 'DELETE' });
    if (selected?.id === id) {
      setSelected(null);
      setChecks([]);
    }
    await refresh();
  };

  return (
    <div>
      <form className="card" onSubmit={create}>
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <Bell size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              Page Change Monitors
            </h2>
            <p className="card-desc">
              Track web pages on a schedule with persistent unified diffs and optional webhook notifications —
              completely free.
            </p>
          </div>
        </div>
        <div className="row">
          <input
            className="input"
            style={{ width: 180 }}
            placeholder="Label (e.g. Pricing)"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
          />
          <input
            className="input flex-1 mono"
            placeholder="https://example.com/pricing"
            value={newUrl}
            onChange={(e) => setNewUrl(e.target.value)}
          />
          <select
            className="select"
            value={newInterval}
            onChange={(e) => setNewInterval(Number(e.target.value))}
          >
            <option value={300}>Every 5 min</option>
            <option value={900}>Every 15 min</option>
            <option value={3600}>Hourly</option>
            <option value={86400}>Daily</option>
          </select>
          <button className="btn btn-primary" type="submit">
            <Plus size={15} /> Create Monitor
          </button>
        </div>
        {error && <div className="error-box">{error}</div>}
      </form>

      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Configured Monitors ({monitors.length})</h3>
          </div>
          {monitors.length === 0 ? (
            <div className="empty-state">
              No monitors yet. Add a URL above to capture its baseline snapshot.
            </div>
          ) : (
            monitors.map((m) => (
              <div
                key={m.id}
                className="result-item"
                style={{
                  cursor: 'pointer',
                  borderColor: selected?.id === m.id ? 'var(--accent)' : undefined,
                }}
                onClick={() => void openMonitor(m)}
              >
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <strong>{m.name}</strong>
                  <div className="row" style={{ gap: 6 }}>
                    {m.lastStatus && (
                      <span
                        className={`badge ${m.lastStatus === 'error' ? 'badge-red' : m.lastStatus === 'unchanged' ? 'badge-muted' : 'badge-orange'}`}
                      >
                        {m.lastStatus}
                      </span>
                    )}
                    <button
                      className="btn btn-sm"
                      disabled={loading}
                      onClick={(e) => {
                        e.stopPropagation();
                        void runNow(m.id);
                      }}
                    >
                      {loading ? <Loader2 size={12} className="spin" /> : <Play size={12} />} Run
                    </button>
                    <button
                      className="btn btn-sm btn-danger"
                      onClick={(e) => {
                        e.stopPropagation();
                        void remove(m.id);
                      }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                <div
                  className="mono"
                  style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4, wordBreak: 'break-all' }}
                >
                  {m.url}
                </div>
                <div className="row" style={{ marginTop: 6 }}>
                  <span className="badge badge-muted tabular">checks: {m.checkCount}</span>
                  <span className="badge badge-muted tabular">changes: {m.changeCount}</span>
                  <span className="badge badge-muted tabular">
                    every {Math.round(m.intervalSeconds / 60)}m
                  </span>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title">{selected ? `Check History · ${selected.name}` : 'Diff History'}</h3>
          </div>
          {!selected ? (
            <div className="empty-state">
              Select a monitor to inspect its check timeline and unified diffs.
            </div>
          ) : checks.length === 0 ? (
            <div className="empty-state">
              No checks recorded yet — click Run to capture the first snapshot.
            </div>
          ) : (
            checks.map((c) => (
              <div key={c.id} className="result-item">
                <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
                  <span
                    className={`badge ${c.status === 'unchanged' ? 'badge-muted' : c.status === 'error' ? 'badge-red' : 'badge-green'}`}
                  >
                    {c.status}
                  </span>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    {c.checkedAt.slice(0, 19).replace('T', ' ')}
                  </span>
                </div>
                <div style={{ fontSize: 13, marginBottom: c.diff ? 8 : 0 }}>{c.summary}</div>
                {c.diff && (
                  <div className="diff-view">
                    {c.diff.split('\n').map((line, idx) => (
                      <div
                        key={idx}
                        className={`diff-line ${line.startsWith('+') && !line.startsWith('+++') ? 'diff-add' : line.startsWith('-') && !line.startsWith('---') ? 'diff-del' : line.startsWith('@@') ? 'diff-hunk' : ''}`}
                      >
                        {line}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
