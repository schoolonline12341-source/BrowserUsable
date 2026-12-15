import { VERSION } from '@browserusable/core';

export function buildOpenApiSpec() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'BrowserUsable API',
      version: VERSION,
      description:
        'Free, zero-API-key, local-first recreation of Firecrawl v2 API and Firecrawl MCP Server. Drop-in compatible with Firecrawl SDKs.',
      license: { name: 'MIT' },
    },
    servers: [{ url: '/' }],
    paths: {
      '/health': { get: { summary: 'Health check', responses: { '200': { description: 'OK' } } } },
      '/v2/scrape': { post: { summary: 'Scrape a single URL into Markdown, HTML, links, images, metadata, branding, summary, or JSON', responses: { '200': { description: 'Scrape result' } } } },
      '/v2/batch/scrape': { post: { summary: 'Start a concurrent batch scrape job', responses: { '200': { description: 'Batch job ID' } } } },
      '/v2/batch/scrape/{id}': { get: { summary: 'Get batch scrape job status and results', responses: { '200': { description: 'Batch job status' } } }, delete: { summary: 'Cancel batch job', responses: { '200': { description: 'Cancelled' } } } },
      '/v2/map': { post: { summary: 'Discover URLs via robots.txt, sitemap.xml, feeds, and HTML links', responses: { '200': { description: 'Mapped URLs' } } } },
      '/v2/crawl': { post: { summary: 'Start an async site crawl job', responses: { '200': { description: 'Crawl job ID' } } } },
      '/v2/crawl/{id}': { get: { summary: 'Get crawl job status and scraped pages', responses: { '200': { description: 'Crawl status' } } }, delete: { summary: 'Cancel crawl job', responses: { '200': { description: 'Cancelled' } } } },
      '/v2/crawl/{id}/stream': { get: { summary: 'Stream live crawl progress via SSE', responses: { '200': { description: 'text/event-stream' } } } },
      '/v2/search': { post: { summary: 'Multi-provider free web search with optional scraping', responses: { '200': { description: 'Ranked search results' } } } },
      '/v2/parse': { post: { summary: 'Parse PDF, DOCX, CSV, TSV, JSON, XML/RSS/Atom, HTML, Markdown, or text (JSON or multipart upload)', responses: { '200': { description: 'Parsed document' } } } },
      '/v2/extract': { post: { summary: 'Extract structured JSON matching a schema from URLs', responses: { '200': { description: 'Extracted data' } } } },
      '/v2/agent': { post: { summary: 'Start an autonomous multi-step research agent job', responses: { '200': { description: 'Agent job' } } } },
      '/v2/agent/{id}': { get: { summary: 'Get agent job status, step trace, and results', responses: { '200': { description: 'Agent job status' } } } },
      '/v2/interact': { post: { summary: 'Start or continue an interactive Virtual DOM / Playwright session', responses: { '200': { description: 'Session state and output' } } } },
      '/v2/scrape/{scrapeId}/interact': { post: { summary: 'Continue an interactive session', responses: { '200': { description: 'Session output' } } }, delete: { summary: 'Stop interactive session', responses: { '200': { description: 'Stopped' } } } },
      '/v2/developer/search': { post: { summary: 'Free developer search (GitHub, npm, Stack Overflow, HN)', responses: { '200': { description: 'Results' } } } },
      '/v2/gov/search': { post: { summary: 'Free US Federal Register regulatory search', responses: { '200': { description: 'Results' } } } },
      '/v2/research/search': { post: { summary: 'Free OpenAlex + arXiv paper search', responses: { '200': { description: 'Papers' } } } },
      '/v2/research/protein': { post: { summary: 'Free UniProtKB protein lookup', responses: { '200': { description: 'Protein info' } } } },
      '/v2/monitors': { get: { summary: 'List page-change monitors', responses: { '200': { description: 'Monitors' } } }, post: { summary: 'Create a monitor', responses: { '200': { description: 'Monitor' } } } },
      '/v2/monitors/{id}/run': { post: { summary: 'Run a monitor check and compute unified diff', responses: { '200': { description: 'Check result' } } } },
      '/v2/team/credit-usage': { get: { summary: 'Local free usage & token savings telemetry', responses: { '200': { description: 'Usage summary' } } } },
      '/v2/doctor': { get: { summary: 'System capabilities and configuration diagnostics', responses: { '200': { description: 'Doctor report' } } } },
      '/mcp': { post: { summary: 'Embedded MCP Streamable HTTP endpoint (same tools as stdio server)', responses: { '200': { description: 'MCP JSON-RPC response' } } } },
      '/sse': { get: { summary: 'Embedded MCP SSE transport endpoint', responses: { '200': { description: 'text/event-stream' } } } },
    },
  };
}
