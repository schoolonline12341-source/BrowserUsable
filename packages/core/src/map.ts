import zlib from 'node:zlib';
import * as cheerio from 'cheerio';
import { XMLParser } from 'fast-xml-parser';
import { isUrlAllowedByPolicy } from './domains.js';
import { SmartFetcher } from './fetcher.js';
import { resolveAbsUrl } from './markdown.js';
import { RobotsCache } from './robots.js';
import { getRootDomain, matchesPathFilters, normalizeUrl, sanitizeUrlForPattern } from './security.js';
import type { BrowserUsableStore } from './store.js';
import type { BrowserUsableConfig, MapLink, MapOptions, MapResult } from './types.js';

function scoreUrlRelevance(url: string, title: string | undefined, query: string): number {
  const qTerms = query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  if (qTerms.length === 0) return 0;
  const hayUrl = url.toLowerCase();
  const hayTitle = (title ?? '').toLowerCase();
  let score = 0;
  for (const term of qTerms) {
    if (hayUrl.includes(term)) score += 3;
    const seg = hayUrl.split('/').pop() ?? '';
    if (seg.includes(term)) score += 4;
    if (hayTitle.includes(term)) score += 5;
  }
  if (hayUrl.includes(query.toLowerCase().trim())) score += 6;
  return score;
}

export class MapperService {
  private xmlParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });

  constructor(
    private readonly config: BrowserUsableConfig,
    private readonly fetcher: SmartFetcher,
    private readonly robots: RobotsCache,
    private readonly store: BrowserUsableStore
  ) {}

  private isSameScope(
    candidate: string,
    baseHost: string,
    baseRoot: string,
    includeSubdomains: boolean
  ): boolean {
    try {
      const u = new URL(candidate);
      const host = u.hostname.toLowerCase();
      if (host === baseHost) return true;
      if (includeSubdomains && getRootDomain(host) === baseRoot) return true;
      return false;
    } catch {
      return false;
    }
  }

  private async fetchSitemapUrls(
    sitemapUrl: string,
    visited: Set<string>,
    depth: number,
    out: Map<string, MapLink>,
    limit: number,
    scope: { baseHost: string; baseRoot: string; includeSubdomains: boolean }
  ): Promise<void> {
    if (depth > 3 || visited.has(sitemapUrl) || out.size >= limit * 2) return;
    if (!this.isSameScope(sitemapUrl, scope.baseHost, scope.baseRoot, scope.includeSubdomains)) return;
    visited.add(sitemapUrl);

    try {
      const res = await this.fetcher.fetch(sitemapUrl, { timeoutMs: 12_000, retries: 1 });
      if (res.statusCode !== 200) return;

      let xmlText = res.text;
      if (sitemapUrl.endsWith('.gz') || res.contentType.includes('gzip')) {
        try {
          xmlText = zlib.gunzipSync(res.body).toString('utf8');
        } catch {
          // fallback to raw text
        }
      }

      const parsed = this.xmlParser.parse(xmlText) as Record<string, unknown>;

      // Sitemap index
      const smIndex = (parsed.sitemapindex as Record<string, unknown>)?.sitemap;
      if (smIndex) {
        const list = Array.isArray(smIndex) ? smIndex : [smIndex];
        for (const item of list.slice(0, 30)) {
          const loc = (item as Record<string, unknown>)?.loc;
          if (typeof loc === 'string') {
            await this.fetchSitemapUrls(loc.trim(), visited, depth + 1, out, limit, scope);
          }
        }
      }

      // Standard urlset
      const urlSet = (parsed.urlset as Record<string, unknown>)?.url;
      if (urlSet) {
        const list = Array.isArray(urlSet) ? urlSet : [urlSet];
        for (const item of list) {
          if (out.size >= limit * 2) break;
          const loc = (item as Record<string, unknown>)?.loc;
          if (typeof loc === 'string') {
            const clean = loc.trim();
            if (!out.has(clean)) {
              out.set(clean, { url: clean, source: 'sitemap' });
            }
          }
        }
      }

      // RSS / Atom feed fallback
      const rssItems = ((parsed.rss as Record<string, unknown>)?.channel as Record<string, unknown>)?.item;
      const atomEntries = (parsed.feed as Record<string, unknown>)?.entry;
      const feedItems = rssItems ?? atomEntries;
      if (feedItems) {
        const list = Array.isArray(feedItems) ? feedItems : [feedItems];
        for (const item of list) {
          const rec = item as Record<string, unknown>;
          const linkObj = rec.link;
          const href =
            typeof linkObj === 'string'
              ? linkObj
              : linkObj && typeof linkObj === 'object'
                ? String((linkObj as Record<string, unknown>)['@_href'] ?? '')
                : '';
          if (href && /^https?:\/\//.test(href) && !out.has(href)) {
            out.set(href, {
              url: href,
              title: rec.title
                ? String(
                    typeof rec.title === 'object'
                      ? ((rec.title as Record<string, unknown>)['#text'] ?? '')
                      : rec.title
                  )
                : undefined,
              source: 'feed',
            });
          }
        }
      }
    } catch {
      // ignore missing/unreachable sitemaps
    }
  }

  async map(options: MapOptions): Promise<MapResult> {
    const start = Date.now();
    const warnings: string[] = [];
    const limit = Math.min(Math.max(options.limit ?? 200, 1), 5000);
    const includeSubdomains = options.includeSubdomains ?? false;
    const ignoreQuery = options.ignoreQueryParameters ?? true;

    let seedUrl: string;
    try {
      seedUrl = normalizeUrl(options.url);
    } catch (err) {
      return {
        success: false,
        links: [],
        total: 0,
        sources: { sitemap: 0, feed: 0, html: 0 },
        durationMs: Date.now() - start,
        warnings: [(err as Error).message],
      };
    }

    const parsedSeed = new URL(seedUrl);
    const baseHost = parsedSeed.hostname.toLowerCase();
    const baseRoot = getRootDomain(baseHost);
    const origin = parsedSeed.origin;

    const rawFound = new Map<string, MapLink>();
    const visitedSitemaps = new Set<string>();
    const addCandidate = (candidate: string, entry: MapLink) => {
      try {
        const norm = sanitizeUrlForPattern(candidate, ignoreQuery);
        if (!this.isSameScope(norm, baseHost, baseRoot, includeSubdomains)) return;
        if (
          !isUrlAllowedByPolicy(norm, {
            allowedDomains: options.allowedDomains,
            prohibitedDomains: options.prohibitedDomains,
          })
        )
          return;
        if (!matchesPathFilters(norm, options.includePaths, options.excludePaths)) return;
        const existing = rawFound.get(norm);
        if (!existing || (!existing.title && entry.title)) {
          rawFound.set(norm, { ...entry, url: norm });
        }
      } catch {
        // invalid url
      }
    };

    // 0. Auto-discover /llms.txt & /llms-full.txt (AI-friendly site indexes)
    let llmsTxtUrl: string | undefined;
    let llmsFullTxtUrl: string | undefined;
    if (!options.sitemapOnly) {
      for (const path of ['/llms.txt', '/llms-full.txt']) {
        const candidateUrl = `${origin}${path}`;
        try {
          const r = await this.fetcher.fetch(candidateUrl, {
            timeoutMs: 4000,
            retries: 0,
            skipRateLimit: true,
          });
          if (r.statusCode === 200 && r.text.length > 20 && !r.contentType.toLowerCase().includes('html')) {
            if (path === '/llms.txt') llmsTxtUrl = r.finalUrl;
            else llmsFullTxtUrl = r.finalUrl;
            // Parse markdown links: - [Title](https://...) : optional description
            const linkRe = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)(?:\s*[-–:]\s*([^\n]+))?/g;
            let m: RegExpExecArray | null;
            while ((m = linkRe.exec(r.text)) !== null) {
              addCandidate(m[2], {
                url: m[2],
                title: m[1].trim().slice(0, 120),
                description: m[3]?.trim().slice(0, 200),
                source: 'llms.txt',
              });
            }
          }
        } catch {
          // optional discovery; ignore missing llms.txt
        }
      }
    }

    // 1. Discover via robots.txt & sitemap.xml
    const sitemapCandidates = new Set<string>();
    if (!options.ignoreSitemap) {
      sitemapCandidates.add(`${origin}/sitemap.xml`);
      sitemapCandidates.add(`${origin}/sitemap_index.xml`);
      try {
        const policy = await this.robots.getPolicy(
          origin,
          async (robotsUrl) => {
            const r = await this.fetcher.fetch(robotsUrl, {
              timeoutMs: 5000,
              retries: 0,
              skipRateLimit: true,
            });
            return r.statusCode === 200 ? r.text : null;
          },
          this.config.defaultUserAgent
        );
        for (const sm of policy.sitemaps) sitemapCandidates.add(sm);
      } catch {
        // ignore
      }

      const smOut = new Map<string, MapLink>();
      const scope = { baseHost, baseRoot, includeSubdomains };
      for (const sm of sitemapCandidates) {
        await this.fetchSitemapUrls(sm, visitedSitemaps, 0, smOut, limit, scope);
        if (smOut.size >= limit * 2) break;
      }
      for (const entry of smOut.values()) {
        addCandidate(entry.url, entry);
      }
    }

    // 2. HTML seed discovery (+ optional shallow BFS if not sitemapOnly)
    const discoveredFeeds = new Set<string>();
    if (!options.sitemapOnly) {
      const queue: Array<{ url: string; depth: number }> = [{ url: seedUrl, depth: 0 }];
      const crawled = new Set<string>();
      const maxDepth = Math.min(options.maxDepth ?? 1, 3);
      const maxHtmlFetches = rawFound.size >= limit ? 1 : Math.min(12, Math.max(3, Math.ceil(limit / 15)));

      addCandidate(seedUrl, { url: seedUrl, source: 'seed' });

      while (queue.length > 0 && crawled.size < maxHtmlFetches && rawFound.size < limit * 2) {
        const current = queue.shift()!;
        const key = sanitizeUrlForPattern(current.url, ignoreQuery);
        if (crawled.has(key)) continue;
        crawled.add(key);

        try {
          const res = await this.fetcher.fetch(current.url, {
            timeoutMs: options.timeout ?? 15_000,
            retries: 1,
          });
          if (res.statusCode >= 400 || !res.contentType.toLowerCase().includes('html')) continue;
          const $ = cheerio.load(res.text);
          const pageTitle = $('title').first().text().trim() || undefined;
          addCandidate(res.finalUrl, {
            url: res.finalUrl,
            title: pageTitle,
            source: current.depth === 0 ? 'seed' : 'html',
          });

          // Discover RSS/Atom <link rel="alternate"> feeds and fetch them after HTML scan
          $('link[rel="alternate"]').each((_, el) => {
            const type = ($(el).attr('type') || '').toLowerCase();
            if (type.includes('rss') || type.includes('atom')) {
              const feedHref = resolveAbsUrl($(el).attr('href'), res.finalUrl);
              if (feedHref) discoveredFeeds.add(feedHref);
            }
          });

          $('a[href]').each((_, el) => {
            const abs = resolveAbsUrl($(el).attr('href'), res.finalUrl);
            if (!abs) return;
            const text = $(el).text().replace(/\s+/g, ' ').trim().slice(0, 120) || undefined;
            addCandidate(abs, { url: abs, title: text, source: 'html' });
            if (
              current.depth < maxDepth &&
              this.isSameScope(abs, baseHost, baseRoot, includeSubdomains) &&
              !/\.(png|jpe?g|gif|webp|svg|ico|pdf|zip|gz|tar|mp4|mp3|css|js|woff2?)$/i.test(abs)
            ) {
              queue.push({ url: abs, depth: current.depth + 1 });
            }
          });
        } catch (err) {
          warnings.push(`Failed to scan ${current.url}: ${(err as Error).message}`);
        }
      }

      if (discoveredFeeds.size > 0 && rawFound.size < limit * 2) {
        const feedOut = new Map<string, MapLink>();
        const scope = { baseHost, baseRoot, includeSubdomains };
        for (const feedUrl of discoveredFeeds) {
          await this.fetchSitemapUrls(feedUrl, visitedSitemaps, 0, feedOut, limit, scope);
          if (feedOut.size >= limit * 2) break;
        }
        for (const entry of feedOut.values()) {
          addCandidate(entry.url, entry);
        }
      }
    }

    let links = [...rawFound.values()];
    if (options.search && options.search.trim()) {
      const q = options.search.trim();
      links = links
        .map((l) => ({ ...l, score: scoreUrlRelevance(l.url, l.title, q) }))
        .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    }

    const sliced = links.slice(0, limit);
    const sources = {
      sitemap: sliced.filter((l) => l.source === 'sitemap').length,
      feed: sliced.filter((l) => l.source === 'feed').length,
      html: sliced.filter((l) => l.source === 'html' || l.source === 'seed').length,
      llmsTxt: sliced.filter((l) => l.source === 'llms.txt').length,
    };

    const durationMs = Date.now() - start;
    this.store.recordUsage({
      operation: 'map',
      target: seedUrl,
      status: 'success',
      durationMs,
      rawBytes: 0,
      markdownBytes: JSON.stringify(sliced).length,
      estimatedRawTokens: 0,
      estimatedMarkdownTokens: Math.round(JSON.stringify(sliced).length / 4),
      cacheHit: false,
      engine: 'http',
      createdAt: new Date().toISOString(),
    });

    return {
      success: true,
      links: sliced,
      total: sliced.length,
      sources,
      llmsTxtUrl,
      llmsFullTxtUrl,
      durationMs,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }
}
