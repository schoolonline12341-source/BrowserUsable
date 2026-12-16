import crypto from 'node:crypto';
import { buildIndexedState } from './ax.js';
import { detectBrowser, looksLikeJsShell, renderWithBrowser } from './browser.js';
import { renderWithRawCdp } from './cdp.js';
import { assertUrlAllowedByPolicy } from './domains.js';
import { extractStructuredData } from './extract.js';
import { SmartFetcher } from './fetcher.js';
import { convertHtmlToDocument, estimateTokens, extractBranding, sha256, simHash64 } from './markdown.js';
import { isAllowedByRobots, RobotsCache } from './robots.js';
import { assertSafeUrl, normalizeUrl } from './security.js';
import type { BrowserUsableStore } from './store.js';
import type {
  BrowserUsableConfig,
  DocumentMetadata,
  EngineUsed,
  OutputFormat,
  ScrapeOptions,
  ScrapeResult,
} from './types.js';

export class ScraperService {
  constructor(
    private readonly config: BrowserUsableConfig,
    private readonly fetcher: SmartFetcher,
    private readonly robots: RobotsCache,
    private readonly store: BrowserUsableStore
  ) {}

  private makeCacheKey(url: string, options: ScrapeOptions): string {
    const relevant = {
      url,
      onlyMainContent: options.onlyMainContent ?? true,
      includeTags: options.includeTags ?? [],
      excludeTags: options.excludeTags ?? [],
      includeFrontmatter: options.includeFrontmatter ?? false,
      formats: [...(options.formats ?? ['markdown'])].sort(),
      useBrowser: options.useBrowser ?? 'auto',
      schema: options.schema ?? options.extract?.schema ?? options.jsonOptions?.schema ?? null,
    };
    return crypto.createHash('sha256').update(JSON.stringify(relevant)).digest('hex');
  }

  async scrape(options: ScrapeOptions): Promise<ScrapeResult> {
    const start = Date.now();
    const scrapeId = crypto.randomUUID();
    const formats: OutputFormat[] =
      options.formats && options.formats.length > 0 ? options.formats : ['markdown'];
    const warnings: string[] = [];

    let targetUrl: string;
    try {
      targetUrl = normalizeUrl(options.url);
      assertUrlAllowedByPolicy(targetUrl, {
        allowedDomains: options.allowedDomains,
        prohibitedDomains: options.prohibitedDomains,
      });
    } catch (err) {
      const msg = (err as Error).message;
      this.recordUsage('scrape', options.url, 'error', Date.now() - start, 0, 0, false);
      return this.errorResult(scrapeId, options.url, msg, start, 0);
    }

    // Check cache when maxAge !== 0 and no interactive actions
    const hasActions = Boolean(options.actions && options.actions.length > 0);
    const cacheAllowed = options.maxAge !== 0 && !hasActions && !options.headers;
    const cacheKey = this.makeCacheKey(targetUrl, options);
    if (cacheAllowed) {
      const maxAgeMs = options.maxAge !== undefined ? options.maxAge : this.config.defaultCacheTtlMs;
      const hit = this.store.getCache(cacheKey, maxAgeMs);
      if (hit) {
        const res = structuredClone(hit.result);
        res.metadata.scrapeId = scrapeId;
        res.metadata.cached = true;
        res.metadata.cacheAgeMs = hit.ageMs;
        res.metadata.engine = 'cache';
        res.metadata.durationMs = Date.now() - start;
        this.recordUsage(
          'scrape',
          targetUrl,
          'success',
          res.metadata.durationMs,
          res.metadata.rawBytes,
          res.metadata.markdownBytes,
          true,
          'cache'
        );
        return res;
      }
    }

    // Respect robots.txt
    const respectRobots = options.respectRobotsTxt ?? this.config.respectRobotsTxt;
    if (respectRobots) {
      try {
        const parsed = new URL(targetUrl);
        const policy = await this.robots.getPolicy(
          parsed.origin,
          async (robotsUrl) => {
            const r = await this.fetcher.fetch(robotsUrl, {
              timeoutMs: 5000,
              retries: 0,
              skipRateLimit: true,
            });
            return r.statusCode === 200 ? r.text : null;
          },
          options.userAgent ?? this.config.defaultUserAgent
        );
        if (!isAllowedByRobots(policy, parsed.pathname + parsed.search)) {
          const errMsg = `Blocked by robots.txt for ${parsed.origin}${parsed.pathname} (set respectRobotsTxt: false to override)`;
          this.recordUsage('scrape', targetUrl, 'error', Date.now() - start, 0, 0, false);
          return this.errorResult(scrapeId, targetUrl, errMsg, start, 403);
        }
      } catch (err) {
        const msg = (err as Error).message || '';
        if (msg.startsWith('Blocked ')) {
          this.recordUsage('scrape', targetUrl, 'error', Date.now() - start, 0, 0, false);
          return this.errorResult(scrapeId, targetUrl, msg, start, 403);
        }
      }
    }

    // Decide HTTP vs browser
    let rawHtml = '';
    let finalUrl = targetUrl;
    let statusCode = 200;
    let contentType = 'text/html';
    let engine: EngineUsed = 'http';
    let screenshot: string | undefined;
    let etag: string | undefined;
    let lastModified: string | undefined;
    let rawBytes = 0;

    const wantScreenshot = formats.includes('screenshot');
    const useBrowserMode = options.useBrowser ?? 'auto';
    const browserInfo =
      useBrowserMode === 'never'
        ? { available: false, note: '' }
        : await detectBrowser(this.config.chromePath, false, this.config.cdpUrl, {
            allowInsecureCdp: this.config.allowInsecureCdp,
          });
    const shouldTryBrowserFirst =
      (useBrowserMode === 'always' || wantScreenshot || hasActions) && browserInfo.available;
    if (
      useBrowserMode !== 'never' &&
      this.config.cdpUrl &&
      !browserInfo.available &&
      browserInfo.kind === 'cdp'
    ) {
      warnings.push(browserInfo.note);
    }

    try {
      // SSRF check before any browser / CDP navigation. Local Playwright/CDP also route through
      // startPinnedBrowserProxy; external BROWSERUSABLE_CDP_URL cannot inject --proxy-server retroactively.
      if (shouldTryBrowserFirst) {
        await assertSafeUrl(targetUrl, { allowPrivateNetwork: this.config.allowPrivateNetwork });
        if (browserInfo.kind === 'playwright') {
          const rendered = await renderWithBrowser({
            url: targetUrl,
            chromePath: this.config.chromePath,
            timeoutMs: options.timeout ?? this.config.defaultTimeoutMs,
            waitFor: options.waitFor,
            userAgent: options.userAgent ?? this.config.defaultUserAgent,
            headers: options.headers,
            actions: options.actions,
            wantScreenshot,
            mobile: options.mobile,
            allowPrivateNetwork: this.config.allowPrivateNetwork,
            domainPolicy: {
              allowedDomains: options.allowedDomains,
              prohibitedDomains: options.prohibitedDomains,
            },
          });
          if (rendered) {
            rawHtml = rendered.html;
            finalUrl = rendered.url;
            statusCode = rendered.statusCode;
            screenshot = rendered.screenshotBase64;
            engine = 'browser';
            rawBytes = Buffer.byteLength(rawHtml, 'utf8');
          }
        } else if (browserInfo.kind === 'cdp') {
          const rendered = await renderWithRawCdp({
            url: targetUrl,
            // Pass unredacted config URL (browserInfo.cdpUrl is redacted for safe display/doctor output)
            cdpUrl: this.config.cdpUrl,
            executablePath: browserInfo.executablePath,
            waitFor: options.waitFor,
            wantScreenshot,
            allowPrivateNetwork: this.config.allowPrivateNetwork,
            domainPolicy: {
              allowedDomains: options.allowedDomains,
              prohibitedDomains: options.prohibitedDomains,
            },
            headers: this.config.cdpHeaders,
            interceptMode: this.config.cdpInterceptMode,
            allowInsecureCdp: this.config.allowInsecureCdp,
            closeRemoteCdp: this.config.closeRemoteCdp,
            onError: (reason) => warnings.push(`CDP render failed, fell back to HTTP: ${reason}`),
          });
          if (rendered) {
            rawHtml = rendered.html;
            finalUrl = rendered.url;
            statusCode = rendered.statusCode;
            screenshot = rendered.screenshotBase64;
            engine = 'cdp';
            rawBytes = Buffer.byteLength(rawHtml, 'utf8');
          }
        }
        if (rawHtml) {
          await assertSafeUrl(finalUrl, { allowPrivateNetwork: this.config.allowPrivateNetwork });
          assertUrlAllowedByPolicy(finalUrl, {
            allowedDomains: options.allowedDomains,
            prohibitedDomains: options.prohibitedDomains,
          });
        }
      }

      if (!rawHtml) {
        const fetched = await this.fetcher.fetch(targetUrl, {
          headers: options.headers,
          timeoutMs: options.timeout ?? this.config.defaultTimeoutMs,
          followRedirects: options.followRedirects ?? true,
          userAgent: options.userAgent,
        });
        finalUrl = fetched.finalUrl;
        assertUrlAllowedByPolicy(finalUrl, {
          allowedDomains: options.allowedDomains,
          prohibitedDomains: options.prohibitedDomains,
        });
        statusCode = fetched.statusCode;
        contentType = fetched.contentType;
        etag = fetched.headers.etag;
        lastModified = fetched.headers['last-modified'];
        rawBytes = fetched.body.byteLength;

        // If response is non-HTML (plain text / markdown / JSON), handle cleanly without HTML conversion
        const lowerCt = contentType.toLowerCase();
        if (
          lowerCt.includes('text/plain') ||
          lowerCt.includes('text/markdown') ||
          lowerCt.includes('application/json') ||
          lowerCt.includes('text/csv')
        ) {
          const textOut = lowerCt.includes('application/json')
            ? `\`\`\`json\n${prettyJson(fetched.text)}\n\`\`\``
            : fetched.text.trim();
          const mdBytes = Buffer.byteLength(textOut, 'utf8');
          const estRaw = estimateTokens(fetched.text);
          const estMd = estimateTokens(textOut);
          const metadata: DocumentMetadata = {
            sourceURL: targetUrl,
            url: finalUrl,
            statusCode,
            contentType,
            scrapeId,
            engine: 'http',
            wordCount: textOut.split(/\s+/).filter(Boolean).length,
            readingTimeMinutes: Math.max(
              1,
              Math.round((textOut.split(/\s+/).filter(Boolean).length / 220) * 10) / 10
            ),
            rawBytes,
            markdownBytes: mdBytes,
            estimatedRawTokens: estRaw,
            estimatedMarkdownTokens: estMd,
            tokenSavingsPercent:
              estRaw > 0 ? Math.max(0, Math.round(((estRaw - estMd) / estRaw) * 1000) / 10) : 0,
            contentHash: sha256(textOut),
            simHash: simHash64(textOut),
            durationMs: Date.now() - start,
          };
          const out: ScrapeResult = {
            success: statusCode >= 200 && statusCode < 400,
            metadata,
            ...(formats.includes('markdown') ? { markdown: textOut } : {}),
            ...(formats.includes('rawHtml') ? { rawHtml: fetched.text } : {}),
            ...(formats.includes('html') ? { html: fetched.text } : {}),
          };
          if (statusCode >= 400) out.error = `HTTP ${statusCode}`;
          this.recordUsage(
            'scrape',
            targetUrl,
            out.success ? 'success' : 'error',
            metadata.durationMs,
            rawBytes,
            mdBytes,
            false,
            'http'
          );
          return out;
        }

        rawHtml = fetched.text;

        // Auto-upgrade to Playwright or raw CDP if response looks like an empty JS shell
        if (useBrowserMode !== 'never' && browserInfo.available && looksLikeJsShell(rawHtml)) {
          await assertSafeUrl(finalUrl, { allowPrivateNetwork: this.config.allowPrivateNetwork });
          let upgradedHtml = '';
          let upgradedFinalUrl = finalUrl;
          if (browserInfo.kind === 'playwright') {
            const rendered = await renderWithBrowser({
              url: finalUrl,
              chromePath: this.config.chromePath,
              timeoutMs: options.timeout ?? this.config.defaultTimeoutMs,
              waitFor: options.waitFor ?? 400,
              userAgent: options.userAgent ?? this.config.defaultUserAgent,
              headers: options.headers,
              wantScreenshot,
              mobile: options.mobile,
              allowPrivateNetwork: this.config.allowPrivateNetwork,
              domainPolicy: {
                allowedDomains: options.allowedDomains,
                prohibitedDomains: options.prohibitedDomains,
              },
            });
            if (rendered) {
              upgradedHtml = rendered.html;
              upgradedFinalUrl = rendered.url;
              statusCode = rendered.statusCode;
              screenshot = rendered.screenshotBase64;
              engine = 'browser';
            }
          } else if (browserInfo.kind === 'cdp') {
            const rendered = await renderWithRawCdp({
              url: finalUrl,
              // Pass unredacted config URL (browserInfo.cdpUrl is redacted for safe display/doctor output)
              cdpUrl: this.config.cdpUrl,
              executablePath: browserInfo.executablePath,
              waitFor: options.waitFor ?? 400,
              wantScreenshot,
              allowPrivateNetwork: this.config.allowPrivateNetwork,
              domainPolicy: {
                allowedDomains: options.allowedDomains,
                prohibitedDomains: options.prohibitedDomains,
              },
              headers: this.config.cdpHeaders,
              interceptMode: this.config.cdpInterceptMode,
              allowInsecureCdp: this.config.allowInsecureCdp,
              closeRemoteCdp: this.config.closeRemoteCdp,
              onError: (reason) => warnings.push(`CDP render failed, kept HTTP result: ${reason}`),
            });
            if (rendered) {
              upgradedHtml = rendered.html;
              upgradedFinalUrl = rendered.url;
              statusCode = rendered.statusCode;
              screenshot = rendered.screenshotBase64;
              engine = 'cdp';
            }
          }
          if (upgradedHtml) {
            await assertSafeUrl(upgradedFinalUrl, { allowPrivateNetwork: this.config.allowPrivateNetwork });
            assertUrlAllowedByPolicy(upgradedFinalUrl, {
              allowedDomains: options.allowedDomains,
              prohibitedDomains: options.prohibitedDomains,
            });
            rawHtml = upgradedHtml;
            finalUrl = upgradedFinalUrl;
            rawBytes = Buffer.byteLength(rawHtml, 'utf8');
          }
        } else if (looksLikeJsShell(rawHtml) && !browserInfo.available) {
          warnings.push(
            'Page appears to be a client-side JavaScript app and no headless browser is installed. Attempted SPA hydration payload extraction.'
          );
        }
      }
    } catch (err) {
      const msg = (err as Error).message;
      this.recordUsage('scrape', targetUrl, 'error', Date.now() - start, 0, 0, false);
      return this.errorResult(scrapeId, targetUrl, msg, start, 0);
    }

    if (wantScreenshot && !screenshot) {
      warnings.push(
        'Screenshot requires optional Playwright + Chromium (install with `npm install playwright-core` and Chrome).'
      );
    }
    if (hasActions && engine !== 'browser') {
      warnings.push(
        'Page actions require Playwright browser mode. Use `interact` for Virtual DOM form/link navigation without Chrome.'
      );
    }

    const converted = convertHtmlToDocument(rawHtml, finalUrl, {
      onlyMainContent: options.onlyMainContent ?? true,
      includeTags: options.includeTags,
      excludeTags: options.excludeTags,
      includeFrontmatter: options.includeFrontmatter ?? false,
      removeBase64Images: options.removeBase64Images ?? true,
    });
    if (converted.hydrated && engine === 'http') {
      engine = 'http+hydration';
    }

    const markdownBytes = Buffer.byteLength(converted.markdown, 'utf8');
    const estimatedRawTokens = estimateTokens(rawHtml);
    const estimatedMarkdownTokens = estimateTokens(converted.markdown);
    const tokenSavingsPercent =
      estimatedRawTokens > 0
        ? Math.max(
            0,
            Math.round(((estimatedRawTokens - estimatedMarkdownTokens) / estimatedRawTokens) * 1000) / 10
          )
        : 0;

    const metadata: DocumentMetadata = {
      title: converted.metadata.title,
      description: converted.metadata.description,
      language: converted.metadata.language,
      sourceURL: targetUrl,
      url: finalUrl,
      statusCode,
      contentType,
      canonical: converted.metadata.canonical,
      author: converted.metadata.author,
      publishedTime: converted.metadata.publishedTime,
      modifiedTime: converted.metadata.modifiedTime,
      siteName: converted.metadata.siteName,
      keywords: converted.metadata.keywords,
      ogImage: converted.metadata.ogImage,
      favicon: converted.metadata.favicon,
      scrapeId,
      cached: false,
      engine,
      wordCount: converted.wordCount,
      readingTimeMinutes: converted.readingTimeMinutes,
      rawBytes,
      markdownBytes,
      estimatedRawTokens,
      estimatedMarkdownTokens,
      tokenSavingsPercent,
      contentHash: sha256(converted.markdown),
      simHash: simHash64(converted.markdown),
      durationMs: Date.now() - start,
      jsonLd: converted.metadata.jsonLd.length > 0 ? converted.metadata.jsonLd : undefined,
      warnings: warnings.length > 0 ? warnings : undefined,
    };

    const result: ScrapeResult = {
      success: statusCode >= 200 && statusCode < 400,
      metadata,
    };

    if (formats.includes('markdown')) result.markdown = converted.markdown;
    if (formats.includes('html')) result.html = converted.html;
    if (formats.includes('rawHtml')) result.rawHtml = rawHtml;
    if (formats.includes('links')) result.links = converted.links;
    if (formats.includes('images')) result.images = converted.images;
    if (formats.includes('summary')) result.summary = converted.summary;
    if (formats.includes('branding')) result.branding = extractBranding(rawHtml, finalUrl);
    if (formats.includes('ax')) {
      const axState = buildIndexedState(rawHtml, finalUrl, { includeContextText: true });
      result.ax = axState.text;
      result.axElements = axState.elements.map((e) => ({
        index: e.index,
        role: e.role,
        tag: e.tag,
        text: e.text,
        selector: e.selector,
        href: e.href,
        name: e.name,
        type: e.type,
      }));
    }
    if (formats.includes('screenshot') && screenshot) result.screenshot = screenshot;

    const extractCfg = options.extract ?? options.jsonOptions;
    const schema = options.schema ?? extractCfg?.schema;
    const prompt = options.prompt ?? extractCfg?.prompt;
    if (formats.includes('json') || schema) {
      const extracted = await extractStructuredData({
        config: this.config,
        html: rawHtml,
        markdown: converted.markdown,
        meta: { ...converted.metadata, url: finalUrl },
        schema,
        prompt,
        systemPrompt: extractCfg?.systemPrompt,
      });
      result.json = extracted.data;
      if (extracted.mode === 'heuristic') {
        warnings.push(
          'Structured JSON extracted using free local heuristics (JSON-LD/tables/meta/labels). Set OLLAMA_URL, OPENAI_API_KEY, or ANTHROPIC_API_KEY for LLM extraction.'
        );
      }
    }

    if (warnings.length > 0) {
      result.warning = warnings[0];
      result.warnings = warnings;
      result.metadata.warnings = warnings;
    }
    if (!result.success) {
      result.error = `HTTP ${statusCode}`;
    }

    if (result.success && (options.storeInCache ?? true) && cacheAllowed) {
      this.store.setCache(cacheKey, targetUrl, result, this.config.defaultCacheTtlMs, etag, lastModified);
    }

    this.recordUsage(
      'scrape',
      targetUrl,
      result.success ? 'success' : 'error',
      metadata.durationMs,
      rawBytes,
      markdownBytes,
      false,
      engine
    );

    return result;
  }

  private errorResult(
    scrapeId: string,
    url: string,
    error: string,
    start: number,
    statusCode: number
  ): ScrapeResult {
    return {
      success: false,
      error,
      metadata: {
        sourceURL: url,
        url,
        statusCode,
        scrapeId,
        engine: 'http',
        wordCount: 0,
        readingTimeMinutes: 0,
        rawBytes: 0,
        markdownBytes: 0,
        estimatedRawTokens: 0,
        estimatedMarkdownTokens: 0,
        tokenSavingsPercent: 0,
        contentHash: '',
        durationMs: Date.now() - start,
        error,
      },
    };
  }

  private recordUsage(
    operation: string,
    target: string,
    status: 'success' | 'error',
    durationMs: number,
    rawBytes: number,
    markdownBytes: number,
    cacheHit: boolean,
    engine?: string
  ): void {
    this.store.recordUsage({
      operation,
      target,
      status,
      durationMs,
      rawBytes,
      markdownBytes,
      estimatedRawTokens: Math.round(rawBytes / 4),
      estimatedMarkdownTokens: Math.round(markdownBytes / 4),
      cacheHit,
      engine,
      createdAt: new Date().toISOString(),
    });
  }
}

function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}
