export type OutputFormat =
  | 'markdown'
  | 'html'
  | 'rawHtml'
  | 'links'
  | 'images'
  | 'summary'
  | 'metadata'
  | 'json'
  | 'screenshot'
  | 'branding'
  | 'ax';

export type EngineUsed = 'http' | 'http+hydration' | 'browser' | 'cdp' | 'cache' | 'virtual-dom' | 'parser';

export interface ExtractConfig {
  schema?: Record<string, unknown>;
  prompt?: string;
  systemPrompt?: string;
}

export interface ScrapeAction {
  type:
    | 'wait'
    | 'click'
    | 'write'
    | 'fill'
    | 'fill_secret'
    | 'press'
    | 'select'
    | 'scroll'
    | 'back'
    | 'forward'
    | 'screenshot'
    | 'navigate'
    | 'submit'
    | 'upload'
    | 'evaluate';
  index?: number;
  selector?: string;
  text?: string;
  value?: string;
  secretKey?: string;
  key?: string;
  url?: string;
  files?: string[];
  milliseconds?: number;
  direction?: 'up' | 'down';
  script?: string;
}

export interface ScrapeOptions {
  url: string;
  formats?: OutputFormat[];
  onlyMainContent?: boolean;
  includeTags?: string[];
  excludeTags?: string[];
  headers?: Record<string, string>;
  waitFor?: number;
  timeout?: number;
  maxAge?: number;
  storeInCache?: boolean;
  useBrowser?: 'auto' | 'always' | 'never';
  respectRobotsTxt?: boolean;
  followRedirects?: boolean;
  includeFrontmatter?: boolean;
  removeBase64Images?: boolean;
  actions?: ScrapeAction[];
  extract?: ExtractConfig;
  jsonOptions?: ExtractConfig;
  schema?: Record<string, unknown>;
  prompt?: string;
  mobile?: boolean;
  userAgent?: string;
  allowedDomains?: string[];
  prohibitedDomains?: string[];
}

export interface DocumentMetadata {
  title?: string;
  description?: string;
  language?: string;
  sourceURL: string;
  url: string;
  statusCode: number;
  contentType?: string;
  canonical?: string;
  author?: string;
  publishedTime?: string;
  modifiedTime?: string;
  siteName?: string;
  keywords?: string[];
  ogImage?: string;
  favicon?: string;
  scrapeId: string;
  cached?: boolean;
  cacheAgeMs?: number;
  engine: EngineUsed;
  wordCount: number;
  readingTimeMinutes: number;
  rawBytes: number;
  markdownBytes: number;
  estimatedRawTokens: number;
  estimatedMarkdownTokens: number;
  tokenSavingsPercent: number;
  contentHash: string;
  simHash?: string;
  durationMs: number;
  jsonLd?: unknown[];
  warnings?: string[];
  error?: string;
}

export interface BrandingData {
  colorScheme?: 'light' | 'dark' | 'unknown';
  logo?: string;
  favicon?: string;
  ogImage?: string;
  themeColor?: string;
  colors: string[];
  fonts: string[];
  cssVariables: Record<string, string>;
}

export interface ScrapeResult {
  success: boolean;
  markdown?: string;
  html?: string;
  rawHtml?: string;
  links?: string[];
  images?: string[];
  summary?: string;
  json?: unknown;
  screenshot?: string;
  branding?: BrandingData;
  ax?: string;
  axElements?: Array<{
    index: number;
    role: string;
    tag: string;
    text: string;
    selector: string;
    href?: string;
    name?: string;
    type?: string;
  }>;
  metadata: DocumentMetadata;
  warning?: string;
  warnings?: string[];
  error?: string;
}

export interface MapOptions {
  url: string;
  search?: string;
  limit?: number;
  includeSubdomains?: boolean;
  ignoreSitemap?: boolean;
  ignoreQueryParameters?: boolean;
  sitemapOnly?: boolean;
  includePaths?: string[];
  excludePaths?: string[];
  maxDepth?: number;
  timeout?: number;
  respectRobotsTxt?: boolean;
  allowedDomains?: string[];
  prohibitedDomains?: string[];
}

export interface MapLink {
  url: string;
  title?: string;
  description?: string;
  source: 'sitemap' | 'feed' | 'html' | 'seed' | 'llms.txt';
  score?: number;
}

export interface MapResult {
  success: boolean;
  links: MapLink[];
  total: number;
  sources: {
    sitemap: number;
    feed: number;
    html: number;
    llmsTxt?: number;
  };
  llmsTxtUrl?: string;
  llmsFullTxtUrl?: string;
  durationMs: number;
  warnings?: string[];
}

export interface CrawlOptions {
  url: string;
  limit?: number;
  maxDiscoveryDepth?: number;
  maxDepth?: number;
  includePaths?: string[];
  excludePaths?: string[];
  allowExternalLinks?: boolean;
  allowSubdomains?: boolean;
  crawlEntireDomain?: boolean;
  ignoreSitemap?: boolean;
  ignoreQueryParameters?: boolean;
  deduplicateSimilarURLs?: boolean;
  delay?: number;
  concurrency?: number;
  respectRobotsTxt?: boolean;
  scrapeOptions?: Partial<Omit<ScrapeOptions, 'url'>>;
  webhook?: string;
  prompt?: string;
  allowedDomains?: string[];
  prohibitedDomains?: string[];
}

export type JobStatus = 'pending' | 'scraping' | 'completed' | 'failed' | 'cancelled';

export interface JobError {
  id: string;
  url: string;
  error: string;
  timestamp: string;
  code?: string;
}

export interface CrawlJob {
  id: string;
  type: 'crawl';
  url: string;
  status: JobStatus;
  total: number;
  completed: number;
  skipped: number;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  data: ScrapeResult[];
  errors: JobError[];
  options: CrawlOptions;
  next?: string | null;
}

export interface BatchScrapeOptions {
  urls: string[];
  concurrency?: number;
  ignoreInvalidURLs?: boolean;
  webhook?: string;
  scrapeOptions?: Partial<Omit<ScrapeOptions, 'url'>>;
}

export interface BatchScrapeJob {
  id: string;
  type: 'batch';
  status: JobStatus;
  total: number;
  completed: number;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  data: ScrapeResult[];
  errors: JobError[];
  urls: string[];
}

export type SearchCategory = 'web' | 'news' | 'github' | 'research' | 'gov' | 'pdf' | 'docs';

export interface SearchOptions {
  query: string;
  limit?: number;
  sources?: string[];
  categories?: SearchCategory[];
  lang?: string;
  country?: string;
  tbs?: string;
  timeout?: number;
  scrapeOptions?: Partial<Omit<ScrapeOptions, 'url'>>;
}

export interface SearchResultItem {
  url: string;
  title: string;
  description: string;
  source: string;
  providers: string[];
  rankScore: number;
  publishedDate?: string;
  category?: string;
  markdown?: string;
  metadata?: DocumentMetadata;
  links?: string[];
  scrapeError?: string;
}

export interface SearchResponse {
  success: boolean;
  query: string;
  data: {
    web: SearchResultItem[];
    news?: SearchResultItem[];
  };
  providersUsed: string[];
  total: number;
  durationMs: number;
  warnings?: string[];
}

export interface ParseOptions {
  url?: string;
  filePath?: string;
  contentBase64?: string;
  filename?: string;
  mimeType?: string;
  formats?: Array<'markdown' | 'text' | 'html' | 'json'>;
  maxPages?: number;
}

export interface ParseResult {
  success: boolean;
  filename?: string;
  source: string;
  mimeType: string;
  format: string;
  markdown: string;
  text: string;
  html?: string;
  tables?: string[][][];
  structured?: unknown;
  metadata: {
    pages?: number;
    wordCount: number;
    charCount: number;
    estimatedTokens: number;
    title?: string;
    author?: string;
    headers?: string[];
    rowCount?: number;
    durationMs: number;
  };
  warnings?: string[];
  error?: string;
}

export interface ExtractOptions {
  urls: string[];
  schema?: Record<string, unknown>;
  prompt?: string;
  systemPrompt?: string;
  enableWebSearch?: boolean;
  allowExternalLinks?: boolean;
}

export interface ExtractResult {
  success: boolean;
  data: unknown;
  sources: string[];
  mode: 'llm' | 'heuristic';
  llmProvider?: string;
  warnings?: string[];
  durationMs: number;
}

export interface AgentOptions {
  prompt: string;
  urls?: string[];
  schema?: Record<string, unknown>;
  maxPages?: number;
  maxSteps?: number;
  effort?: 'low' | 'medium' | 'high';
  categories?: SearchCategory[];
  allowedDomains?: string[];
  prohibitedDomains?: string[];
}

export interface AgentStep {
  step: number;
  type: 'plan' | 'search' | 'scrape' | 'extract' | 'synthesize';
  description: string;
  details?: unknown;
  timestamp: string;
  durationMs: number;
}

export interface AgentJob {
  id: string;
  type: 'agent';
  status: JobStatus;
  prompt: string;
  data?: {
    result: string;
    structured?: unknown;
    sources: Array<{ url: string; title?: string; snippet?: string; relevance?: number }>;
    mode: 'llm' | 'extractive';
    llmProvider?: string;
  };
  steps: AgentStep[];
  error?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

import type { LegacyOrScopedCookies } from './cookies.js';

export interface InteractTabSummary {
  id: string;
  url: string;
  title?: string;
  active: boolean;
}

export interface ActionTraceEntry {
  timestamp: string;
  tabId: string;
  action: ScrapeAction;
  resultUrl: string;
  summary: string;
}

export interface CdpCookieParam {
  name: string;
  value: string;
  domain?: string;
  url?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  expires?: number;
}

export interface CdpCookieSummary {
  name: string;
  domain: string;
  path: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: string;
  expires?: number;
}

export interface InteractRequest {
  url?: string;
  sessionId?: string;
  backend?: 'auto' | 'virtual-dom' | 'cdp';
  prompt?: string;
  code?: string;
  actions?: ScrapeAction[];
  timeout?: number;
  includeScreenshot?: boolean;
  profile?: string;
  allowedDomains?: string[];
  prohibitedDomains?: string[];
  secrets?: Record<string, string | Record<string, string>>;
  tabAction?: 'list' | 'new' | 'switch' | 'close';
  tabId?: string;
  stateFormat?: 'ax' | 'markdown' | 'both';
  cookieAction?: 'summary' | 'import' | 'export';
  cookiesToImport?: CdpCookieParam[];
  includeCookieValues?: boolean;
}

export interface InteractSessionState {
  sessionId: string;
  url: string;
  title?: string;
  mode: 'browser' | 'cdp' | 'virtual-dom';
  history: string[];
  historyIndex: number;
  createdAt: string;
  updatedAt: string;
  cookies: LegacyOrScopedCookies;
  profile?: string;
  allowedDomains?: string[];
  prohibitedDomains?: string[];
  tabs?: Array<{
    id: string;
    url: string;
    title?: string;
    history: string[];
    historyIndex: number;
    pendingFormValues?: Record<string, string>;
  }>;
  activeTabId?: string;
  actionLog?: ActionTraceEntry[];
}

export interface InteractResult {
  success: boolean;
  sessionId: string;
  url: string;
  title?: string;
  mode: 'browser' | 'cdp' | 'virtual-dom';
  output: string;
  markdown?: string;
  axState?: string;
  stateDiff?: {
    urlChanged: boolean;
    previousUrl?: string;
    newUrl: string;
    titleChanged: boolean;
    addedElements: Array<{ index: number; role: string; text: string }>;
    removedElements: Array<{ role: string; text: string }>;
    summary: string;
  };
  tabs?: InteractTabSummary[];
  activeTabId?: string;
  profile?: string;
  actionLog?: ActionTraceEntry[];
  forms?: Array<{
    index?: number;
    id?: string;
    name?: string;
    action: string;
    method: string;
    fields: Array<{
      index?: number;
      name: string;
      type: string;
      value?: string;
      placeholder?: string;
      required?: boolean;
    }>;
  }>;
  interactiveElements?: Array<{
    index: number;
    role?: string;
    tag: string;
    text: string;
    href?: string;
    selector: string;
    type?: string;
    name?: string;
    placeholder?: string;
    formIndex?: number;
  }>;
  screenshot?: string;
  cookieSummary?: CdpCookieSummary[];
  exportedCookies?: CdpCookieParam[];
  downloadedFiles?: Array<{
    guid: string;
    suggestedFilename?: string;
    sizeBytes?: number;
    state: 'inProgress' | 'completed' | 'canceled';
  }>;
  actionsExecuted: string[];
  warnings?: string[];
  error?: string;
}

export interface BrowserProfile {
  name: string;
  cookies: LegacyOrScopedCookies;
  lastUrl?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Monitor {
  id: string;
  name: string;
  url: string;
  intervalSeconds: number;
  enabled: boolean;
  onlyMainContent: boolean;
  selector?: string;
  webhook?: string;
  tags: string[];
  lastCheckAt?: string;
  lastChangeAt?: string;
  lastStatus?: 'added' | 'removed' | 'modified' | 'unchanged' | 'error';
  lastHash?: string;
  checkCount: number;
  changeCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface MonitorCheck {
  id: string;
  monitorId: string;
  url: string;
  status: 'added' | 'removed' | 'modified' | 'unchanged' | 'error';
  contentHash?: string;
  previousHash?: string;
  diff?: string;
  summary: string;
  addedLines: number;
  removedLines: number;
  wordDelta: number;
  markdownSnapshot?: string;
  error?: string;
  durationMs: number;
  checkedAt: string;
}

export interface UsageEvent {
  id?: number;
  operation: string;
  target: string;
  status: 'success' | 'error';
  durationMs: number;
  rawBytes: number;
  markdownBytes: number;
  estimatedRawTokens: number;
  estimatedMarkdownTokens: number;
  cacheHit: boolean;
  engine?: string;
  createdAt: string;
}

export interface UsageSummary {
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  cacheHits: number;
  cacheHitRate: number;
  totalRawBytes: number;
  totalMarkdownBytes: number;
  totalRawTokens: number;
  totalMarkdownTokens: number;
  tokensSaved: number;
  tokenSavingsPercent: number;
  quotaMode: 'unlimited';
  costUsd: 0;
  estimatedCloudCostSavedUsd: number;
  byOperation: Record<string, { count: number; avgDurationMs: number; errors: number; tokensSaved: number }>;
  daily: Array<{ date: string; requests: number; cacheHits: number; tokensSaved: number }>;
}

export interface SavedSkill {
  id: string;
  name: string;
  description: string;
  domain?: string;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface DeveloperSearchResult {
  success: boolean;
  query: string;
  results: Array<{
    title: string;
    url: string;
    source: 'github-repo' | 'github-issue' | 'stackexchange' | 'npm' | 'pypi' | 'hackernews';
    snippet: string;
    score: number;
    stars?: number;
    language?: string;
    updatedAt?: string;
    extra?: Record<string, unknown>;
  }>;
  providersUsed: string[];
  durationMs: number;
  warnings?: string[];
}

export interface GovSearchResult {
  success: boolean;
  query: string;
  results: Array<{
    title: string;
    url: string;
    source: string;
    agency?: string;
    documentNumber?: string;
    publicationDate?: string;
    type?: string;
    snippet: string;
  }>;
  durationMs: number;
  warnings?: string[];
}

export interface ResearchPaper {
  id: string;
  title: string;
  authors: string[];
  abstract?: string;
  year?: number;
  publishedDate?: string;
  venue?: string;
  doi?: string;
  arxivId?: string;
  pmid?: string;
  url: string;
  pdfUrl?: string;
  citedByCount?: number;
  source: 'openalex' | 'arxiv' | 'pubmed' | 'crossref';
  openAccess?: boolean;
  topics?: string[];
}

export interface ProteinInfo {
  accession: string;
  name: string;
  geneNames: string[];
  organism: string;
  length: number;
  function?: string;
  subcellularLocations: Array<{ location: string; note?: string; evidenceCodes: string[] }>;
  goTerms: Array<{ id: string; term: string; aspect: string }>;
  references: Array<{ title?: string; pmid?: string; doi?: string; year?: string }>;
  url: string;
}

export type CdpInterceptMode = 'all' | 'document' | 'off';

export interface BrowserUsableConfig {
  dataDir: string;
  allowPrivateNetwork: boolean;
  respectRobotsTxt: boolean;
  defaultTimeoutMs: number;
  defaultCacheTtlMs: number;
  defaultUserAgent: string;
  maxBodyBytes: number;
  maxConcurrentCrawls: number;
  perDomainDelayMs: number;
  chromePath?: string;
  cdpUrl?: string;
  cdpHeaders?: Record<string, string>;
  cdpInterceptMode?: CdpInterceptMode;
  allowInsecureCdp?: boolean;
  closeRemoteCdp?: boolean;
  cdpStopUrl?: string;
  cdpStopHeaders?: Record<string, string>;
  allowCdpEval?: boolean;
  allowCookieExport?: boolean;
  maxCdpSessions?: number;
  maxCdpTabsPerSession?: number;
  rateLimitPerMinute?: number;
  trustProxy?: boolean;
  enableScheduler: boolean;
  allowLocalFileParse: boolean;
  allowedFileRoot?: string;
  apiKey?: string;
  corsOrigins?: string[];
  searxngUrl?: string;
  braveApiKey?: string;
  tavilyApiKey?: string;
  serperApiKey?: string;
  openaiApiKey?: string;
  openaiBaseUrl?: string;
  openaiModel?: string;
  anthropicApiKey?: string;
  anthropicModel?: string;
  ollamaUrl?: string;
  ollamaModel?: string;
}

export interface DoctorReport {
  ok: boolean;
  nodeVersion: string;
  platform: string;
  storage: { backend: 'sqlite' | 'json'; dataDir: string; path: string };
  browser: {
    available: boolean;
    kind?: 'playwright' | 'cdp' | 'chrome';
    executablePath?: string;
    cdpUrl?: string;
    cdpInterceptMode?: CdpInterceptMode;
    interactBackend: 'http-virtual-dom' | 'cdp+http-virtual-dom';
    activeCdpSessions?: number;
    maxCdpSessions?: number;
    note: string;
  };
  llm: { configured: boolean; provider?: string; model?: string; note: string };
  searchProviders: { free: string[]; optionalConfigured: string[] };
  security: { allowPrivateNetwork: boolean; respectRobotsTxt: boolean; apiKeyRequired: boolean };
  version: string;
}
