import React, { useState, useRef } from 'react';
import { FileText, Loader2, Upload, Sparkles } from 'lucide-react';
import { apiFetch } from '../api';

export function ParseExtractView() {
  const [url, setUrl] = useState('');
  const [extractUrl, setExtractUrl] = useState('https://example.com');
  const [schemaText, setSchemaText] = useState(
    JSON.stringify(
      {
        type: 'object',
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          headings: { type: 'array', items: { type: 'string' } },
        },
      },
      null,
      2
    )
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [parsed, setParsed] = useState<Record<string, unknown> | null>(null);
  const [extracted, setExtracted] = useState<Record<string, unknown> | null>(null);
  const [dragover, setDragover] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const uploadFile = async (file: File) => {
    setLoading(true);
    setError('');
    setParsed(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await apiFetch<Record<string, unknown>>('/api/v1/parse', { method: 'POST', body: fd });
      setParsed(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const parseFromUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!url.trim()) return;
    setLoading(true);
    setError('');
    setParsed(null);
    try {
      const res = await apiFetch<Record<string, unknown>>('/api/v1/parse', {
        method: 'POST',
        body: JSON.stringify({ url: url.trim() }),
      });
      setParsed(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const runExtract = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    setExtracted(null);
    try {
      const schema = JSON.parse(schemaText);
      const res = await apiFetch<Record<string, unknown>>('/api/v1/extract', {
        method: 'POST',
        body: JSON.stringify({ urls: [extractUrl.trim()], schema }),
      });
      setExtracted(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const meta = parsed?.metadata as Record<string, unknown> | undefined;

  return (
    <div className="grid-2">
      <div>
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">
                <FileText size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                Document Parser
              </h2>
              <p className="card-desc">
                Parse PDF, DOCX, CSV, TSV, JSON, XML, RSS, Atom, HTML, Markdown, or text locally.
              </p>
            </div>
          </div>

          <div
            className={`dropzone ${dragover ? 'dragover' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragover(true);
            }}
            onDragLeave={() => setDragover(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragover(false);
              const f = e.dataTransfer.files?.[0];
              if (f) void uploadFile(f);
            }}
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={22} style={{ color: 'var(--accent)', marginBottom: 8 }} />
            <div style={{ fontWeight: 600 }}>Drop a document here or click to upload</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 3 }}>
              PDF · DOCX · CSV · TSV · JSON · XML/RSS · HTML · MD · TXT (max 25 MB)
            </div>
            <input
              ref={fileInputRef}
              type="file"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void uploadFile(f);
              }}
            />
          </div>

          <form className="row" style={{ marginTop: 12 }} onSubmit={parseFromUrl}>
            <input
              className="input flex-1 mono"
              placeholder="Or parse from URL (e.g. https://.../doc.pdf)"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
            <button className="btn btn-primary" type="submit" disabled={loading}>
              {loading ? <Loader2 size={14} className="spin" /> : null}
              Parse URL
            </button>
          </form>

          {error && <div className="error-box">{error}</div>}
        </div>

        {parsed && (
          <div className="card">
            <div className="card-header">
              <div className="row">
                <span className="badge badge-orange">{String(parsed.format)}</span>
                <span className="badge badge-muted tabular">{String(meta?.wordCount ?? 0)} words</span>
                <span className="badge badge-muted tabular">
                  ~{String(meta?.estimatedTokens ?? 0)} tokens
                </span>
                {meta?.pages !== undefined && (
                  <span className="badge badge-blue tabular">{String(meta.pages)} pages</span>
                )}
              </div>
            </div>
            <pre className="code-block">{String(parsed.markdown ?? '')}</pre>
          </div>
        )}
      </div>

      <div>
        <form className="card" onSubmit={runExtract}>
          <div className="card-header">
            <div>
              <h2 className="card-title">
                <Sparkles size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                Structured Schema Extractor
              </h2>
              <p className="card-desc">
                Free JSON-LD / table / meta / regex extraction. Auto-upgrades with Ollama, OpenAI, or
                Anthropic.
              </p>
            </div>
          </div>
          <div className="row" style={{ marginBottom: 10 }}>
            <input
              className="input flex-1 mono"
              value={extractUrl}
              onChange={(e) => setExtractUrl(e.target.value)}
              placeholder="https://example.com"
            />
            <button className="btn btn-primary" type="submit" disabled={loading}>
              {loading ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
              Extract
            </button>
          </div>
          <textarea
            className="textarea"
            style={{ minHeight: 165 }}
            value={schemaText}
            onChange={(e) => setSchemaText(e.target.value)}
          />
        </form>

        {extracted && (
          <div className="card">
            <div className="card-header">
              <div className="row">
                <span className="badge badge-green">mode: {String(extracted.mode)}</span>
                {typeof extracted.llmProvider === 'string' && (
                  <span className="badge badge-blue">{extracted.llmProvider}</span>
                )}
                <span className="badge badge-muted tabular">{String(extracted.durationMs)} ms</span>
              </div>
            </div>
            <pre className="code-block">{JSON.stringify(extracted.data, null, 2)}</pre>
          </div>
        )}
      </div>
    </div>
  );
}
