import React, { useState, useEffect } from 'react';
import {
  Activity,
  Bell,
  Bot,
  Compass,
  FileText,
  GitBranch,
  Globe,
  Menu,
  Moon,
  MousePointerClick,
  Plug,
  Search,
  Sun,
  X,
} from 'lucide-react';
import { ScrapeView } from './views/ScrapeView';
import { SearchView } from './views/SearchView';
import { CrawlMapView } from './views/CrawlMapView';
import { ParseExtractView } from './views/ParseExtractView';
import { AgentView } from './views/AgentView';
import { InteractView } from './views/InteractView';
import { MonitorsView } from './views/MonitorsView';
import { McpHubView } from './views/McpHubView';
import { UsageView } from './views/UsageView';

type TabId = 'scrape' | 'search' | 'crawl' | 'parse' | 'agent' | 'interact' | 'monitors' | 'mcp' | 'usage';

const NAV_GROUPS: Array<{
  label: string;
  items: Array<{ id: TabId; label: string; icon: React.ReactNode }>;
}> = [
  {
    label: 'Playground',
    items: [
      { id: 'scrape', label: 'Scrape', icon: <Globe size={16} /> },
      { id: 'search', label: 'Search Studio', icon: <Search size={16} /> },
      { id: 'crawl', label: 'Crawl & Map', icon: <GitBranch size={16} /> },
      { id: 'parse', label: 'Parse & Extract', icon: <FileText size={16} /> },
      { id: 'agent', label: 'Research Agent', icon: <Bot size={16} /> },
      { id: 'interact', label: 'Interact', icon: <MousePointerClick size={16} /> },
    ],
  },
  {
    label: 'Operations',
    items: [
      { id: 'monitors', label: 'Monitors & Diffs', icon: <Bell size={16} /> },
      { id: 'mcp', label: 'MCP & API Hub', icon: <Plug size={16} /> },
      { id: 'usage', label: 'Usage & System', icon: <Activity size={16} /> },
    ],
  },
];

const TITLES: Record<TabId, string> = {
  scrape: 'Scrape Playground',
  search: 'Search Studio',
  crawl: 'Crawl & Map',
  parse: 'Parse & Extract',
  agent: 'Research Agent',
  interact: 'Interact Session',
  monitors: 'Monitors & Diffs',
  mcp: 'MCP & API Hub',
  usage: 'Usage & Diagnostics',
};

export default function App() {
  const [tab, setTab] = useState<TabId>('scrape');
  const [scrapeUrl, setScrapeUrl] = useState<string | undefined>(undefined);
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [sidebarOpen, setSidebarOpen] = useState(false);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const sendToScrape = (url: string) => {
    setScrapeUrl(url);
    setTab('scrape');
  };

  return (
    <div className="app-shell">
      <aside className={`sidebar ${sidebarOpen ? 'open' : ''}`}>
        <div className="brand">
          <div className="brand-mark">
            <Compass size={17} />
          </div>
          <div style={{ flex: 1 }}>
            <span className="brand-name">BrowserUsable</span>
            <span className="brand-sub">Local Web &amp; MCP Workbench</span>
          </div>
          <button
            className="mobile-menu-btn"
            onClick={() => setSidebarOpen(false)}
            aria-label="Close navigation"
          >
            <X size={16} />
          </button>
        </div>

        <nav className="nav-scroll">
          {NAV_GROUPS.map((g) => (
            <div key={g.label}>
              <div className="nav-group-label">{g.label}</div>
              {g.items.map((item) => (
                <button
                  key={item.id}
                  className={`nav-item ${tab === item.id ? 'active' : ''}`}
                  onClick={() => {
                    setTab(item.id);
                    setSidebarOpen(false);
                  }}
                >
                  {item.icon}
                  {item.label}
                </button>
              ))}
            </div>
          ))}
        </nav>

        <div className="sidebar-footer">
          <div className="free-pill">
            <span>∞ Free Credits</span>
            <span className="tabular">$0.00</span>
          </div>
          <button className="btn btn-sm" onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}>
            {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            {theme === 'dark' ? 'Light Mode' : 'Dark Mode'}
          </button>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-title">
            <button
              className="mobile-menu-btn"
              onClick={() => setSidebarOpen(true)}
              aria-label="Open navigation"
            >
              <Menu size={16} />
            </button>
            <span>{TITLES[tab]}</span>
          </div>
          <div className="topbar-meta">
            <span className="badge badge-green">No API Key</span>
            <span className="badge badge-muted mono">MIT · Local-First</span>
          </div>
        </header>

        <main className="content">
          {tab === 'scrape' && <ScrapeView initialUrl={scrapeUrl} />}
          {tab === 'search' && <SearchView onSendToScrape={sendToScrape} />}
          {tab === 'crawl' && <CrawlMapView onSendToScrape={sendToScrape} />}
          {tab === 'parse' && <ParseExtractView />}
          {tab === 'agent' && <AgentView />}
          {tab === 'interact' && <InteractView />}
          {tab === 'monitors' && <MonitorsView />}
          {tab === 'mcp' && <McpHubView />}
          {tab === 'usage' && <UsageView />}
        </main>
      </div>
    </div>
  );
}
