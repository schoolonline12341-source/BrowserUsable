import * as cheerio from 'cheerio';
import type { ScraperService } from './scrape.js';
import type { BrowserUsableStore } from './store.js';
import type { BrowserUsableConfig, SearchOptions, SearchResponse, SearchResultItem } from './types.js';

interface RawHit {
  url: string;
  title: string;
  description: string;
  provider: string;
  rank: number;
  publishedDate?: string;
  category?: string;
}

function decodeDdgRedirect(href: string): string {
  try {
    if (href.startsWith('//')) href = 'https:' + href;
    const u = new URL(href);
    const uddg = u.searchParams.get('uddg');
    if (uddg) return decodeURIComponent(uddg);
    return href;
  } catch {
    return href;
  }
}

function normalizeForDedup(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const p = u.pathname.replace(/\/$/, '') || '/';
    return `${host}${p}${u.search}`;
  } catch {
    return url.toLowerCase();
  }
}

export class SearchService {
  constructor(
    private readonly config: BrowserUsableConfig,
    private readonly scraper: ScraperService,
    private readonly store: BrowserUsableStore
  ) {}

  private async searchDuckDuckGo(query: string, limit: number, timeoutMs: number): Promise<RawHit[]> {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const $ = cheerio.load(html);
    const hits: RawHit[] = [];
    $('.result').each((i, el) => {
      if (hits.length >= limit) return;
      const a = $(el).find('.result__a').first();
      const rawHref = a.attr('href');
      if (!rawHref) return;
      const link = decodeDdgRedirect(rawHref);
      if (!/^https?:\/\//.test(link)) return;
      const title = a.text().replace(/\s+/g, ' ').trim();
      const description = $(el).find('.result__snippet').first().text().replace(/\s+/g, ' ').trim();
      if (title) {
        hits.push({ url: link, title, description, provider: 'duckduckgo', rank: i + 1, category: 'web' });
      }
    });
    return hits;
  }

  private async searchWikipedia(
    query: string,
    limit: number,
    lang: string,
    timeoutMs: number
  ): Promise<RawHit[]> {
    const url = `https://${lang || 'en'}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=${Math.min(limit, 10)}&format=json&origin=*`;
    const res = await fetch(url, {
      headers: { 'User-Agent': this.config.defaultUserAgent },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as {
      query?: { search?: Array<{ title: string; snippet: string; pageid: number; timestamp?: string }> };
    };
    return (data.query?.search ?? []).map((item, idx) => ({
      url: `https://${lang || 'en'}.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`,
      title: `${item.title} - Wikipedia`,
      description: item.snippet
        .replace(/<[^>]+>/g, '')
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .trim(),
      provider: 'wikipedia',
      rank: idx + 1,
      publishedDate: item.timestamp,
      category: 'web',
    }));
  }

  private async searchHackerNews(
    query: string,
    limit: number,
    timeoutMs: number,
    isNews = false
  ): Promise<RawHit[]> {
    const tag = isNews ? 'story' : '(story,show_hn,ask_hn)';
    const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=${encodeURIComponent(tag)}&hitsPerPage=${Math.min(limit, 15)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as {
      hits?: Array<{
        title?: string;
        url?: string;
        story_text?: string;
        objectID: string;
        created_at?: string;
        points?: number;
        num_comments?: number;
      }>;
    };
    return (data.hits ?? [])
      .filter((h) => h.title)
      .map((h, idx) => ({
        url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
        title: h.title!,
        description:
          (h.story_text ? h.story_text.replace(/<[^>]+>/g, '').slice(0, 220) : '') ||
          `Hacker News discussion (${h.points ?? 0} points, ${h.num_comments ?? 0} comments)`,
        provider: 'hackernews',
        rank: idx + 1,
        publishedDate: h.created_at,
        category: isNews ? 'news' : 'web',
      }));
  }

  private async searchGitHubRepos(query: string, limit: number, timeoutMs: number): Promise<RawHit[]> {
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=${Math.min(limit, 10)}`;
    const res = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': this.config.defaultUserAgent,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as {
      items?: Array<{
        full_name: string;
        html_url: string;
        description?: string;
        stargazers_count: number;
        updated_at?: string;
      }>;
    };
    return (data.items ?? []).map((repo, idx) => ({
      url: repo.html_url,
      title: `${repo.full_name} (★ ${repo.stargazers_count})`,
      description: repo.description || 'GitHub repository',
      provider: 'github',
      rank: idx + 1,
      publishedDate: repo.updated_at,
      category: 'github',
    }));
  }

  private async searchSearxng(query: string, limit: number, timeoutMs: number): Promise<RawHit[]> {
    if (!this.config.searxngUrl) return [];
    const base = this.config.searxngUrl.replace(/\/$/, '');
    const url = `${base}/search?q=${encodeURIComponent(query)}&format=json`;
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: Array<{ url: string; title: string; content?: string; publishedDate?: string }>;
    };
    return (data.results ?? []).slice(0, limit).map((r, idx) => ({
      url: r.url,
      title: r.title,
      description: r.content ?? '',
      provider: 'searxng',
      rank: idx + 1,
      publishedDate: r.publishedDate,
      category: 'web',
    }));
  }

  private async searchBrave(query: string, limit: number, timeoutMs: number): Promise<RawHit[]> {
    if (!this.config.braveApiKey) return [];
    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${Math.min(limit, 20)}`;
    const res = await fetch(url, {
      headers: { 'X-Subscription-Token': this.config.braveApiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      web?: { results?: Array<{ url: string; title: string; description?: string; age?: string }> };
    };
    return (data.web?.results ?? []).map((r, idx) => ({
      url: r.url,
      title: r.title,
      description: r.description ?? '',
      provider: 'brave',
      rank: idx + 1,
      publishedDate: r.age,
      category: 'web',
    }));
  }

  private async searchSerper(query: string, limit: number, timeoutMs: number): Promise<RawHit[]> {
    if (!this.config.serperApiKey) return [];
    const res = await fetch('https://google.serper.dev/search', {
      method: 'POST',
      headers: { 'X-API-KEY': this.config.serperApiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: query, num: Math.min(limit, 20) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      organic?: Array<{ link: string; title: string; snippet?: string; date?: string }>;
    };
    return (data.organic ?? []).map((r, idx) => ({
      url: r.link,
      title: r.title,
      description: r.snippet ?? '',
      provider: 'serper',
      rank: idx + 1,
      publishedDate: r.date,
      category: 'web',
    }));
  }

  private async searchTavily(query: string, limit: number, timeoutMs: number): Promise<RawHit[]> {
    if (!this.config.tavilyApiKey) return [];
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: this.config.tavilyApiKey, query, max_results: Math.min(limit, 20) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { results?: Array<{ url: string; title: string; content?: string }> };
    return (data.results ?? []).map((r, idx) => ({
      url: r.url,
      title: r.title,
      description: r.content ?? '',
      provider: 'tavily',
      rank: idx + 1,
      category: 'web',
    }));
  }

  getConfiguredProviders(): { free: string[]; optionalConfigured: string[] } {
    const optional: string[] = [];
    if (this.config.searxngUrl) optional.push('searxng');
    if (this.config.braveApiKey) optional.push('brave');
    if (this.config.serperApiKey) optional.push('serper');
    if (this.config.tavilyApiKey) optional.push('tavily');
    return {
      free: ['duckduckgo', 'wikipedia', 'hackernews', 'github'],
      optionalConfigured: optional,
    };
  }

  async search(options: SearchOptions): Promise<SearchResponse> {
    const start = Date.now();
    const limit = Math.min(Math.max(options.limit ?? 10, 1), 30);
    const timeoutMs = options.timeout ?? 10_000;
    const warnings: string[] = [];
    const categories = options.categories ?? ['web'];
    const lang = options.lang ?? 'en';

    // Apply category query hint
    let effectiveQuery = options.query.trim();
    if (categories.includes('pdf') && !effectiveQuery.includes('filetype:pdf')) {
      effectiveQuery += ' filetype:pdf';
    }
    if (categories.includes('gov') && !effectiveQuery.includes('site:gov')) {
      effectiveQuery += ' site:gov';
    }
    if (categories.includes('research') && !effectiveQuery.includes('site:arxiv.org')) {
      effectiveQuery += ' (site:arxiv.org OR site:pubmed.ncbi.nlm.nih.gov OR site:semanticscholar.org)';
    }

    const jobs: Array<{ name: string; run: () => Promise<RawHit[]> }> = [];

    // Optional configured providers run first for highest precision
    if (this.config.searxngUrl)
      jobs.push({ name: 'searxng', run: () => this.searchSearxng(effectiveQuery, limit, timeoutMs) });
    if (this.config.braveApiKey)
      jobs.push({ name: 'brave', run: () => this.searchBrave(effectiveQuery, limit, timeoutMs) });
    if (this.config.serperApiKey)
      jobs.push({ name: 'serper', run: () => this.searchSerper(effectiveQuery, limit, timeoutMs) });
    if (this.config.tavilyApiKey)
      jobs.push({ name: 'tavily', run: () => this.searchTavily(effectiveQuery, limit, timeoutMs) });

    // Free zero-API-key providers always enabled!
    if (categories.includes('github') || categories.includes('docs')) {
      jobs.push({ name: 'github', run: () => this.searchGitHubRepos(options.query, limit, timeoutMs) });
    }
    if (categories.includes('news')) {
      jobs.push({
        name: 'hackernews',
        run: () => this.searchHackerNews(options.query, limit, timeoutMs, true),
      });
    }
    jobs.push({ name: 'duckduckgo', run: () => this.searchDuckDuckGo(effectiveQuery, limit, timeoutMs) });
    jobs.push({
      name: 'wikipedia',
      run: () => this.searchWikipedia(options.query, Math.min(limit, 5), lang, timeoutMs),
    });
    if (!categories.includes('news')) {
      jobs.push({
        name: 'hackernews',
        run: () => this.searchHackerNews(options.query, Math.min(limit, 5), timeoutMs, false),
      });
    }
    if (!categories.includes('github') && !categories.includes('docs')) {
      jobs.push({
        name: 'github',
        run: () => this.searchGitHubRepos(options.query, Math.min(limit, 4), timeoutMs),
      });
    }

    const settled = await Promise.allSettled(jobs.map((j) => j.run()));
    const providersUsed: string[] = [];
    const allHits: RawHit[] = [];

    settled.forEach((s, i) => {
      const name = jobs[i].name;
      if (s.status === 'fulfilled' && s.value.length > 0) {
        providersUsed.push(name);
        allHits.push(...s.value);
      } else if (s.status === 'rejected') {
        warnings.push(`Provider "${name}" unavailable: ${(s.reason as Error)?.message ?? 'error'}`);
      }
    });

    // Reciprocal Rank Fusion (RRF) across providers
    const k = 40;
    const merged = new Map<string, SearchResultItem>();
    for (const hit of allHits) {
      const key = normalizeForDedup(hit.url);
      const rrfBonus = 1 / (k + hit.rank);
      const existing = merged.get(key);
      if (existing) {
        existing.rankScore += rrfBonus;
        if (!existing.providers.includes(hit.provider)) existing.providers.push(hit.provider);
        if (hit.description.length > existing.description.length) existing.description = hit.description;
      } else {
        merged.set(key, {
          url: hit.url,
          title: hit.title,
          description: hit.description,
          source: hit.provider,
          providers: [hit.provider],
          rankScore: rrfBonus,
          publishedDate: hit.publishedDate,
          category: hit.category,
        });
      }
    }

    const ranked = [...merged.values()].sort((a, b) => b.rankScore - a.rankScore).slice(0, limit);

    // Optional full-page scrape enrichment with bounded concurrency (max 4)
    if (options.scrapeOptions) {
      const enrichConcurrency = 4;
      let cursor = 0;
      const runWorker = async () => {
        while (cursor < ranked.length) {
          const i = cursor++;
          const item = ranked[i];
          const scraped = await this.scraper.scrape({
            ...options.scrapeOptions,
            url: item.url,
            formats: options.scrapeOptions?.formats ?? ['markdown'],
          });
          if (scraped.success) {
            item.markdown = scraped.markdown;
            item.metadata = scraped.metadata;
            if (scraped.links) item.links = scraped.links;
          } else {
            item.scrapeError = scraped.error;
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(enrichConcurrency, ranked.length) }, () => runWorker())
      );
    }

    const durationMs = Date.now() - start;
    this.store.recordUsage({
      operation: 'search',
      target: options.query,
      status: 'success',
      durationMs,
      rawBytes: 0,
      markdownBytes: JSON.stringify(ranked).length,
      estimatedRawTokens: 0,
      estimatedMarkdownTokens: Math.round(JSON.stringify(ranked).length / 4),
      cacheHit: false,
      engine: 'http',
      createdAt: new Date().toISOString(),
    });

    const news = ranked.filter((r) => r.category === 'news');

    return {
      success: true,
      query: options.query,
      data: {
        web: ranked,
        ...(news.length > 0 ? { news } : {}),
      },
      providersUsed: [...new Set(providersUsed)],
      total: ranked.length,
      durationMs,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }
}
