export interface ClientOptions {
  apiUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
}

export class BrowserUsable {
  public readonly apiUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;

  constructor(options: ClientOptions = {}) {
    this.apiUrl = (options.apiUrl ?? process.env.BROWSERUSABLE_API_URL ?? process.env.FIRECRAWL_API_URL ?? 'http://localhost:3002').replace(/\/$/, '');
    this.apiKey = options.apiKey ?? process.env.BROWSERUSABLE_API_KEY ?? process.env.FIRECRAWL_API_KEY;
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const res = await fetch(`${this.apiUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as T & { error?: string }) : ({} as T & { error?: string });
    if (!res.ok) {
      throw new Error(json?.error || `HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    return json;
  }

  async scrape(url: string, options: Record<string, unknown> = {}) {
    const res = await this.request<{ success: boolean; data: Record<string, unknown> }>('POST', '/v2/scrape', {
      url,
      ...options,
    });
    return res.data ?? res;
  }

  async map(url: string, options: Record<string, unknown> = {}) {
    return this.request<Record<string, unknown>>('POST', '/v2/map', { url, ...options });
  }

  async startCrawl(url: string, options: Record<string, unknown> = {}) {
    return this.request<{ success: boolean; id: string; url: string }>('POST', '/v2/crawl', { url, ...options });
  }

  async getCrawlStatus(id: string) {
    return this.request<Record<string, unknown>>('GET', `/v2/crawl/${id}`);
  }

  async cancelCrawl(id: string) {
    return this.request<Record<string, unknown>>('DELETE', `/v2/crawl/${id}`);
  }

  async crawl(url: string, options: Record<string, unknown> & { pollIntervalMs?: number } = {}) {
    const { pollIntervalMs = 500, ...rest } = options;
    const started = await this.startCrawl(url, rest);
    while (true) {
      const status = (await this.getCrawlStatus(started.id)) as { status: string };
      if (['completed', 'failed', 'cancelled'].includes(status.status)) return status;
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }

  async startBatchScrape(urls: string[], options: Record<string, unknown> = {}) {
    return this.request<{ success: boolean; id: string }>('POST', '/v2/batch/scrape', { urls, ...options });
  }

  async batchScrape(urls: string[], options: Record<string, unknown> & { pollIntervalMs?: number } = {}) {
    const { pollIntervalMs = 400, ...rest } = options;
    const started = await this.startBatchScrape(urls, rest);
    while (true) {
      const status = (await this.request<{ status: string }>('GET', `/v2/batch/scrape/${started.id}`));
      if (['completed', 'failed', 'cancelled'].includes(status.status)) return status;
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }

  async search(query: string, options: Record<string, unknown> = {}) {
    return this.request<Record<string, unknown>>('POST', '/v2/search', { query, ...options });
  }

  async parse(options: Record<string, unknown>) {
    return this.request<Record<string, unknown>>('POST', '/v2/parse', options);
  }

  async extract(urls: string[], options: Record<string, unknown> = {}) {
    return this.request<Record<string, unknown>>('POST', '/v2/extract', { urls, ...options });
  }

  async agent(options: Record<string, unknown> & { wait?: boolean; pollIntervalMs?: number }) {
    const { wait = true, pollIntervalMs = 500, ...rest } = options;
    const started = await this.request<{ id: string; status: string }>('POST', '/v2/agent', rest);
    if (!wait) return started;
    while (true) {
      const status = (await this.request<{ status: string }>('GET', `/v2/agent/${started.id}`));
      if (['completed', 'failed', 'cancelled'].includes(status.status)) return status;
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }

  async interact(scrapeIdOrUrl: string, options: Record<string, unknown> = {}) {
    const isUrl = /^https?:\/\//i.test(scrapeIdOrUrl);
    if (isUrl) {
      return this.request<Record<string, unknown>>('POST', '/v2/interact', { url: scrapeIdOrUrl, ...options });
    }
    return this.request<Record<string, unknown>>('POST', `/v2/scrape/${scrapeIdOrUrl}/interact`, options);
  }

  async stopInteract(scrapeId: string) {
    return this.request<Record<string, unknown>>('DELETE', `/v2/scrape/${scrapeId}/interact`);
  }

  async developerSearch(query: string, limit = 12) {
    return this.request<Record<string, unknown>>('POST', '/v2/developer/search', { query, limit });
  }

  async govSearch(query: string, limit = 10) {
    return this.request<Record<string, unknown>>('POST', '/v2/gov/search', { query, limit });
  }

  async researchSearchPapers(query: string, limit = 10) {
    return this.request<Record<string, unknown>>('POST', '/v2/research/search', { query, limit });
  }

  async researchLookupProtein(query: string) {
    return this.request<Record<string, unknown>>('POST', '/v2/research/protein', { query });
  }

  async createMonitor(options: Record<string, unknown>) {
    return this.request<Record<string, unknown>>('POST', '/v2/monitors', options);
  }

  async listMonitors() {
    return this.request<Record<string, unknown>>('GET', '/v2/monitors');
  }

  async runMonitor(id: string) {
    return this.request<Record<string, unknown>>('POST', `/v2/monitors/${id}/run`);
  }

  async getUsage() {
    return this.request<Record<string, unknown>>('GET', '/v2/team/credit-usage');
  }
}

/** Drop-in compatibility aliases for code migrating from Firecrawl SDK */
export const Firecrawl = BrowserUsable;
export const FirecrawlApp = BrowserUsable;
export default BrowserUsable;
