#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { BrowserUsableEngine, VERSION, type OutputFormat, type SearchCategory } from '@browserusable/core';
import { startApiServer } from '@browserusable/api';
import { runMcpServer, type McpProfile } from '@browserusable/mcp';

const program = new Command();

program
  .name('browserusable')
  .description(
    'Independent, free, zero-API-key, local-first web scraping, search, extraction, monitoring, and multi-tab browser workbench.'
  )
  .version(VERSION);

async function makeEngine(
  opts: { allowPrivate?: boolean; noRobots?: boolean; allowLocalFiles?: boolean } = {}
) {
  return BrowserUsableEngine.create({
    enableScheduler: false,
    ...(opts.allowPrivate ? { allowPrivateNetwork: true } : {}),
    ...(opts.noRobots ? { respectRobotsTxt: false } : {}),
    ...(opts.allowLocalFiles ? { allowLocalFileParse: true } : {}),
  });
}

program
  .command('scrape <url>')
  .description('Scrape a URL to clean Markdown, AX tree, HTML, links, metadata, branding, summary, or JSON.')
  .option('-f, --format <formats>', 'Comma-separated formats (e.g. markdown,ax,links)', 'markdown')
  .option('--full-page', 'Disable main-content extraction (include nav/footer)')
  .option('--frontmatter', 'Include YAML frontmatter')
  .option('--no-cache', 'Bypass cache')
  .option('--schema <fileOrJson>', 'JSON Schema file or inline JSON for structured extraction')
  .option('--prompt <text>', 'Extraction prompt')
  .option('--allow-domains <patterns>', 'Comma-separated domain allowlist (e.g. github.com,*.docs.rs)')
  .option('--block-domains <patterns>', 'Comma-separated domain blocklist')
  .option('--allow-private', 'Allow localhost / private network URLs')
  .option('--no-robots', 'Ignore robots.txt')
  .option('-o, --output <file>', 'Write output to file')
  .option('--json', 'Output full JSON document')
  .action(async (url, opts) => {
    const engine = await makeEngine(opts);
    try {
      const formats = String(opts.format)
        .split(',')
        .map((s) => s.trim()) as OutputFormat[];
      let schema: Record<string, unknown> | undefined;
      if (opts.schema) {
        const raw = fs.existsSync(opts.schema) ? fs.readFileSync(opts.schema, 'utf8') : opts.schema;
        schema = JSON.parse(raw);
        if (!formats.includes('json')) formats.push('json');
      }
      const res = await engine.scrape({
        url,
        formats,
        onlyMainContent: !opts.fullPage,
        includeFrontmatter: Boolean(opts.frontmatter),
        maxAge: opts.cache === false ? 0 : undefined,
        schema,
        prompt: opts.prompt,
        allowedDomains: opts.allowDomains
          ? String(opts.allowDomains)
              .split(',')
              .map((s) => s.trim())
          : undefined,
        prohibitedDomains: opts.blockDomains
          ? String(opts.blockDomains)
              .split(',')
              .map((s) => s.trim())
          : undefined,
      });
      const out =
        opts.json || formats.length > 1 || (formats[0] !== 'markdown' && formats[0] !== 'ax')
          ? JSON.stringify(res, null, 2)
          : formats[0] === 'ax'
            ? (res.ax ?? '')
            : (res.markdown ?? '');
      if (opts.output) {
        fs.writeFileSync(opts.output, out, 'utf8');
        console.error(`Saved to ${opts.output} (saved ${res.metadata.tokenSavingsPercent}% tokens)`);
      } else {
        console.log(out);
      }
      if (!res.success) process.exitCode = 1;
    } finally {
      engine.close();
    }
  });

program
  .command('map <url>')
  .description('Discover URLs on a website via sitemap.xml, robots.txt, feeds, and HTML links.')
  .option('-s, --search <query>', 'Rank URLs by keyword relevance')
  .option('-l, --limit <n>', 'Max URLs', '100')
  .option('--sitemap-only', 'Only read sitemaps')
  .option('--allow-private', 'Allow localhost / private network URLs')
  .option('--json', 'Print full JSON')
  .action(async (url, opts) => {
    const engine = await makeEngine(opts);
    try {
      const res = await engine.map({
        url,
        search: opts.search,
        limit: Number.parseInt(opts.limit, 10),
        sitemapOnly: Boolean(opts.sitemapOnly),
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        for (const l of res.links) console.log(l.url);
        console.error(
          `Mapped ${res.total} URL(s) in ${res.durationMs}ms (sitemap:${res.sources.sitemap}, feed:${res.sources.feed}, html:${res.sources.html}, llms.txt:${res.sources.llmsTxt ?? 0})`
        );
      }
    } finally {
      engine.close();
    }
  });

program
  .command('crawl <url>')
  .description('Crawl a website and save clean Markdown files or JSON.')
  .option('-l, --limit <n>', 'Max pages', '20')
  .option('-d, --depth <n>', 'Max discovery depth', '3')
  .option('--include <patterns...>', 'Include path globs/regexes')
  .option('--exclude <patterns...>', 'Exclude path globs/regexes')
  .option('--entire-domain', 'Crawl entire domain, not just starting path')
  .option('-o, --out <dir>', 'Save one markdown file per page into directory')
  .option('--allow-private', 'Allow localhost / private network URLs')
  .action(async (url, opts) => {
    const engine = await makeEngine(opts);
    try {
      const job = await engine.crawl({
        url,
        limit: Number.parseInt(opts.limit, 10),
        maxDiscoveryDepth: Number.parseInt(opts.depth, 10),
        includePaths: opts.include,
        excludePaths: opts.exclude,
        crawlEntireDomain: Boolean(opts.entireDomain),
      });
      if (opts.out) {
        fs.mkdirSync(opts.out, { recursive: true });
        job.data.forEach((doc, idx) => {
          const slug = doc.metadata.url
            .replace(/^https?:\/\//, '')
            .replace(/[^a-zA-Z0-9]+/g, '_')
            .replace(/^_|_$/g, '')
            .slice(0, 80);
          fs.writeFileSync(
            path.join(opts.out, `${String(idx + 1).padStart(3, '0')}-${slug || 'page'}.md`),
            doc.markdown ?? '',
            'utf8'
          );
        });
        console.error(
          `Crawl ${job.status}: saved ${job.completed} page(s) to ${opts.out} (${job.skipped} near-duplicates skipped, ${job.errors.length} error(s))`
        );
      } else {
        console.log(JSON.stringify(job, null, 2));
      }
    } finally {
      engine.close();
    }
  });

program
  .command('batch <urls...>')
  .description('Scrape multiple URLs concurrently.')
  .option('-c, --concurrency <n>', 'Concurrency', '6')
  .option('--allow-private', 'Allow localhost / private network URLs')
  .action(async (urls, opts) => {
    const engine = await makeEngine(opts);
    try {
      const job = await engine.batchScrape({
        urls,
        concurrency: Number.parseInt(opts.concurrency, 10),
        ignoreInvalidURLs: true,
      });
      console.log(JSON.stringify(job, null, 2));
    } finally {
      engine.close();
    }
  });

program
  .command('search <query>')
  .description('Search the web using free multi-provider fusion.')
  .option('-l, --limit <n>', 'Max results', '10')
  .option('--category <cat>', 'Category: web|news|github|research|gov|pdf|docs')
  .option('--scrape', 'Also scrape full Markdown of each result')
  .option('--json', 'Output JSON')
  .action(async (query, opts) => {
    const engine = await makeEngine();
    try {
      const res = await engine.search({
        query,
        limit: Number.parseInt(opts.limit, 10),
        categories: opts.category ? [opts.category as SearchCategory] : undefined,
        scrapeOptions: opts.scrape ? { formats: ['markdown'] } : undefined,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        res.data.web.forEach((r, i) => {
          console.log(`${i + 1}. ${r.title}\n   ${r.url} [${r.providers.join(', ')}]\n   ${r.description}\n`);
        });
      }
    } finally {
      engine.close();
    }
  });

program
  .command('parse <target>')
  .description('Parse PDF, DOCX, CSV, TSV, JSON, XML/RSS/Atom, HTML, Markdown, or text (URL or local file).')
  .option('--json', 'Output full JSON')
  .action(async (target, opts) => {
    const engine = await makeEngine({ allowLocalFiles: true });
    try {
      const isUrl = /^https?:\/\//i.test(target);
      const res = await engine.parse(isUrl ? { url: target } : { filePath: target });
      console.log(opts.json ? JSON.stringify(res, null, 2) : res.markdown);
      if (!res.success) process.exitCode = 1;
    } finally {
      engine.close();
    }
  });

program
  .command('extract <url>')
  .description('Extract structured JSON from a URL using a JSON Schema.')
  .option('--schema <fileOrJson>', 'JSON Schema file or inline JSON')
  .option('--prompt <text>', 'Extraction prompt')
  .option('--allow-private', 'Allow localhost / private network URLs')
  .action(async (url, opts) => {
    const engine = await makeEngine(opts);
    try {
      const schema = opts.schema
        ? JSON.parse(fs.existsSync(opts.schema) ? fs.readFileSync(opts.schema, 'utf8') : opts.schema)
        : undefined;
      const res = await engine.extract({ urls: [url], schema, prompt: opts.prompt });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      engine.close();
    }
  });

program
  .command('agent <prompt>')
  .description('Run autonomous multi-step research agent.')
  .option('--max-pages <n>', 'Max pages', '5')
  .option('--effort <level>', 'low|medium|high', 'medium')
  .option('--url <urls...>', 'Seed URLs')
  .option('--allow-private', 'Allow localhost / private network URLs')
  .action(async (prompt, opts) => {
    const engine = await makeEngine(opts);
    try {
      const job = await engine.runAgent({
        prompt,
        urls: opts.url,
        maxPages: Number.parseInt(opts.maxPages, 10),
        effort: opts.effort,
      });
      console.log(JSON.stringify(job, null, 2));
    } finally {
      engine.close();
    }
  });

program
  .command('serve')
  .description(
    'Start the unified BrowserUsable REST API (/api/v1) + Web Playground + embedded MCP HTTP/SSE server.'
  )
  .option('-p, --port <port>', 'Port', '3002')
  .option(
    '-H, --host <host>',
    'Host to bind (use 0.0.0.0 explicitly to expose beyond localhost)',
    '127.0.0.1'
  )
  .option('--profile <profile>', 'MCP profile: full|core|search', 'full')
  .option('--allow-private', 'Allow scraping localhost / private network URLs')
  .action(async (opts) => {
    const port = Number.parseInt(opts.port, 10);
    const { engine } = await startApiServer({
      port,
      host: opts.host,
      mcpProfile: opts.profile as McpProfile,
      engineOverrides: opts.allowPrivate ? { allowPrivateNetwork: true } : undefined,
    });
    const doc = await engine.doctor();
    console.log(`\n  BrowserUsable v${VERSION} — Free & Local-First`);
    console.log(`  Web Playground : http://${opts.host === '0.0.0.0' ? 'localhost' : opts.host}:${port}/`);
    console.log(
      `  REST API (v1)  : http://${opts.host === '0.0.0.0' ? 'localhost' : opts.host}:${port}/api/v1/scrape`
    );
    console.log(
      `  OpenAPI Spec   : http://${opts.host === '0.0.0.0' ? 'localhost' : opts.host}:${port}/api/v1/openapi.json`
    );
    console.log(`  MCP HTTP       : http://${opts.host === '0.0.0.0' ? 'localhost' : opts.host}:${port}/mcp`);
    console.log(`  MCP SSE        : http://${opts.host === '0.0.0.0' ? 'localhost' : opts.host}:${port}/sse`);
    console.log(`  Storage        : ${doc.storage.backend} (${doc.storage.path})`);
    console.log(
      `  Browser        : ${doc.browser.available ? doc.browser.kind : 'Virtual DOM + HTTP Hydration (zero-dep)'}`
    );
    console.log(
      `  LLM Upgrade    : ${doc.llm.configured ? doc.llm.provider : 'none (100% free heuristic mode)'}\n`
    );
  });

program
  .command('mcp')
  .description('Run the standalone BrowserUsable MCP server (stdio, http, or sse).')
  .option('-t, --transport <transport>', 'stdio|http|sse', 'stdio')
  .option('-p, --port <port>', 'Port for http/sse', '3003')
  .option('--profile <profile>', 'full|core|search', 'full')
  .action(async (opts) => {
    await runMcpServer({
      transport: opts.transport,
      port: Number.parseInt(opts.port, 10),
      profile: opts.profile as McpProfile,
    });
  });

program
  .command('init')
  .description(
    'Auto-configure BrowserUsable MCP in Claude Desktop, Cursor, Windsurf, or VS Code (creates .bak backup).'
  )
  .option('--client <client>', 'claude|cursor|windsurf|vscode|all', 'all')
  .action(async (opts) => {
    const home = os.homedir();
    const cliDir = path.dirname(fileURLToPath(import.meta.url));
    const mcpEntryPath = path.resolve(cliDir, '../../mcp/dist/index.js');
    const mcpEntry = {
      command: 'node',
      args: ['--disable-warning=ExperimentalWarning', mcpEntryPath],
    };
    const targets: Array<{ name: string; file: string; key: 'mcpServers' | 'servers' }> = [];
    const want = String(opts.client).toLowerCase();
    if (want === 'all' || want === 'claude') {
      const claudePath =
        process.platform === 'darwin'
          ? path.join(home, 'Library/Application Support/Claude/claude_desktop_config.json')
          : process.platform === 'win32'
            ? path.join(process.env.APPDATA ?? home, 'Claude/claude_desktop_config.json')
            : path.join(home, '.config/Claude/claude_desktop_config.json');
      targets.push({ name: 'Claude Desktop', file: claudePath, key: 'mcpServers' });
    }
    if (want === 'all' || want === 'cursor') {
      targets.push({ name: 'Cursor', file: path.join(home, '.cursor/mcp.json'), key: 'mcpServers' });
    }
    if (want === 'all' || want === 'windsurf') {
      targets.push({
        name: 'Windsurf',
        file: path.join(home, '.codeium/windsurf/mcp_config.json'),
        key: 'mcpServers',
      });
    }
    if (want === 'all' || want === 'vscode') {
      targets.push({
        name: 'VS Code (workspace)',
        file: path.join(process.cwd(), '.vscode/mcp.json'),
        key: 'servers',
      });
    }

    for (const t of targets) {
      fs.mkdirSync(path.dirname(t.file), { recursive: true });
      let cfg: Record<string, Record<string, unknown>> = {};
      if (fs.existsSync(t.file)) {
        fs.copyFileSync(t.file, `${t.file}.bak`);
        try {
          cfg = JSON.parse(fs.readFileSync(t.file, 'utf8'));
        } catch {
          cfg = {};
        }
      }
      if (!cfg[t.key]) cfg[t.key] = {};
      cfg[t.key].browserusable = mcpEntry;
      fs.writeFileSync(t.file, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      console.log(`Configured ${t.name}: ${t.file}`);
    }
  });

program
  .command('usage')
  .description('Display local usage stats, cache hit rate, tokens saved, and $0 cost summary.')
  .option('--days <n>', 'Days window', '30')
  .action(async (opts) => {
    const engine = await makeEngine();
    try {
      console.log(JSON.stringify(engine.getUsageSummary(Number.parseInt(opts.days, 10)), null, 2));
    } finally {
      engine.close();
    }
  });

program
  .command('doctor')
  .description(
    'Check Node version, storage backend, browser auto-detection, LLM config, and search providers.'
  )
  .action(async () => {
    const engine = await makeEngine();
    try {
      console.log(JSON.stringify(await engine.doctor(), null, 2));
    } finally {
      engine.close();
    }
  });

const monitorCmd = program.command('monitor').description('Manage page-change monitors.');
monitorCmd.command('list').action(async () => {
  const engine = await makeEngine();
  try {
    console.log(JSON.stringify(engine.listMonitors(), null, 2));
  } finally {
    engine.close();
  }
});
monitorCmd
  .command('create <url>')
  .option('-n, --name <name>', 'Monitor name')
  .option('-i, --interval <seconds>', 'Check interval seconds', '3600')
  .option('--selector <css>', 'Optional CSS selector')
  .action(async (url, opts) => {
    const engine = await makeEngine();
    try {
      console.log(
        JSON.stringify(
          engine.createMonitor({
            url,
            name: opts.name,
            intervalSeconds: Number.parseInt(opts.interval, 10),
            selector: opts.selector,
          }),
          null,
          2
        )
      );
    } finally {
      engine.close();
    }
  });
monitorCmd.command('run <id>').action(async (id) => {
  const engine = await makeEngine();
  try {
    console.log(JSON.stringify(await engine.runMonitor(id), null, 2));
  } finally {
    engine.close();
  }
});

program.parseAsync(process.argv).catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
