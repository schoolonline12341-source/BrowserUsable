import { VERSION } from '@browserusable/core';

export function buildOpenApiSpec() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'BrowserUsable API',
      version: VERSION,
      description:
        'Independent, free, zero-API-key, local-first API for web scraping, multi-source search, crawling, document parsing, structured extraction, autonomous research, multi-tab browser sessions, persistent cookie profiles, and page-change monitoring.',
      license: { name: 'MIT' },
    },
    servers: [{ url: '/' }],
    paths: {
      '/health': { get: { summary: 'Health check', responses: { '200': { description: 'OK' } } } },
      '/api/v1/health': { get: { summary: 'Health check', responses: { '200': { description: 'OK' } } } },
      '/api/v1/scrape': {
        post: {
          summary:
            'Scrape a single URL into Markdown, AX tree, HTML, links, images, metadata, branding, summary, or JSON',
          responses: { '200': { description: 'Scrape result' } },
        },
      },
      '/api/v1/batch': {
        post: {
          summary: 'Start a concurrent batch scrape job',
          responses: { '200': { description: 'Batch job ID' } },
        },
      },
      '/api/v1/batch/{id}': {
        get: {
          summary: 'Get batch job status and results',
          responses: { '200': { description: 'Batch job status' } },
        },
        delete: { summary: 'Cancel batch job', responses: { '200': { description: 'Cancelled' } } },
      },
      '/api/v1/map': {
        post: {
          summary: 'Discover URLs via /llms.txt, robots.txt, sitemap.xml, feeds, and HTML links',
          responses: { '200': { description: 'Mapped URLs' } },
        },
      },
      '/api/v1/crawl': {
        post: {
          summary: 'Start an async site crawl job',
          responses: { '200': { description: 'Crawl job ID' } },
        },
      },
      '/api/v1/crawl/active': {
        get: { summary: 'List active crawl jobs', responses: { '200': { description: 'Active crawls' } } },
      },
      '/api/v1/crawl/{id}': {
        get: {
          summary: 'Get crawl job status and scraped pages',
          responses: { '200': { description: 'Crawl status' } },
        },
        delete: { summary: 'Cancel crawl job', responses: { '200': { description: 'Cancelled' } } },
      },
      '/api/v1/crawl/{id}/stream': {
        get: {
          summary: 'Stream live crawl progress via SSE',
          responses: { '200': { description: 'text/event-stream' } },
        },
      },
      '/api/v1/search': {
        post: {
          summary: 'Multi-provider free web search with optional scraping',
          responses: { '200': { description: 'Ranked search results' } },
        },
      },
      '/api/v1/parse': {
        post: {
          summary:
            'Parse PDF, DOCX, CSV, TSV, JSON, XML/RSS/Atom, HTML, Markdown, or text (JSON or multipart upload)',
          responses: { '200': { description: 'Parsed document' } },
        },
      },
      '/api/v1/extract': {
        post: {
          summary: 'Extract structured JSON matching a schema from URLs',
          responses: { '200': { description: 'Extracted data' } },
        },
      },
      '/api/v1/agent': {
        post: {
          summary: 'Start an autonomous multi-step research agent job',
          responses: { '200': { description: 'Agent job' } },
        },
      },
      '/api/v1/agent/{id}': {
        get: {
          summary: 'Get agent job status, step trace, and results',
          responses: { '200': { description: 'Agent job status' } },
        },
      },
      '/api/v1/session': {
        post: {
          summary:
            'Start or continue a multi-tab interactive session (indexed AX tree, domain guardrails, scoped secrets, persistent cookie profiles)',
          responses: { '200': { description: 'Session state and output' } },
        },
      },
      '/api/v1/session/{sessionId}': {
        get: { summary: 'Get session state', responses: { '200': { description: 'Session state' } } },
        post: { summary: 'Continue a session', responses: { '200': { description: 'Session output' } } },
        delete: { summary: 'Close session', responses: { '200': { description: 'Closed' } } },
      },
      '/api/v1/profiles': {
        get: {
          summary: 'List saved persistent cookie profiles',
          responses: { '200': { description: 'Profiles list' } },
        },
      },
      '/api/v1/profiles/{name}': {
        delete: {
          summary: 'Delete a saved cookie profile',
          responses: { '200': { description: 'Deleted' } },
        },
      },
      '/api/v1/sources/developer': {
        post: {
          summary: 'Free developer search (GitHub, npm, Stack Overflow, HN)',
          responses: { '200': { description: 'Results' } },
        },
      },
      '/api/v1/sources/gov': {
        post: {
          summary: 'Free US Federal Register regulatory search',
          responses: { '200': { description: 'Results' } },
        },
      },
      '/api/v1/sources/papers': {
        post: {
          summary: 'Free OpenAlex + arXiv paper search',
          responses: { '200': { description: 'Papers' } },
        },
      },
      '/api/v1/sources/paper': {
        post: {
          summary: 'Inspect paper metadata by DOI/arXiv/OpenAlex ID',
          responses: { '200': { description: 'Paper metadata' } },
        },
      },
      '/api/v1/sources/paper/read': {
        post: {
          summary: 'Read open-access paper PDF/abstract as Markdown',
          responses: { '200': { description: 'Paper markdown' } },
        },
      },
      '/api/v1/sources/paper/related': {
        post: {
          summary: 'Find related research papers',
          responses: { '200': { description: 'Related papers' } },
        },
      },
      '/api/v1/sources/protein': {
        post: {
          summary: 'Free UniProtKB protein lookup',
          responses: { '200': { description: 'Protein info' } },
        },
      },
      '/api/v1/monitors': {
        get: { summary: 'List page-change monitors', responses: { '200': { description: 'Monitors' } } },
        post: { summary: 'Create a monitor', responses: { '200': { description: 'Monitor' } } },
      },
      '/api/v1/monitors/{id}/run': {
        post: {
          summary: 'Run a monitor check and compute unified diff',
          responses: { '200': { description: 'Check result' } },
        },
      },
      '/api/v1/usage': {
        get: {
          summary: 'Local free usage, cache hit rate & token savings telemetry',
          responses: { '200': { description: 'Usage summary' } },
        },
      },
      '/api/v1/jobs': {
        get: {
          summary: 'List recent crawl, batch, and agent jobs',
          responses: { '200': { description: 'Jobs list' } },
        },
      },
      '/api/v1/cache': {
        get: { summary: 'Cache stats', responses: { '200': { description: 'Cache stats' } } },
        delete: { summary: 'Clear cache', responses: { '200': { description: 'Cleared' } } },
      },
      '/api/v1/doctor': {
        get: {
          summary: 'System capabilities and configuration diagnostics',
          responses: { '200': { description: 'Doctor report' } },
        },
      },
      '/api/v1/mcp-tools': {
        get: { summary: 'List all 34 MCP tools', responses: { '200': { description: 'Tool catalog' } } },
      },
      '/mcp': {
        post: {
          summary: 'Embedded MCP Streamable HTTP endpoint (34 browserusable_* tools)',
          responses: { '200': { description: 'MCP JSON-RPC response' } },
        },
      },
      '/sse': {
        get: {
          summary: 'Embedded MCP SSE transport endpoint',
          responses: { '200': { description: 'text/event-stream' } },
        },
      },
    },
  };
}
