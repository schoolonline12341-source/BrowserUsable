import React, { useEffect, useState } from 'react';
import { Check, Copy, Plug } from 'lucide-react';
import { apiFetch, copyText } from '../api';

interface ToolInfo {
  name: string;
  description: string;
  group: string;
  readOnly: boolean;
}

export function McpHubView() {
  const [tools, setTools] = useState<ToolInfo[]>([]);
  const [filter, setFilter] = useState('');
  const [group, setGroup] = useState('all');
  const [snippetTab, setSnippetTab] = useState<'http' | 'stdio' | 'curl' | 'python' | 'js'>('http');
  const [copied, setCopied] = useState(false);

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3002';

  useEffect(() => {
    apiFetch<{ tools: ToolInfo[] }>('/api/v1/mcp-tools')
      .then((res) => setTools(res.tools))
      .catch(() => {});
  }, []);

  const snippets: Record<typeof snippetTab, string> = {
    http: JSON.stringify(
      {
        mcpServers: {
          browserusable: {
            url: `${origin}/mcp`,
          },
        },
      },
      null,
      2
    ),
    stdio: JSON.stringify(
      {
        mcpServers: {
          'browserusable-mcp': {
            command: 'npx',
            args: ['-y', 'tsx', 'packages/mcp/src/index.ts'],
          },
        },
      },
      null,
      2
    ),
    curl: `curl -X POST '${origin}/api/v1/scrape' \\
  -H 'Content-Type: application/json' \\
  -d '{
    "url": "https://example.com",
    "formats": ["markdown", "summary", "branding"]
  }'`,
    python: `from browserusable import BrowserUsable

app = BrowserUsable(api_url="${origin}")

doc = app.scrape("https://example.com", formats=["markdown"])
print(doc["markdown"])

results = app.search("model context protocol", limit=5)
print(results)`,
    js: `import { BrowserUsable } from '@browserusable/sdk';

const app = new BrowserUsable({ apiUrl: '${origin}' });

const doc = await app.scrape('https://example.com', {
  formats: ['markdown', 'summary', 'branding'],
});
console.log(doc.markdown);`,
  };

  const groups = ['all', 'core', 'search', 'research', 'interact', 'agent', 'monitor', 'meta'];
  const filtered = tools.filter(
    (t) =>
      (group === 'all' || t.group === group) &&
      (!filter.trim() ||
        t.name.toLowerCase().includes(filter.toLowerCase()) ||
        t.description.toLowerCase().includes(filter.toLowerCase()))
  );

  return (
    <div>
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <Plug size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              Connect Any AI Client or SDK
            </h2>
            <p className="card-desc">
              Independent, zero-API-key local workbench. Connect over MCP (34 <code>browserusable_*</code>{' '}
              tools), REST API (<code>/api/v1</code>), or JS/Python SDKs.
            </p>
          </div>
          <a className="btn btn-sm" href="/api/v1/openapi.json" target="_blank" rel="noreferrer">
            OpenAPI 3.1 Spec
          </a>
        </div>

        <div className="tabs">
          {(['http', 'stdio', 'curl', 'python', 'js'] as const).map((t) => (
            <button
              key={t}
              className={`tab ${snippetTab === t ? 'active' : ''}`}
              onClick={() => setSnippetTab(t)}
            >
              {t === 'http'
                ? 'MCP Streamable HTTP'
                : t === 'stdio'
                  ? 'MCP stdio (Claude/Cursor)'
                  : t === 'curl'
                    ? 'cURL'
                    : t === 'python'
                      ? 'Python SDK'
                      : 'JS/TS SDK'}
            </button>
          ))}
        </div>

        <div style={{ position: 'relative' }}>
          <pre className="code-block">{snippets[snippetTab]}</pre>
          <button
            className="btn btn-sm"
            style={{ position: 'absolute', top: 10, right: 10 }}
            onClick={async () => {
              await copyText(snippets[snippetTab]);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title tabular">Live MCP Tool Catalog ({tools.length} tools — all free)</h3>
            <p className="card-desc">
              Every tool works over stdio, Streamable HTTP (<code>/mcp</code>), and SSE (<code>/sse</code>).
            </p>
          </div>
          <input
            className="input"
            style={{ width: 220 }}
            placeholder="Filter tools..."
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>

        <div className="row" style={{ marginBottom: 14 }}>
          {groups.map((g) => (
            <button key={g} className={`pill ${group === g ? 'selected' : ''}`} onClick={() => setGroup(g)}>
              {g}
            </button>
          ))}
        </div>

        <div className="grid-2">
          {filtered.map((t) => (
            <div key={t.name} className="result-item" style={{ marginBottom: 0 }}>
              <div className="row" style={{ justifyContent: 'space-between', marginBottom: 5 }}>
                <code style={{ fontWeight: 600, fontSize: 12.5, color: 'var(--accent)' }}>{t.name}</code>
                <div className="row" style={{ gap: 5 }}>
                  <span className="badge badge-muted">{t.group}</span>
                  <span className={`badge ${t.readOnly ? 'badge-green' : 'badge-amber'}`}>
                    {t.readOnly ? 'read' : 'write'}
                  </span>
                </div>
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>{t.description}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
