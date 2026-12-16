import crypto from 'node:crypto';
import { AgentService } from './agent.js';
import { BatchScrapeService } from './batch.js';
import { detectBrowser } from './browser.js';
import { resolveConfig, VERSION } from './config.js';
import { CrawlerService } from './crawl.js';
import { extractStructuredData } from './extract.js';
import { SmartFetcher } from './fetcher.js';
import { InteractService } from './interact.js';
import { getLlmStatus } from './llm.js';
import { MapperService } from './map.js';
import { MonitorService } from './monitor.js';
import { DocumentParserService } from './parse.js';
import { RobotsCache } from './robots.js';
import { ScraperService } from './scrape.js';
import { SearchService } from './search.js';
import { redactUrlSecrets } from './security.js';
import { SpecializedSourcesService } from './sources.js';
import { BrowserUsableStore } from './store.js';
import type {
  AgentJob,
  AgentOptions,
  BatchScrapeJob,
  BatchScrapeOptions,
  BrowserProfile,
  BrowserUsableConfig,
  CrawlJob,
  CrawlOptions,
  DeveloperSearchResult,
  DoctorReport,
  ExtractOptions,
  ExtractResult,
  GovSearchResult,
  InteractRequest,
  InteractResult,
  MapOptions,
  MapResult,
  Monitor,
  MonitorCheck,
  ParseOptions,
  ParseResult,
  ProteinInfo,
  ResearchPaper,
  SavedSkill,
  ScrapeOptions,
  ScrapeResult,
  SearchOptions,
  SearchResponse,
  UsageSummary,
} from './types.js';

export class BrowserUsableEngine {
  public readonly config: BrowserUsableConfig;
  public readonly store: BrowserUsableStore;
  public readonly fetcher: SmartFetcher;
  public readonly robots: RobotsCache;
  public readonly scraper: ScraperService;
  public readonly mapper: MapperService;
  public readonly crawler: CrawlerService;
  public readonly batcher: BatchScrapeService;
  public readonly searcher: SearchService;
  public readonly parser: DocumentParserService;
  public readonly sources: SpecializedSourcesService;
  public readonly interactor: InteractService;
  public readonly monitors: MonitorService;
  public readonly agentService: AgentService;

  private constructor(config: BrowserUsableConfig, store: BrowserUsableStore) {
    this.config = config;
    this.store = store;
    this.fetcher = new SmartFetcher(config);
    this.robots = new RobotsCache();
    this.scraper = new ScraperService(config, this.fetcher, this.robots, store);
    this.mapper = new MapperService(config, this.fetcher, this.robots, store);
    this.crawler = new CrawlerService(config, this.scraper, this.mapper, store);
    this.batcher = new BatchScrapeService(config, this.scraper, store);
    this.searcher = new SearchService(config, this.scraper, store);
    this.parser = new DocumentParserService(config, this.fetcher, store);
    this.sources = new SpecializedSourcesService(config, store);
    this.interactor = new InteractService(config, this.fetcher, store);
    this.monitors = new MonitorService(config, this.scraper, store);
    this.agentService = new AgentService(config, this.searcher, this.scraper, store);
    if (config.enableScheduler) {
      this.monitors.startScheduler();
    }
  }

  static async create(overrides: Partial<BrowserUsableConfig> = {}): Promise<BrowserUsableEngine> {
    const config = resolveConfig(overrides);
    const store = await BrowserUsableStore.create(config.dataDir);
    return new BrowserUsableEngine(config, store);
  }

  // ---- Core Web Operations ----
  scrape(options: ScrapeOptions): Promise<ScrapeResult> {
    return this.scraper.scrape(options);
  }

  startBatchScrape(options: BatchScrapeOptions): Promise<BatchScrapeJob> {
    return this.batcher.startBatch(options);
  }

  batchScrape(options: BatchScrapeOptions, timeoutMs?: number): Promise<BatchScrapeJob> {
    return this.batcher.batchAndWait(options, timeoutMs);
  }

  getBatchJob(id: string): BatchScrapeJob | null {
    return this.batcher.getJob(id);
  }

  cancelBatchJob(id: string): boolean {
    return this.batcher.cancel(id);
  }

  map(options: MapOptions): Promise<MapResult> {
    return this.mapper.map(options);
  }

  startCrawl(options: CrawlOptions): Promise<CrawlJob> {
    return this.crawler.startCrawl(options);
  }

  crawl(options: CrawlOptions, timeoutMs?: number): Promise<CrawlJob> {
    return this.crawler.crawlAndWait(options, timeoutMs);
  }

  getCrawlJob(id: string): CrawlJob | null {
    return this.crawler.getJob(id);
  }

  listActiveCrawls(): CrawlJob[] {
    return this.crawler.listActive();
  }

  cancelCrawl(id: string): boolean {
    return this.crawler.cancel(id);
  }

  search(options: SearchOptions): Promise<SearchResponse> {
    return this.searcher.search(options);
  }

  parse(options: ParseOptions): Promise<ParseResult> {
    return this.parser.parse(options);
  }

  async extract(options: ExtractOptions): Promise<ExtractResult> {
    const start = Date.now();
    const warnings: string[] = [];
    const sources: string[] = [];
    let combinedHtml = '';
    let combinedMd = '';
    const primaryMeta: {
      title?: string;
      description?: string;
      author?: string;
      publishedTime?: string;
      ogImage?: string;
      jsonLd: unknown[];
      url: string;
    } = {
      jsonLd: [],
      url: options.urls[0] ?? '',
    };

    const urlsToScrape = [...options.urls];
    if (options.enableWebSearch && options.prompt && urlsToScrape.length < 3) {
      const sr = await this.search({ query: options.prompt, limit: 3 });
      for (const hit of sr.data.web) {
        if (!urlsToScrape.includes(hit.url)) urlsToScrape.push(hit.url);
      }
    }

    for (const url of urlsToScrape.slice(0, 8)) {
      const doc = await this.scrape({ url, formats: ['markdown', 'rawHtml'] });
      if (doc.success) {
        sources.push(doc.metadata.url);
        combinedMd += `\n\n--- SOURCE: ${doc.metadata.url} ---\n\n${doc.markdown ?? ''}`;
        combinedHtml += `\n${doc.rawHtml ?? ''}`;
        if (!primaryMeta.title && doc.metadata.title) primaryMeta.title = doc.metadata.title;
        if (!primaryMeta.description && doc.metadata.description)
          primaryMeta.description = doc.metadata.description;
        if (!primaryMeta.author && doc.metadata.author) primaryMeta.author = doc.metadata.author;
        if (!primaryMeta.publishedTime && doc.metadata.publishedTime)
          primaryMeta.publishedTime = doc.metadata.publishedTime;
        if (doc.metadata.jsonLd) primaryMeta.jsonLd.push(...doc.metadata.jsonLd);
      } else {
        warnings.push(`Failed to fetch ${url}: ${doc.error}`);
      }
    }

    const extracted = await extractStructuredData({
      config: this.config,
      html: combinedHtml,
      markdown: combinedMd,
      meta: primaryMeta,
      schema: options.schema,
      prompt: options.prompt,
      systemPrompt: options.systemPrompt,
    });

    if (extracted.mode === 'heuristic') {
      warnings.push(
        'Extracted using free local heuristics. Set OLLAMA_URL, OPENAI_API_KEY, or ANTHROPIC_API_KEY for LLM-grade extraction.'
      );
    }

    this.store.recordUsage({
      operation: 'extract',
      target: sources.join(', ') || options.prompt || 'extract',
      status: sources.length > 0 ? 'success' : 'error',
      durationMs: Date.now() - start,
      rawBytes: combinedHtml.length,
      markdownBytes: combinedMd.length,
      estimatedRawTokens: Math.round(combinedHtml.length / 4),
      estimatedMarkdownTokens: Math.round(combinedMd.length / 4),
      cacheHit: false,
      engine: extracted.mode,
      createdAt: new Date().toISOString(),
    });

    return {
      success: sources.length > 0,
      data: extracted.data,
      sources,
      mode: extracted.mode,
      llmProvider: extracted.llmProvider,
      warnings: warnings.length > 0 ? warnings : undefined,
      durationMs: Date.now() - start,
    };
  }

  // ---- Agent ----
  startAgent(options: AgentOptions): Promise<AgentJob> {
    return this.agentService.startAgent(options);
  }

  runAgent(options: AgentOptions, timeoutMs?: number): Promise<AgentJob> {
    return this.agentService.runAndWait(options, timeoutMs);
  }

  getAgentJob(id: string): AgentJob | null {
    return this.agentService.getJob(id);
  }

  // ---- Sessions & Persistent Profiles ----
  interact(req: InteractRequest): Promise<InteractResult> {
    return this.interactor.interact(req);
  }

  stopInteract(sessionId: string): boolean {
    return this.interactor.stop(sessionId);
  }

  stopInteractAsync(sessionId: string): Promise<boolean> {
    return this.interactor.stopAsync(sessionId);
  }

  listActiveCdpSessions() {
    return this.interactor.listActiveCdpSessions();
  }

  getInteractState(sessionId: string) {
    return this.interactor.getState(sessionId);
  }

  listProfiles(): BrowserProfile[] {
    return this.store.listProfiles();
  }

  deleteProfile(name: string): boolean {
    return this.store.deleteProfile(name);
  }

  // ---- Specialized Free Sources ----
  developerSearch(query: string, limit?: number): Promise<DeveloperSearchResult> {
    return this.sources.developerSearch(query, limit);
  }

  govSearch(query: string, limit?: number): Promise<GovSearchResult> {
    return this.sources.govSearch(query, limit);
  }

  researchSearchPapers(
    query: string,
    limit?: number
  ): Promise<{
    success: boolean;
    query: string;
    papers: ResearchPaper[];
    providersUsed: string[];
    durationMs: number;
    warnings?: string[];
  }> {
    return this.sources.researchSearchPapers(query, limit);
  }

  researchInspectPaper(
    identifier: string
  ): Promise<{ success: boolean; paper?: ResearchPaper; error?: string }> {
    return this.sources.researchInspectPaper(identifier);
  }

  async researchReadPaper(
    identifier: string
  ): Promise<{ success: boolean; paper?: ResearchPaper; markdown?: string; error?: string }> {
    const inspected = await this.sources.researchInspectPaper(identifier);
    if (!inspected.success || !inspected.paper) {
      return { success: false, error: inspected.error ?? 'Paper not found' };
    }
    const p = inspected.paper;
    if (p.pdfUrl) {
      const parsed = await this.parse({ url: p.pdfUrl, maxPages: 15 });
      if (parsed.success && parsed.markdown.length > 200) {
        return { success: true, paper: p, markdown: parsed.markdown };
      }
    }
    const lines = [
      `# ${p.title}`,
      p.authors.length > 0 ? `**Authors:** ${p.authors.join(', ')}` : '',
      p.venue ? `**Venue:** ${p.venue}` : '',
      p.publishedDate ? `**Published:** ${p.publishedDate}` : '',
      p.doi ? `**DOI:** ${p.doi}` : '',
      p.citedByCount !== undefined ? `**Citations:** ${p.citedByCount}` : '',
      '',
      '## Abstract',
      p.abstract ?? 'No abstract available from provider.',
    ].filter((l) => l !== '');
    return { success: true, paper: p, markdown: lines.join('\n\n') };
  }

  researchRelatedPapers(
    identifier: string,
    limit?: number
  ): Promise<{ success: boolean; related: ResearchPaper[]; error?: string }> {
    return this.sources.researchRelatedPapers(identifier, limit);
  }

  researchLookupProtein(query: string): Promise<{ success: boolean; protein?: ProteinInfo; error?: string }> {
    return this.sources.researchLookupProtein(query);
  }

  // ---- Monitors ----
  createMonitor(input: Parameters<MonitorService['create']>[0]): Monitor {
    return this.monitors.create(input);
  }

  listMonitors(): Monitor[] {
    return this.monitors.list();
  }

  getMonitor(id: string): Monitor | null {
    return this.monitors.get(id);
  }

  updateMonitor(id: string, patch: Parameters<MonitorService['update']>[1]): Monitor | null {
    return this.monitors.update(id, patch);
  }

  deleteMonitor(id: string): boolean {
    return this.monitors.delete(id);
  }

  runMonitor(id: string): Promise<MonitorCheck> {
    return this.monitors.runCheck(id);
  }

  listMonitorChecks(id: string, limit?: number): MonitorCheck[] {
    return this.monitors.listChecks(id, limit);
  }

  getMonitorCheck(id: string, checkId: string): MonitorCheck | null {
    return this.monitors.getCheck(id, checkId);
  }

  // ---- Skills & Feedback ----
  saveSkill(input: {
    name: string;
    description: string;
    content: string;
    domain?: string;
    tags?: string[];
  }): SavedSkill {
    const now = new Date().toISOString();
    const skill: SavedSkill = {
      id: crypto.randomUUID(),
      name: input.name.trim(),
      description: input.description.trim(),
      domain: input.domain?.trim(),
      content: input.content,
      tags: input.tags ?? [],
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveSkill(skill);
    return skill;
  }

  listSkills(): SavedSkill[] {
    return this.store.listSkills();
  }

  deleteSkill(id: string): boolean {
    return this.store.deleteSkill(id);
  }

  recordFeedback(kind: string, payload: unknown): { id: string; stored: true } {
    const id = crypto.randomUUID();
    this.store.recordFeedback(id, kind, payload);
    return { id, stored: true };
  }

  // ---- Usage, Jobs & Cache ----
  getUsageSummary(days = 30): UsageSummary {
    return this.store.getUsageSummary(days);
  }

  listJobs(type?: 'crawl' | 'batch' | 'agent', limit = 50) {
    return this.store.listJobs(type, limit);
  }

  getCacheStats(): { entries: number; bytes: number } {
    return this.store.getCacheStats();
  }

  clearCache(): number {
    this.robots.clear();
    return this.store.clearCache();
  }

  async doctor(): Promise<DoctorReport> {
    const browser = await detectBrowser(this.config.chromePath, false, this.config.cdpUrl, {
      allowInsecureCdp: this.config.allowInsecureCdp,
    });
    const llm = getLlmStatus(this.config);
    return {
      ok: true,
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
      storage: {
        backend: this.store.backend,
        dataDir: this.config.dataDir,
        path: this.store.dbPath,
      },
      browser: {
        available: browser.available,
        kind: browser.kind,
        executablePath: browser.executablePath,
        cdpUrl: browser.cdpUrl ? redactUrlSecrets(browser.cdpUrl) : undefined,
        cdpInterceptMode: this.config.cdpInterceptMode ?? 'all',
        interactBackend:
          browser.available && browser.kind === 'cdp' ? 'cdp+http-virtual-dom' : 'http-virtual-dom',
        activeCdpSessions: this.interactor.listActiveCdpSessions().length,
        maxCdpSessions: this.config.maxCdpSessions ?? 4,
        note: browser.note,
      },
      llm,
      searchProviders: this.searcher.getConfiguredProviders(),
      security: {
        allowPrivateNetwork: this.config.allowPrivateNetwork,
        respectRobotsTxt: this.config.respectRobotsTxt,
        apiKeyRequired: Boolean(this.config.apiKey),
      },
      version: VERSION,
    };
  }

  close(): void {
    this.monitors.stopScheduler();
    void this.interactor.closeAll();
    this.store.close();
  }

  async closeAsync(): Promise<void> {
    this.monitors.stopScheduler();
    await this.interactor.closeAll();
    this.store.close();
  }
}
