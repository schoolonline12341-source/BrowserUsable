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
    this.apiUrl = (options.apiUrl ?? process.env.BROWSERUSABLE_API_URL ?? 'http://localhost:3002').replace(
      /\/$/,
      ''
    );
    this.apiKey = options.apiKey ?? process.env.BROWSERUSABLE_API_KEY;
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
    const res = await this.request<{ success: boolean; data: Record<string, unknown> }>(
      'POST',
      '/api/v1/scrape',
      {
        url,
        ...options,
      }
    );
    return res.data ?? res;
  }

  async map(url: string, options: Record<string, unknown> = {}) {
    return this.request<Record<string, unknown>>('POST', '/api/v1/map', { url, ...options });
  }

  async startCrawl(url: string, options: Record<string, unknown> = {}) {
    return this.request<{ success: boolean; id: string; url: string }>('POST', '/api/v1/crawl', {
      url,
      ...options,
    });
  }

  async getCrawlStatus(id: string) {
    return this.request<Record<string, unknown>>('GET', `/api/v1/crawl/${id}`);
  }

  async cancelCrawl(id: string) {
    return this.request<Record<string, unknown>>('DELETE', `/api/v1/crawl/${id}`);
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

  async startBatch(urls: string[], options: Record<string, unknown> = {}) {
    return this.request<{ success: boolean; id: string }>('POST', '/api/v1/batch', { urls, ...options });
  }

  async batch(urls: string[], options: Record<string, unknown> & { pollIntervalMs?: number } = {}) {
    const { pollIntervalMs = 400, ...rest } = options;
    const started = await this.startBatch(urls, rest);
    while (true) {
      const status = await this.request<{ status: string }>('GET', `/api/v1/batch/${started.id}`);
      if (['completed', 'failed', 'cancelled'].includes(status.status)) return status;
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }

  async search(query: string, options: Record<string, unknown> = {}) {
    return this.request<Record<string, unknown>>('POST', '/api/v1/search', { query, ...options });
  }

  async parse(options: Record<string, unknown>) {
    return this.request<Record<string, unknown>>('POST', '/api/v1/parse', options);
  }

  async extract(urls: string[], options: Record<string, unknown> = {}) {
    return this.request<Record<string, unknown>>('POST', '/api/v1/extract', { urls, ...options });
  }

  async agent(options: Record<string, unknown> & { wait?: boolean; pollIntervalMs?: number }) {
    const { wait = true, pollIntervalMs = 500, ...rest } = options;
    const started = await this.request<{ id: string; status: string }>('POST', '/api/v1/agent', rest);
    if (!wait) return started;
    while (true) {
      const status = await this.request<{ status: string }>('GET', `/api/v1/agent/${started.id}`);
      if (['completed', 'failed', 'cancelled'].includes(status.status)) return status;
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }

  async session(sessionIdOrUrl: string, options: Record<string, unknown> = {}) {
    const isUrl = /^https?:\/\//i.test(sessionIdOrUrl);
    if (isUrl) {
      return this.request<Record<string, unknown>>('POST', '/api/v1/session', {
        url: sessionIdOrUrl,
        ...options,
      });
    }
    return this.request<Record<string, unknown>>('POST', `/api/v1/session/${sessionIdOrUrl}`, options);
  }

  async closeSession(sessionId: string) {
    return this.request<Record<string, unknown>>('DELETE', `/api/v1/session/${sessionId}`);
  }

  async listProfiles() {
    return this.request<Record<string, unknown>>('GET', '/api/v1/profiles');
  }

  async deleteProfile(name: string) {
    return this.request<Record<string, unknown>>('DELETE', `/api/v1/profiles/${encodeURIComponent(name)}`);
  }

  async developerSearch(query: string, limit = 12) {
    return this.request<Record<string, unknown>>('POST', '/api/v1/sources/developer', { query, limit });
  }

  async govSearch(query: string, limit = 10) {
    return this.request<Record<string, unknown>>('POST', '/api/v1/sources/gov', { query, limit });
  }

  async searchPapers(query: string, limit = 10) {
    return this.request<Record<string, unknown>>('POST', '/api/v1/sources/papers', { query, limit });
  }

  async lookupProtein(query: string) {
    return this.request<Record<string, unknown>>('POST', '/api/v1/sources/protein', { query });
  }

  async createMonitor(options: Record<string, unknown>) {
    return this.request<Record<string, unknown>>('POST', '/api/v1/monitors', options);
  }

  async listMonitors() {
    return this.request<Record<string, unknown>>('GET', '/api/v1/monitors');
  }

  async runMonitor(id: string) {
    return this.request<Record<string, unknown>>('POST', `/api/v1/monitors/${id}/run`);
  }

  async getUsage() {
    return this.request<Record<string, unknown>>('GET', '/api/v1/usage');
  }
}

export default BrowserUsable;
