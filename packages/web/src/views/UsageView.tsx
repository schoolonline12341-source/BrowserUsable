import React, { useEffect, useState } from 'react';
import { RefreshCw, Trash2 } from 'lucide-react';
import { apiFetch } from '../api';

interface UsageData {
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  cacheHits: number;
  cacheHitRate: number;
  tokensSaved: number;
  tokenSavingsPercent: number;
  estimatedCloudCostSavedUsd: number;
  byOperation: Record<string, { count: number; avgDurationMs: number; errors: number; tokensSaved: number }>;
  daily: Array<{ date: string; requests: number; cacheHits: number; tokensSaved: number }>;
}

interface DoctorData {
  version: string;
  nodeVersion: string;
  platform: string;
  storage: { backend: string; path: string };
  browser: {
    available: boolean;
    kind?: string;
    executablePath?: string;
    cdpUrl?: string;
    cdpInterceptMode?: string;
    interactBackend?: string;
    note: string;
  };
  llm: { configured: boolean; provider?: string; model?: string; note: string };
  searchProviders: { free: string[]; optionalConfigured: string[] };
  security: { allowPrivateNetwork: boolean; respectRobotsTxt: boolean; apiKeyRequired: boolean };
}

export function UsageView() {
  const [usage, setUsage] = useState<UsageData | null>(null);
  const [doctor, setDoctor] = useState<DoctorData | null>(null);
  const [cache, setCache] = useState<{ entries: number; bytes: number } | null>(null);
  const [profiles, setProfiles] = useState<
    Array<{ name: string; lastUrl?: string; updatedAt: string; cookies: Record<string, string> }>
  >([]);

  const loadAll = async () => {
    const [u, d, c, p] = await Promise.all([
      apiFetch<UsageData>('/api/v1/usage'),
      apiFetch<DoctorData>('/api/v1/doctor'),
      apiFetch<{ entries: number; bytes: number }>('/api/v1/cache'),
      apiFetch<{
        profiles: Array<{
          name: string;
          lastUrl?: string;
          updatedAt: string;
          cookies: Record<string, string>;
        }>;
      }>('/api/v1/profiles'),
    ]);
    setUsage(u);
    setDoctor(d);
    setCache(c);
    setProfiles(p.profiles ?? []);
  };

  const deleteProfile = async (name: string) => {
    await apiFetch(`/api/v1/profiles/${encodeURIComponent(name)}`, { method: 'DELETE' });
    await loadAll();
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const clearCache = async () => {
    await apiFetch('/api/v1/cache', { method: 'DELETE' });
    await loadAll();
  };

  const maxDaily = Math.max(1, ...(usage?.daily.map((d) => d.requests) ?? [1]));

  return (
    <div>
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 14 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 17 }}>Usage, Savings &amp; System Diagnostics</h2>
          <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
            Live local telemetry stored in embedded SQLite/JSON — zero data leaves your machine.
          </span>
        </div>
        <div className="row">
          <button className="btn btn-sm" onClick={() => void loadAll()}>
            <RefreshCw size={13} /> Refresh
          </button>
          <button className="btn btn-sm btn-danger" onClick={() => void clearCache()}>
            <Trash2 size={13} /> Clear Cache ({cache?.entries ?? 0})
          </button>
        </div>
      </div>

      {usage && (
        <>
          <div className="grid-4" style={{ marginBottom: 16 }}>
            <div className="stat-card">
              <div className="stat-label">Cost / Credits</div>
              <div className="stat-value" style={{ color: 'var(--green)' }}>
                $0.00
              </div>
              <div className="stat-sub">∞ unlimited local credits</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Total Requests</div>
              <div className="stat-value">{usage.totalRequests.toLocaleString()}</div>
              <div className="stat-sub">{usage.cacheHitRate}% cache hit rate</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Tokens Saved</div>
              <div className="stat-value">{usage.tokensSaved.toLocaleString()}</div>
              <div className="stat-sub">{usage.tokenSavingsPercent}% avg reduction</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Est. Cloud $ Saved</div>
              <div className="stat-value">${usage.estimatedCloudCostSavedUsd.toFixed(2)}</div>
              <div className="stat-sub">vs hosted scraping APIs</div>
            </div>
          </div>

          <div className="grid-2" style={{ marginBottom: 16 }}>
            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Requests by Operation</h3>
              </div>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Operation</th>
                      <th>Count</th>
                      <th>Avg ms</th>
                      <th>Errors</th>
                      <th>Tokens Saved</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(usage.byOperation).length === 0 ? (
                      <tr>
                        <td
                          colSpan={5}
                          style={{ color: 'var(--text-muted)', textAlign: 'center', padding: 20 }}
                        >
                          No activity yet — run a scrape or search!
                        </td>
                      </tr>
                    ) : (
                      Object.entries(usage.byOperation).map(([op, s]) => (
                        <tr key={op}>
                          <td className="mono">{op}</td>
                          <td className="tabular">{s.count}</td>
                          <td className="tabular">{s.avgDurationMs}</td>
                          <td className="tabular">{s.errors}</td>
                          <td className="tabular">{s.tokensSaved.toLocaleString()}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Daily Activity</h3>
              </div>
              {usage.daily.length === 0 ? (
                <div className="empty-state">No daily data yet.</div>
              ) : (
                <div
                  style={{ display: 'flex', alignItems: 'flex-end', gap: 10, height: 150, paddingTop: 12 }}
                >
                  {usage.daily.slice(-14).map((d) => (
                    <div
                      key={d.date}
                      style={{
                        flex: 1,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        gap: 4,
                      }}
                    >
                      <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                        {d.requests}
                      </span>
                      <div
                        style={{
                          width: '100%',
                          maxWidth: 36,
                          height: `${Math.max(8, Math.round((d.requests / maxDaily) * 105))}px`,
                          background: 'var(--accent)',
                          borderRadius: '4px 4px 0 0',
                        }}
                      />
                      <span className="mono" style={{ fontSize: 9.5, color: 'var(--text-muted)' }}>
                        {d.date.slice(5)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {doctor && (
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">System Diagnostics</h3>
            <span className="badge badge-green">
              v{doctor.version} · {doctor.nodeVersion} · {doctor.platform}
            </span>
          </div>
          <div className="grid-2">
            <div className="result-item" style={{ marginBottom: 0 }}>
              <div className="stat-label">Storage Engine</div>
              <div style={{ marginTop: 4, fontWeight: 600 }}>{doctor.storage.backend.toUpperCase()}</div>
              <div
                className="mono"
                style={{ fontSize: 11.5, color: 'var(--text-muted)', wordBreak: 'break-all' }}
              >
                {doctor.storage.path}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
                Cache: {cache?.entries ?? 0} entries ({((cache?.bytes ?? 0) / 1024).toFixed(1)} KB)
              </div>
            </div>
            <div className="result-item" style={{ marginBottom: 0 }}>
              <div className="stat-label">Browser Engine</div>
              <div style={{ marginTop: 4, fontWeight: 600 }}>
                {doctor.browser.available
                  ? doctor.browser.kind?.toUpperCase()
                  : 'Virtual DOM + HTTP Hydration'}
              </div>
              {doctor.browser.cdpUrl && (
                <div className="mono" style={{ fontSize: 11.5, color: 'var(--green)', marginTop: 2 }}>
                  CDP: {doctor.browser.cdpUrl}
                  {doctor.browser.cdpInterceptMode ? ` (intercept: ${doctor.browser.cdpInterceptMode})` : ''}
                </div>
              )}
              {doctor.browser.interactBackend && (
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                  Interact backend: {doctor.browser.interactBackend}
                </div>
              )}
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
                {doctor.browser.note}
              </div>
            </div>
            <div className="result-item" style={{ marginBottom: 0 }}>
              <div className="stat-label">LLM Upgrade</div>
              <div style={{ marginTop: 4, fontWeight: 600 }}>
                {doctor.llm.configured
                  ? `${doctor.llm.provider} (${doctor.llm.model})`
                  : 'Free Heuristic Mode'}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
                {doctor.llm.note}
              </div>
            </div>
            <div className="result-item" style={{ marginBottom: 0 }}>
              <div className="stat-label">Search Providers</div>
              <div className="row" style={{ marginTop: 6, gap: 5 }}>
                {doctor.searchProviders.free.map((p) => (
                  <span key={p} className="badge badge-green">
                    {p}
                  </span>
                ))}
                {doctor.searchProviders.optionalConfigured.map((p) => (
                  <span key={p} className="badge badge-blue">
                    {p}
                  </span>
                ))}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 6 }}>
                SSRF guard: {doctor.security.allowPrivateNetwork ? 'private allowed' : 'strict'} · Robots:{' '}
                {doctor.security.respectRobotsTxt ? 'respected' : 'override'} · Auth:{' '}
                {doctor.security.apiKeyRequired ? 'enabled' : 'open (free)'}
              </div>
            </div>
          </div>
        </div>
      )}

      {profiles.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="card-header">
            <h3 className="card-title">Saved Cookie Profiles ({profiles.length})</h3>
            <span className="badge badge-muted">local SQLite/JSON</span>
          </div>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Profile</th>
                  <th>Cookies</th>
                  <th>Last URL</th>
                  <th>Updated</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {profiles.map((p) => (
                  <tr key={p.name}>
                    <td className="mono">{p.name}</td>
                    <td className="tabular">{Object.keys(p.cookies).length}</td>
                    <td
                      className="mono"
                      style={{ fontSize: 11.5, maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis' }}
                    >
                      {p.lastUrl ?? '—'}
                    </td>
                    <td className="mono" style={{ fontSize: 11.5 }}>
                      {p.updatedAt.slice(0, 19).replace('T', ' ')}
                    </td>
                    <td>
                      <button className="btn btn-sm btn-danger" onClick={() => void deleteProfile(p.name)}>
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
