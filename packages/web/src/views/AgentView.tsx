import React, { useState, useRef } from 'react';
import { Bot, Loader2, Play } from 'lucide-react';
import { apiFetch } from '../api';
import { MarkdownView } from '../components/MarkdownView';

interface AgentJob {
  id: string;
  status: string;
  prompt: string;
  steps: Array<{ step: number; type: string; description: string; durationMs: number }>;
  data?: {
    result: string;
    structured?: unknown;
    sources: Array<{ url: string; title?: string; snippet?: string }>;
    mode: string;
    llmProvider?: string;
  };
  error?: string;
}

export function AgentView() {
  const [prompt, setPrompt] = useState(
    'Summarize what Model Context Protocol is and its main transports and capabilities.'
  );
  const [seedUrls, setSeedUrls] = useState(
    'https://example.com\nhttps://github.com/schoolonline12341-source/BrowserUsable'
  );
  const [effort, setEffort] = useState<'low' | 'medium' | 'high'>('medium');
  const [maxPages, setMaxPages] = useState(4);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [job, setJob] = useState<AgentJob | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const runAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pollRef.current) clearInterval(pollRef.current);
    setLoading(true);
    setError('');
    setJob(null);
    try {
      const urls = seedUrls
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const started = await apiFetch<{ id: string }>('/api/v1/agent', {
        method: 'POST',
        body: JSON.stringify({ prompt, urls: urls.length > 0 ? urls : undefined, effort, maxPages }),
      });

      const poll = async () => {
        const latest = await apiFetch<AgentJob>(`/api/v1/agent/${started.id}`);
        setJob(latest);
        if (['completed', 'failed', 'cancelled'].includes(latest.status)) {
          if (pollRef.current) clearInterval(pollRef.current);
          setLoading(false);
        }
      };
      await poll();
      pollRef.current = setInterval(() => void poll(), 700);
    } catch (err) {
      setError((err as Error).message);
      setLoading(false);
    }
  };

  return (
    <div>
      <form className="card" onSubmit={runAgent}>
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <Bot size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              Autonomous Research Agent
            </h2>
            <p className="card-desc">
              Plans queries, searches open sources, scrapes top pages, and synthesizes cited findings (100%
              free extractive mode, or LLM-upgraded when configured).
            </p>
          </div>
        </div>
        <textarea
          className="textarea"
          style={{ fontFamily: 'inherit', minHeight: 74, marginBottom: 10 }}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="What should the agent research?"
        />
        <textarea
          className="textarea"
          style={{ minHeight: 62, marginBottom: 12 }}
          value={seedUrls}
          onChange={(e) => setSeedUrls(e.target.value)}
          placeholder="Optional starting URLs (one per line) — leave empty to auto-search the web"
        />
        <div className="row">
          <select
            className="select"
            value={effort}
            onChange={(e) => setEffort(e.target.value as 'low' | 'medium' | 'high')}
          >
            <option value="low">Effort: Low</option>
            <option value="medium">Effort: Medium</option>
            <option value="high">Effort: High</option>
          </select>
          <input
            className="input tabular"
            type="number"
            min={1}
            max={12}
            style={{ width: 90 }}
            value={maxPages}
            onChange={(e) => setMaxPages(Number(e.target.value) || 4)}
            title="Max pages"
          />
          <button className="btn btn-primary" type="submit" disabled={loading}>
            {loading ? <Loader2 size={15} className="spin" /> : <Play size={15} />}
            {loading ? 'Researching...' : 'Run Agent'}
          </button>
        </div>
        {error && <div className="error-box">{error}</div>}
      </form>

      {job && (
        <div className="grid-2">
          <div className="card">
            <div className="card-header">
              <h3 className="card-title">Execution Trace</h3>
              <span
                className={`badge ${job.status === 'completed' ? 'badge-green' : job.status === 'failed' ? 'badge-red' : 'badge-orange'}`}
              >
                {job.status}
              </span>
            </div>
            {job.steps.map((s) => (
              <div key={s.step} className="result-item" style={{ padding: '10px 12px' }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="badge badge-blue">
                    {s.step}. {s.type}
                  </span>
                  <span className="badge badge-muted tabular">{s.durationMs} ms</span>
                </div>
                <div style={{ marginTop: 6, fontSize: 13 }}>{s.description}</div>
              </div>
            ))}
            {job.data?.sources && job.data.sources.length > 0 && (
              <div style={{ marginTop: 14 }}>
                <div className="stat-label" style={{ marginBottom: 6 }}>
                  Sources Cited
                </div>
                {job.data.sources.map((src, i) => (
                  <div
                    key={i}
                    className="mono"
                    style={{ fontSize: 12, marginBottom: 4, wordBreak: 'break-all' }}
                  >
                    <a href={src.url} target="_blank" rel="noreferrer">
                      {src.title || src.url}
                    </a>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="card">
            <div className="card-header">
              <h3 className="card-title">Synthesized Result</h3>
              {job.data && (
                <span className="badge badge-green">
                  {job.data.mode === 'llm' ? `LLM (${job.data.llmProvider})` : 'Free Extractive'}
                </span>
              )}
            </div>
            {job.data?.result ? (
              <MarkdownView markdown={job.data.result} />
            ) : job.error ? (
              <div className="error-box">{job.error}</div>
            ) : (
              <div className="empty-state">
                <Loader2 size={20} className="spin" /> Running research steps...
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
