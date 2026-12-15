import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  type BrowserUsableEngine,
  type OutputFormat,
  type SearchCategory,
  VERSION,
} from '@browserusable/core';

export type McpProfile = 'full' | 'core' | 'search';

export interface McpToolSummary {
  name: string;
  description: string;
  group: 'core' | 'search' | 'research' | 'interact' | 'monitor' | 'agent' | 'meta';
  readOnly: boolean;
}

export interface CreateMcpServerOptions {
  profile?: McpProfile;
  includeFeedback?: boolean;
}

const OUTPUT_FORMATS = z.enum([
  'markdown',
  'html',
  'rawHtml',
  'links',
  'images',
  'summary',
  'metadata',
  'json',
  'screenshot',
  'branding',
  'ax',
]);

const SEARCH_CATEGORIES = z.enum(['web', 'news', 'github', 'research', 'gov', 'pdf', 'docs']);

const SCRAPE_ACTION = z.object({
  type: z.enum(['wait', 'click', 'write', 'fill', 'fill_secret', 'press', 'scroll', 'screenshot', 'navigate', 'submit', 'evaluate']),
  index: z.number().int().min(1).optional().describe('Indexed element number from AX state (e.g. 3 for [3]). Preferred over CSS selector.'),
  selector: z.string().optional(),
  text: z.string().optional(),
  value: z.string().optional(),
  secretKey: z.string().optional().describe('Key from domain-scoped secrets vault for fill_secret.'),
  key: z.string().optional(),
  url: z.string().optional(),
  milliseconds: z.number().optional(),
  direction: z.enum(['up', 'down']).optional(),
  script: z.string().optional(),
});

function formatJsonResult(data: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function formatScrapeText(res: Awaited<ReturnType<BrowserUsableEngine['scrape']>>) {
  if (!res.success) {
    return formatJsonResult({ success: false, error: res.error, metadata: res.metadata }, true);
  }
  const hasOnlyMarkdown =
    res.markdown !== undefined &&
    res.html === undefined &&
    res.rawHtml === undefined &&
    res.links === undefined &&
    res.images === undefined &&
    res.summary === undefined &&
    res.json === undefined &&
    res.branding === undefined;
  if (hasOnlyMarkdown) {
    const header = [
      res.metadata.title ? `# ${res.metadata.title}` : '',
      `Source: ${res.metadata.url}`,
      `Engine: ${res.metadata.engine}${res.metadata.cached ? ' (cached)' : ''} | Words: ${res.metadata.wordCount} | Tokens saved: ${res.metadata.tokenSavingsPercent}%`,
      res.warning ? `Warning: ${res.warning}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    return {
      content: [{ type: 'text' as const, text: `${header}\n\n---\n\n${res.markdown ?? ''}` }],
    };
  }
  return formatJsonResult(res);
}

export function getToolCatalog(profile: McpProfile = 'full', includeFeedback = true): McpToolSummary[] {
  const all: McpToolSummary[] = [
    { name: 'browserusable_scrape', description: 'Scrape a single URL into clean Markdown, HTML, links, images, metadata, branding, summary, or structured JSON (free, local-first).', group: 'core', readOnly: true },
    { name: 'browserusable_batch', description: 'Scrape multiple URLs concurrently with error isolation and token-savings telemetry.', group: 'core', readOnly: true },
    { name: 'browserusable_map', description: 'Discover URLs across a website via robots.txt, sitemap.xml (including .gz), RSS/Atom feeds, and HTML links with search ranking.', group: 'core', readOnly: true },
    { name: 'browserusable_crawl', description: 'Crawl a website section with depth/path/limit bounds and SimHash near-duplicate skipping.', group: 'core', readOnly: true },
    { name: 'browserusable_crawl_status', description: 'Check status, progress, errors, and scraped pages of an async crawl job.', group: 'core', readOnly: true },
    { name: 'browserusable_crawl_cancel', description: 'Cancel an active crawl job.', group: 'core', readOnly: false },
    { name: 'browserusable_parse', description: 'Parse PDF, DOCX, CSV/TSV, JSON, XML/RSS/Atom, HTML, Markdown, or text from a URL, base64 upload, or local file.', group: 'core', readOnly: true },
    { name: 'browserusable_extract', description: 'Extract structured JSON matching a schema from one or more URLs (free heuristic engine, auto-upgrades to Ollama/OpenAI/Anthropic if configured).', group: 'core', readOnly: true },
    { name: 'browserusable_search', description: 'Search the web using free multi-provider fusion (DuckDuckGo, Wikipedia, HN Algolia, GitHub, plus optional SearXNG/Brave/Serper/Tavily) with optional full-page scrape.', group: 'search', readOnly: true },
    { name: 'browserusable_dev_search', description: 'Search GitHub repositories, issues/PRs, npm packages, Stack Overflow, and Hacker News with zero API keys.', group: 'search', readOnly: true },
    { name: 'browserusable_gov_search', description: 'Search official US Federal Register regulatory documents and rules with zero API keys.', group: 'search', readOnly: true },
    { name: 'browserusable_papers_search', description: 'Search open scientific literature across OpenAlex and arXiv (abstracts, DOIs, citations, open-access PDFs).', group: 'research', readOnly: true },
    { name: 'browserusable_paper_inspect', description: 'Inspect metadata and abstract for a paper by DOI, OpenAlex ID (W...), arXiv ID, or title.', group: 'research', readOnly: true },
    { name: 'browserusable_paper_read', description: 'Read a scientific paper as Markdown (extracts open-access PDF text when available, falls back to abstract).', group: 'research', readOnly: true },
    { name: 'browserusable_paper_related', description: 'Find related research papers given a DOI, arXiv ID, OpenAlex ID, or title.', group: 'research', readOnly: true },
    { name: 'browserusable_protein_lookup', description: 'Look up a protein in UniProtKB: curated function, subcellular location, GO terms, evidence codes, and PubMed references.', group: 'research', readOnly: true },
    { name: 'browserusable_session', description: 'Start or continue a multi-tab interactive session (indexed [N] click/fill/submit, domain-scoped secrets with redaction, persistent cookie profiles, stateDiff) via Virtual DOM or raw CDP/Playwright.', group: 'interact', readOnly: false },
    { name: 'browserusable_state', description: 'Return the ultra-compact numbered accessibility/interactive element state (AX tree) of a URL or active session for token-efficient agent navigation.', group: 'interact', readOnly: true },
    { name: 'browserusable_session_close', description: 'Stop and clean up an interactive session by sessionId.', group: 'interact', readOnly: false },
    { name: 'browserusable_agent', description: 'Run an autonomous multi-step research agent across web sources and return cited findings or structured JSON.', group: 'agent', readOnly: true },
    { name: 'browserusable_agent_status', description: 'Check status, step trace, and results of an agent job.', group: 'agent', readOnly: true },
    { name: 'browserusable_monitor_create', description: 'Create a recurring page-change monitor with unified diff tracking and optional webhook alerts.', group: 'monitor', readOnly: false },
    { name: 'browserusable_monitor_list', description: 'List all configured page-change monitors.', group: 'monitor', readOnly: true },
    { name: 'browserusable_monitor_get', description: 'Get details of a specific page-change monitor.', group: 'monitor', readOnly: true },
    { name: 'browserusable_monitor_update', description: 'Update a monitor schedule, URL, selector, enabled state, or webhook.', group: 'monitor', readOnly: false },
    { name: 'browserusable_monitor_delete', description: 'Delete a monitor and all of its stored checks.', group: 'monitor', readOnly: false },
    { name: 'browserusable_monitor_run', description: 'Run an immediate check on a monitor and compute unified diff against the previous snapshot.', group: 'monitor', readOnly: false },
    { name: 'browserusable_monitor_checks', description: 'List historical checks for a monitor.', group: 'monitor', readOnly: true },
    { name: 'browserusable_monitor_check', description: 'Retrieve a single monitor check including its unified diff.', group: 'monitor', readOnly: true },
    { name: 'browserusable_usage', description: 'View local usage stats, cache hit rate, tokens saved, and $0 unlimited local usage telemetry.', group: 'meta', readOnly: true },
    { name: 'browserusable_skill_save', description: 'Save a reusable scraping/extraction workflow skill locally.', group: 'meta', readOnly: false },
    { name: 'browserusable_skill_list', description: 'List all locally saved workflow skills.', group: 'meta', readOnly: true },
    ...(includeFeedback
      ? [
          { name: 'browserusable_search_feedback', description: 'Record local feedback on search result quality for diagnostics.', group: 'meta' as const, readOnly: false },
          { name: 'browserusable_feedback', description: 'Record general local tool feedback for diagnostics.', group: 'meta' as const, readOnly: false },
        ]
      : []),
  ];

  if (profile === 'search') {
    return all.filter((t) => t.group === 'search' || t.group === 'research');
  }
  if (profile === 'core') {
    return all.filter((t) => t.group === 'core' || t.group === 'search' || t.group === 'interact');
  }
  return all;
}

export function createBrowserUsableMcpServer(
  engine: BrowserUsableEngine,
  options: CreateMcpServerOptions = {}
): McpServer {
  const profile: McpProfile = options.profile ?? 'full';
  const includeFeedback = options.includeFeedback ?? process.env.BROWSERUSABLE_NO_FEEDBACK !== '1';
  const enabledNames = new Set(getToolCatalog(profile, includeFeedback).map((t) => t.name));
  const has = (name: string) => enabledNames.has(name);

  const server = new McpServer(
    {
      name: 'browserusable-mcp',
      version: VERSION,
    },
    {
      instructions:
        'BrowserUsable MCP Server: 100% free, independent, zero-API-key, local-first web workbench. All tools run locally against open APIs with unlimited local usage. Use browserusable_scrape for known URLs, browserusable_map to discover URLs, browserusable_crawl for multi-page extraction, browserusable_search / browserusable_dev_search / browserusable_gov_search / browserusable_papers_search for discovery, browserusable_parse for PDFs/DOCX/CSV/feeds, browserusable_session & browserusable_state for stateful multi-tab actions, browserusable_agent for multi-source research, and browserusable_monitor_* for recurring diff alerts.',
    }
  );

  // ---------------- CORE TOOLS ----------------
  if (has('browserusable_scrape')) {
    server.registerTool(
      'browserusable_scrape',
      {
        title: 'Scrape URL',
        description:
          'Scrape a single URL into clean Markdown (default), HTML, rawHtml, links, images, summary, metadata, branding, screenshot (if Playwright installed), or structured JSON. Free and unlimited.',
        inputSchema: {
          url: z.string().describe('Target URL to scrape (https:// optional).'),
          formats: z.array(OUTPUT_FORMATS).optional().describe('Output formats to return. Default: ["markdown"].'),
          onlyMainContent: z.boolean().optional().describe('Extract main article/docs content only (strips nav/footer/ads). Default: true.'),
          includeTags: z.array(z.string()).optional().describe('CSS selectors to include exclusively.'),
          excludeTags: z.array(z.string()).optional().describe('CSS selectors to remove before conversion.'),
          headers: z.record(z.string()).optional().describe('Custom HTTP request headers.'),
          waitFor: z.number().optional().describe('Extra milliseconds to wait in browser mode.'),
          timeout: z.number().optional().describe('Timeout in milliseconds.'),
          maxAge: z.number().optional().describe('Max cache age in milliseconds (0 bypasses cache).'),
          useBrowser: z.enum(['auto', 'always', 'never']).optional().describe('Headless browser strategy. Default: auto.'),
          respectRobotsTxt: z.boolean().optional().describe('Respect robots.txt directives.'),
          includeFrontmatter: z.boolean().optional().describe('Prepend YAML frontmatter with title/url/author to markdown.'),
          schema: z.record(z.unknown()).optional().describe('Optional JSON Schema for structured extraction.'),
          prompt: z.string().optional().describe('Optional extraction prompt.'),
          actions: z.array(SCRAPE_ACTION).optional().describe('Browser actions to run before capturing content.'),
          allowedDomains: z.array(z.string()).optional().describe('Allow only URLs matching these domains/globs.'),
          prohibitedDomains: z.array(z.string()).optional().describe('Block URLs matching these domains/globs.'),
        },
        annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
      },
      async (args) => {
        const res = await engine.scrape({
          ...args,
          formats: args.formats as OutputFormat[] | undefined,
        });
        return formatScrapeText(res);
      }
    );
  }

  if (has('browserusable_batch')) {
    server.registerTool(
      'browserusable_batch',
      {
        title: 'Batch Scrape URLs',
        description: 'Scrape multiple known URLs concurrently in a single call with per-URL error isolation.',
        inputSchema: {
          urls: z.array(z.string()).min(1).max(100).describe('List of URLs to scrape.'),
          formats: z.array(OUTPUT_FORMATS).optional().describe('Formats for each scraped page.'),
          onlyMainContent: z.boolean().optional(),
          concurrency: z.number().int().min(1).max(16).optional(),
          ignoreInvalidURLs: z.boolean().optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async (args) => {
        const job = await engine.batchScrape({
          urls: args.urls,
          concurrency: args.concurrency,
          ignoreInvalidURLs: args.ignoreInvalidURLs ?? true,
          scrapeOptions: {
            formats: args.formats as OutputFormat[] | undefined,
            onlyMainContent: args.onlyMainContent,
          },
        });
        return formatJsonResult(job, job.status === 'failed');
      }
    );
  }

  if (has('browserusable_map')) {
    server.registerTool(
      'browserusable_map',
      {
        title: 'Map Site URLs',
        description:
          'Discover URLs on a site quickly using robots.txt, sitemap.xml (including gzipped indexes), RSS/Atom feeds, and HTML links, optionally ranked by a search term.',
        inputSchema: {
          url: z.string().describe('Seed site URL.'),
          search: z.string().optional().describe('Filter/rank discovered URLs by relevance to this keyword.'),
          limit: z.number().int().min(1).max(5000).optional().describe('Maximum URLs to return. Default: 200.'),
          includeSubdomains: z.boolean().optional(),
          ignoreSitemap: z.boolean().optional(),
          ignoreQueryParameters: z.boolean().optional(),
          sitemapOnly: z.boolean().optional(),
          includePaths: z.array(z.string()).optional(),
          excludePaths: z.array(z.string()).optional(),
          maxDepth: z.number().int().min(0).max(3).optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async (args) => {
        const res = await engine.map(args);
        return formatJsonResult(res, !res.success);
      }
    );
  }

  if (has('browserusable_crawl')) {
    server.registerTool(
      'browserusable_crawl',
      {
        title: 'Crawl Website',
        description:
          'Crawl multiple pages under a website with path/depth/limit bounds and automatic SimHash near-duplicate skipping. Set waitForCompletion=false to return the job ID immediately.',
        inputSchema: {
          url: z.string().describe('Starting URL to crawl.'),
          limit: z.number().int().min(1).max(500).optional().describe('Max pages to crawl. Default: 10.'),
          maxDiscoveryDepth: z.number().int().min(0).max(10).optional().describe('Max link depth from seed URL.'),
          includePaths: z.array(z.string()).optional(),
          excludePaths: z.array(z.string()).optional(),
          allowExternalLinks: z.boolean().optional(),
          allowSubdomains: z.boolean().optional(),
          crawlEntireDomain: z.boolean().optional(),
          ignoreSitemap: z.boolean().optional(),
          deduplicateSimilarURLs: z.boolean().optional(),
          concurrency: z.number().int().min(1).max(12).optional(),
          formats: z.array(OUTPUT_FORMATS).optional(),
          onlyMainContent: z.boolean().optional(),
          waitForCompletion: z.boolean().optional().describe('Poll until finished (default: true).'),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async (args) => {
        const crawlOpts = {
          url: args.url,
          limit: args.limit ?? 10,
          maxDiscoveryDepth: args.maxDiscoveryDepth,
          includePaths: args.includePaths,
          excludePaths: args.excludePaths,
          allowExternalLinks: args.allowExternalLinks,
          allowSubdomains: args.allowSubdomains,
          crawlEntireDomain: args.crawlEntireDomain,
          ignoreSitemap: args.ignoreSitemap,
          deduplicateSimilarURLs: args.deduplicateSimilarURLs,
          concurrency: args.concurrency,
          scrapeOptions: {
            formats: (args.formats as OutputFormat[] | undefined) ?? ['markdown'],
            onlyMainContent: args.onlyMainContent,
          },
        };
        const job =
          args.waitForCompletion === false
            ? await engine.startCrawl(crawlOpts)
            : await engine.crawl(crawlOpts, 90_000);
        return formatJsonResult(job, job.status === 'failed');
      }
    );
  }

  if (has('browserusable_crawl_status')) {
    server.registerTool(
      'browserusable_crawl_status',
      {
        title: 'Check Crawl Status',
        description: 'Get progress, errors, and collected pages for a crawl job by ID.',
        inputSchema: { id: z.string().describe('Crawl job ID.') },
        annotations: { readOnlyHint: true },
      },
      async ({ id }) => {
        const job = engine.getCrawlJob(id);
        if (!job) return formatJsonResult({ success: false, error: `Crawl job not found: ${id}` }, true);
        return formatJsonResult(job);
      }
    );
  }

  if (has('browserusable_crawl_cancel')) {
    server.registerTool(
      'browserusable_crawl_cancel',
      {
        title: 'Cancel Crawl',
        description: 'Cancel an active crawl job by ID.',
        inputSchema: { id: z.string() },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      async ({ id }) => {
        const ok = engine.cancelCrawl(id);
        return formatJsonResult({ success: ok, id }, !ok);
      }
    );
  }

  if (has('browserusable_parse')) {
    server.registerTool(
      'browserusable_parse',
      {
        title: 'Parse Document',
        description: 'Parse PDF, DOCX, CSV, TSV, JSON, XML, RSS, Atom, HTML, Markdown, or plain text from a URL, base64 payload, or local file path.',
        inputSchema: {
          url: z.string().optional().describe('Document URL to fetch and parse.'),
          filePath: z.string().optional().describe('Local file path inside allowed root.'),
          contentBase64: z.string().optional().describe('Base64-encoded document content.'),
          filename: z.string().optional().describe('Filename hint (e.g. report.pdf).'),
          mimeType: z.string().optional(),
          maxPages: z.number().int().min(1).max(200).optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async (args) => {
        const res = await engine.parse(args);
        return formatJsonResult(res, !res.success);
      }
    );
  }

  if (has('browserusable_extract')) {
    server.registerTool(
      'browserusable_extract',
      {
        title: 'Extract Structured Data',
        description: 'Extract structured JSON matching a schema from one or more URLs. Uses free local heuristics (JSON-LD/tables/meta/labels) and auto-upgrades to Ollama/OpenAI/Anthropic when configured.',
        inputSchema: {
          urls: z.array(z.string()).min(1).max(8),
          schema: z.record(z.unknown()).optional().describe('JSON Schema describing desired output.'),
          prompt: z.string().optional(),
          enableWebSearch: z.boolean().optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async (args) => {
        const res = await engine.extract(args);
        return formatJsonResult(res, !res.success);
      }
    );
  }

  // ---------------- SEARCH TOOLS ----------------
  if (has('browserusable_search')) {
    server.registerTool(
      'browserusable_search',
      {
        title: 'Search Web',
        description: 'Search the web using free multi-provider fusion (DuckDuckGo, Wikipedia, HN Algolia, GitHub, plus optional SearXNG/Brave/Serper/Tavily). Optionally scrape full Markdown for results.',
        inputSchema: {
          query: z.string().min(1).describe('Search query.'),
          limit: z.number().int().min(1).max(30).optional().describe('Max results. Default: 10.'),
          categories: z.array(SEARCH_CATEGORIES).optional(),
          lang: z.string().optional(),
          country: z.string().optional(),
          scrapeOptions: z
            .object({
              formats: z.array(OUTPUT_FORMATS).optional(),
              onlyMainContent: z.boolean().optional(),
            })
            .optional()
            .describe('When set, also scrapes each search result page.'),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async (args) => {
        const res = await engine.search({
          ...args,
          categories: args.categories as SearchCategory[] | undefined,
          scrapeOptions: args.scrapeOptions
            ? {
                formats: args.scrapeOptions.formats as OutputFormat[] | undefined,
                onlyMainContent: args.scrapeOptions.onlyMainContent,
              }
            : undefined,
        });
        return formatJsonResult(res);
      }
    );
  }

  if (has('browserusable_dev_search')) {
    server.registerTool(
      'browserusable_dev_search',
      {
        title: 'Developer Search',
        description: 'Search GitHub repositories, issues/PRs, npm packages, Stack Overflow, and Hacker News (free, no API key).',
        inputSchema: {
          query: z.string().min(1),
          limit: z.number().int().min(1).max(30).optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async ({ query, limit }) => formatJsonResult(await engine.developerSearch(query, limit))
    );
  }

  if (has('browserusable_gov_search')) {
    server.registerTool(
      'browserusable_gov_search',
      {
        title: 'Government Index Search',
        description: 'Search official US Federal Register rules, notices, and regulatory documents (free, no API key).',
        inputSchema: {
          query: z.string().min(1),
          limit: z.number().int().min(1).max(20).optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async ({ query, limit }) => formatJsonResult(await engine.govSearch(query, limit))
    );
  }

  // ---------------- RESEARCH TOOLS ----------------
  if (has('browserusable_papers_search')) {
    server.registerTool(
      'browserusable_papers_search',
      {
        title: 'Search Research Papers',
        description: 'Search scientific papers across OpenAlex and arXiv (free, no API key).',
        inputSchema: {
          query: z.string().min(1),
          limit: z.number().int().min(1).max(25).optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async ({ query, limit }) => formatJsonResult(await engine.researchSearchPapers(query, limit))
    );
  }

  if (has('browserusable_paper_inspect')) {
    server.registerTool(
      'browserusable_paper_inspect',
      {
        title: 'Inspect Paper',
        description: 'Inspect metadata, authors, abstract, venue, citations, and open-access PDF URL for a paper by DOI, arXiv ID, OpenAlex ID, or title.',
        inputSchema: { identifier: z.string().min(1) },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async ({ identifier }) => {
        const res = await engine.researchInspectPaper(identifier);
        return formatJsonResult(res, !res.success);
      }
    );
  }

  if (has('browserusable_paper_read')) {
    server.registerTool(
      'browserusable_paper_read',
      {
        title: 'Read Paper',
        description: 'Read a scientific paper as Markdown (parses open-access PDF when available, otherwise formats metadata + abstract).',
        inputSchema: { identifier: z.string().min(1) },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async ({ identifier }) => {
        const res = await engine.researchReadPaper(identifier);
        return formatJsonResult(res, !res.success);
      }
    );
  }

  if (has('browserusable_paper_related')) {
    server.registerTool(
      'browserusable_paper_related',
      {
        title: 'Find Related Papers',
        description: 'Discover related scientific papers based on an existing paper identifier.',
        inputSchema: {
          identifier: z.string().min(1),
          limit: z.number().int().min(1).max(20).optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async ({ identifier, limit }) => {
        const res = await engine.researchRelatedPapers(identifier, limit);
        return formatJsonResult(res, !res.success);
      }
    );
  }

  if (has('browserusable_protein_lookup')) {
    server.registerTool(
      'browserusable_protein_lookup',
      {
        title: 'Lookup Protein (UniProtKB)',
        description: 'Look up a protein in UniProtKB for curated function, subcellular location, GO terms, evidence codes, and literature references.',
        inputSchema: { query: z.string().min(1) },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async ({ query }) => {
        const res = await engine.researchLookupProtein(query);
        return formatJsonResult(res, !res.success);
      }
    );
  }

  // ---------------- INTERACT TOOLS ----------------
  if (has('browserusable_session')) {
    server.registerTool(
      'browserusable_session',
      {
        title: 'Interact with Page',
        description:
          'Start or continue a stateful multi-tab interactive session on a web page. Supports indexed [N] click/fill/submit actions, domain allow/prohibit guardrails, domain-scoped secrets with automatic <secret:name> redaction, named persistent cookie profiles, stateDiff summaries, and replayable actionLog.',
        inputSchema: {
          url: z.string().optional().describe('URL to start a new interactive session or open in a new tab.'),
          sessionId: z.string().optional().describe('Existing session ID to continue.'),
          prompt: z.string().optional().describe('Natural-language action (e.g. "click 3", "fill 2 with hello", "search for TypeScript", "go back").'),
          actions: z.array(SCRAPE_ACTION).optional().describe('Structured actions to execute in order (prefer numeric `index` from axState).'),
          profile: z.string().optional().describe('Named persistent cookie profile to load/save across runs.'),
          allowedDomains: z.array(z.string()).optional().describe('Allow only URLs matching these domains/globs.'),
          prohibitedDomains: z.array(z.string()).optional().describe('Block URLs matching these domains/globs.'),
          secrets: z.record(z.union([z.string(), z.record(z.string())])).optional().describe('Domain-scoped secrets vault, e.g. {"https://*.example.com": {"password": "..."}}. Never echoed in output or logs.'),
          tabAction: z.enum(['list', 'new', 'switch', 'close']).optional().describe('Multi-tab action.'),
          tabId: z.string().optional().describe('Target tab ID for switch/close.'),
          stateFormat: z.enum(['ax', 'markdown', 'both']).optional().describe('Return compact AX state, markdown, or both (default: both).'),
          code: z.string().optional(),
        },
        annotations: { readOnlyHint: false, openWorldHint: true },
      },
      async (args) => {
        const res = await engine.interact(args);
        return formatJsonResult(res, !res.success);
      }
    );
  }

  if (has('browserusable_state')) {
    server.registerTool(
      'browserusable_state',
      {
        title: 'Get Compact Indexed AX State',
        description:
          'Fetch a token-efficient numbered accessibility/interactive element list ([1] link, [2] textbox, [3] button) for a URL or active session.',
        inputSchema: {
          url: z.string().optional().describe('URL to inspect (if starting a fresh read).'),
          sessionId: z.string().optional().describe('Active session ID to inspect.'),
          allowedDomains: z.array(z.string()).optional(),
          prohibitedDomains: z.array(z.string()).optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async (args) => {
        if (args.sessionId) {
          const res = await engine.interact({
            sessionId: args.sessionId,
            stateFormat: 'ax',
            allowedDomains: args.allowedDomains,
            prohibitedDomains: args.prohibitedDomains,
          });
          if (!res.success) return formatJsonResult(res, true);
          return { content: [{ type: 'text' as const, text: res.axState ?? res.output }] };
        }
        if (!args.url) {
          return formatJsonResult({ success: false, error: 'Provide either "url" or "sessionId".' }, true);
        }
        const scraped = await engine.scrape({
          url: args.url,
          formats: ['ax'],
          allowedDomains: args.allowedDomains,
          prohibitedDomains: args.prohibitedDomains,
        });
        if (!scraped.success) return formatJsonResult({ success: false, error: scraped.error }, true);
        return { content: [{ type: 'text' as const, text: scraped.ax ?? '' }] };
      }
    );
  }

  if (has('browserusable_session_close')) {
    server.registerTool(
      'browserusable_session_close',
      {
        title: 'Stop Interact Session',
        description: 'Terminate and remove an interactive session by sessionId.',
        inputSchema: { sessionId: z.string().min(1) },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      async ({ sessionId }) => formatJsonResult({ success: engine.stopInteract(sessionId), sessionId })
    );
  }

  // ---------------- AGENT TOOLS ----------------
  if (has('browserusable_agent')) {
    server.registerTool(
      'browserusable_agent',
      {
        title: 'Run Research Agent',
        description: 'Autonomous multi-step web research agent. Plans queries, searches free providers, scrapes top pages, and returns cited findings + optional structured JSON.',
        inputSchema: {
          prompt: z.string().min(1),
          urls: z.array(z.string()).optional().describe('Optional seed URLs.'),
          schema: z.record(z.unknown()).optional(),
          maxPages: z.number().int().min(1).max(12).optional(),
          effort: z.enum(['low', 'medium', 'high']).optional(),
          waitForCompletion: z.boolean().optional().describe('Default: true.'),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async (args) => {
        const job =
          args.waitForCompletion === false
            ? await engine.startAgent(args)
            : await engine.runAgent(args, 90_000);
        return formatJsonResult(job, job.status === 'failed');
      }
    );
  }

  if (has('browserusable_agent_status')) {
    server.registerTool(
      'browserusable_agent_status',
      {
        title: 'Check Agent Status',
        description: 'Check progress, step trace, and results of an agent job.',
        inputSchema: { id: z.string().min(1) },
        annotations: { readOnlyHint: true },
      },
      async ({ id }) => {
        const job = engine.getAgentJob(id);
        return job ? formatJsonResult(job) : formatJsonResult({ success: false, error: `Agent job not found: ${id}` }, true);
      }
    );
  }

  // ---------------- MONITOR TOOLS ----------------
  if (has('browserusable_monitor_create')) {
    server.registerTool(
      'browserusable_monitor_create',
      {
        title: 'Create Monitor',
        description: 'Create a recurring page-change monitor with unified diff history and optional webhook alerts.',
        inputSchema: {
          url: z.string().min(1),
          name: z.string().optional(),
          intervalSeconds: z.number().int().min(60).optional().describe('Check interval in seconds (min 60, default 3600).'),
          onlyMainContent: z.boolean().optional(),
          selector: z.string().optional().describe('Optional CSS selector to monitor exclusively.'),
          webhook: z.string().optional(),
          tags: z.array(z.string()).optional(),
        },
        annotations: { readOnlyHint: false },
      },
      async (args) => formatJsonResult(engine.createMonitor(args))
    );
  }

  if (has('browserusable_monitor_list')) {
    server.registerTool(
      'browserusable_monitor_list',
      {
        title: 'List Monitors',
        description: 'List all configured page-change monitors.',
        inputSchema: {},
        annotations: { readOnlyHint: true },
      },
      async () => formatJsonResult({ monitors: engine.listMonitors() })
    );
  }

  if (has('browserusable_monitor_get')) {
    server.registerTool(
      'browserusable_monitor_get',
      {
        title: 'Get Monitor',
        description: 'Get details of one monitor by ID.',
        inputSchema: { id: z.string().min(1) },
        annotations: { readOnlyHint: true },
      },
      async ({ id }) => {
        const m = engine.getMonitor(id);
        return m ? formatJsonResult(m) : formatJsonResult({ error: `Monitor not found: ${id}` }, true);
      }
    );
  }

  if (has('browserusable_monitor_update')) {
    server.registerTool(
      'browserusable_monitor_update',
      {
        title: 'Update Monitor',
        description: 'Update a monitor configuration.',
        inputSchema: {
          id: z.string().min(1),
          name: z.string().optional(),
          url: z.string().optional(),
          intervalSeconds: z.number().int().min(60).optional(),
          enabled: z.boolean().optional(),
          onlyMainContent: z.boolean().optional(),
          selector: z.string().optional(),
          webhook: z.string().optional(),
          tags: z.array(z.string()).optional(),
        },
        annotations: { readOnlyHint: false },
      },
      async ({ id, ...patch }) => {
        const updated = engine.updateMonitor(id, patch);
        return updated ? formatJsonResult(updated) : formatJsonResult({ error: `Monitor not found: ${id}` }, true);
      }
    );
  }

  if (has('browserusable_monitor_delete')) {
    server.registerTool(
      'browserusable_monitor_delete',
      {
        title: 'Delete Monitor',
        description: 'Delete a monitor and all stored check snapshots.',
        inputSchema: { id: z.string().min(1) },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      async ({ id }) => formatJsonResult({ success: engine.deleteMonitor(id), id })
    );
  }

  if (has('browserusable_monitor_run')) {
    server.registerTool(
      'browserusable_monitor_run',
      {
        title: 'Run Monitor Check Now',
        description: 'Fetch the monitored URL immediately and compute unified diff vs previous snapshot.',
        inputSchema: { id: z.string().min(1) },
        annotations: { readOnlyHint: false, openWorldHint: true },
      },
      async ({ id }) => {
        try {
          return formatJsonResult(await engine.runMonitor(id));
        } catch (err) {
          return formatJsonResult({ success: false, error: (err as Error).message }, true);
        }
      }
    );
  }

  if (has('browserusable_monitor_checks')) {
    server.registerTool(
      'browserusable_monitor_checks',
      {
        title: 'List Monitor Checks',
        description: 'List historical checks for a monitor.',
        inputSchema: { id: z.string().min(1), limit: z.number().int().min(1).max(200).optional() },
        annotations: { readOnlyHint: true },
      },
      async ({ id, limit }) => formatJsonResult({ checks: engine.listMonitorChecks(id, limit) })
    );
  }

  if (has('browserusable_monitor_check')) {
    server.registerTool(
      'browserusable_monitor_check',
      {
        title: 'Get Monitor Check',
        description: 'Get a single monitor check record including its unified diff.',
        inputSchema: { monitorId: z.string().min(1), checkId: z.string().min(1) },
        annotations: { readOnlyHint: true },
      },
      async ({ monitorId, checkId }) => {
        const check = engine.getMonitorCheck(monitorId, checkId);
        return check ? formatJsonResult(check) : formatJsonResult({ error: 'Check not found' }, true);
      }
    );
  }

  // ---------------- META / USAGE / SKILLS / FEEDBACK ----------------
  if (has('browserusable_usage')) {
    server.registerTool(
      'browserusable_usage',
      {
        title: 'Usage & Token Savings',
        description: 'Get local usage telemetry: unlimited local usage ($0 spent), cache hit rate, estimated LLM tokens saved, and estimated cloud cost saved.',
        inputSchema: { days: z.number().int().min(1).max(365).optional() },
        annotations: { readOnlyHint: true },
      },
      async ({ days }) => formatJsonResult(engine.getUsageSummary(days ?? 30))
    );
  }

  if (has('browserusable_skill_save')) {
    server.registerTool(
      'browserusable_skill_save',
      {
        title: 'Save Reusable Skill',
        description: 'Persist a reusable scraping/research workflow skill locally.',
        inputSchema: {
          name: z.string().min(1),
          description: z.string().min(1),
          content: z.string().min(1),
          domain: z.string().optional(),
          tags: z.array(z.string()).optional(),
        },
        annotations: { readOnlyHint: false },
      },
      async (args) => formatJsonResult(engine.saveSkill(args))
    );
  }

  if (has('browserusable_skill_list')) {
    server.registerTool(
      'browserusable_skill_list',
      {
        title: 'List Saved Skills',
        description: 'List all reusable skills saved locally.',
        inputSchema: {},
        annotations: { readOnlyHint: true },
      },
      async () => formatJsonResult({ skills: engine.listSkills() })
    );
  }

  if (has('browserusable_search_feedback')) {
    server.registerTool(
      'browserusable_search_feedback',
      {
        title: 'Search Feedback',
        description: 'Log local feedback on search quality for diagnostics.',
        inputSchema: {
          query: z.string(),
          rating: z.number().int().min(1).max(5).optional(),
          note: z.string().optional(),
        },
        annotations: { readOnlyHint: false },
      },
      async (args) => formatJsonResult(engine.recordFeedback('search', args))
    );
  }

  if (has('browserusable_feedback')) {
    server.registerTool(
      'browserusable_feedback',
      {
        title: 'General Feedback',
        description: 'Log local diagnostic feedback.',
        inputSchema: {
          tool: z.string().optional(),
          message: z.string(),
          rating: z.number().int().min(1).max(5).optional(),
        },
        annotations: { readOnlyHint: false },
      },
      async (args) => formatJsonResult(engine.recordFeedback('general', args))
    );
  }

  // ---------------- MCP RESOURCES ----------------
  server.registerResource(
    'usage',
    'browserusable://usage',
    { title: 'Usage & Token Savings', mimeType: 'application/json' },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(engine.getUsageSummary(30), null, 2) }],
    })
  );

  server.registerResource(
    'monitors',
    'browserusable://monitors',
    { title: 'Active Monitors', mimeType: 'application/json' },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(engine.listMonitors(), null, 2) }],
    })
  );

  server.registerResource(
    'doctor',
    'browserusable://doctor',
    { title: 'System Diagnostics', mimeType: 'application/json' },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(await engine.doctor(), null, 2) }],
    })
  );

  // ---------------- MCP PROMPTS ----------------
  server.registerPrompt(
    'research-topic',
    {
      title: 'Research a Topic',
      description: 'Run a thorough multi-source web + paper research workflow.',
      argsSchema: { topic: z.string() },
    },
    ({ topic }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Research "${topic}" using browserusable_search, browserusable_papers_search (if technical/scientific), and browserusable_scrape on the top 3 authoritative sources. Synthesize a concise brief with inline URL citations.`,
          },
        },
      ],
    })
  );

  server.registerPrompt(
    'audit-site',
    {
      title: 'Audit a Website',
      description: 'Map a site, inspect key pages, and summarize structure and branding.',
      argsSchema: { url: z.string() },
    },
    ({ url }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Use browserusable_map on ${url} to discover site structure, then browserusable_scrape the homepage with formats ["markdown", "branding", "metadata", "links"]. Report architecture, brand colors/fonts, key sections, and potential SEO/content improvements.`,
          },
        },
      ],
    })
  );

  return server;
}
