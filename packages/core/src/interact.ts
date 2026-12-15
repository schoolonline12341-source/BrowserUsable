import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import { SmartFetcher, parseSetCookies } from './fetcher.js';
import { convertHtmlToDocument, resolveAbsUrl } from './markdown.js';
import { normalizeUrl } from './security.js';
import type { BrowserUsableStore } from './store.js';
import type {
  BrowserUsableConfig,
  InteractRequest,
  InteractResult,
  InteractSessionState,
  ScrapeAction,
} from './types.js';

interface LiveVirtualPage {
  state: InteractSessionState;
  html: string;
  lastMarkdown: string;
}

export class InteractService {
  private sessions = new Map<string, LiveVirtualPage>();

  constructor(
    private readonly config: BrowserUsableConfig,
    private readonly fetcher: SmartFetcher,
    private readonly store: BrowserUsableStore
  ) {}

  private extractFormsAndElements(html: string, baseUrl: string): {
    forms: NonNullable<InteractResult['forms']>;
    interactiveElements: NonNullable<InteractResult['interactiveElements']>;
  } {
    const $ = cheerio.load(html);
    const forms: NonNullable<InteractResult['forms']> = [];
    $('form').each((idx, f) => {
      const actionRaw = $(f).attr('action') || baseUrl;
      const action = resolveAbsUrl(actionRaw, baseUrl) ?? baseUrl;
      const method = ($(f).attr('method') || 'GET').toUpperCase();
      const fields: NonNullable<InteractResult['forms']>[number]['fields'] = [];
      $(f)
        .find('input, select, textarea')
        .each((_, inp) => {
          const name = $(inp).attr('name');
          if (!name) return;
          fields.push({
            name,
            type: ($(inp).attr('type') || inp.tagName.toLowerCase()).toLowerCase(),
            value: $(inp).attr('value'),
            placeholder: $(inp).attr('placeholder'),
          });
        });
      forms.push({
        id: $(f).attr('id'),
        name: $(f).attr('name') || `form-${idx}`,
        action,
        method,
        fields,
      });
    });

    const interactiveElements: NonNullable<InteractResult['interactiveElements']> = [];
    $('a[href], button, input[type="submit"], input[type="text"], input[type="search"], input[type="email"]').each((i, el) => {
      if (interactiveElements.length >= 60) return;
      const tag = el.tagName.toLowerCase();
      const id = $(el).attr('id');
      const name = $(el).attr('name');
      const text = (
        $(el).text().replace(/\s+/g, ' ').trim() ||
        $(el).attr('aria-label') ||
        $(el).attr('placeholder') ||
        $(el).attr('value') ||
        ''
      ).slice(0, 80);
      const href = tag === 'a' ? resolveAbsUrl($(el).attr('href'), baseUrl) : undefined;
      const selector = id
        ? `#${id}`
        : name
        ? `${tag}[name="${name}"]`
        : href
        ? `a[href="${$(el).attr('href')}"]`
        : `${tag}:nth-of-type(${i + 1})`;
      interactiveElements.push({
        index: interactiveElements.length + 1,
        tag,
        text,
        href,
        selector,
        type: $(el).attr('type'),
      });
    });

    return { forms, interactiveElements };
  }

  private async loadUrlIntoSession(
    session: LiveVirtualPage,
    rawUrl: string,
    opts: { method?: string; body?: URLSearchParams; pushHistory?: boolean } = {}
  ): Promise<void> {
    const res = await this.fetcher.fetch(rawUrl, {
      method: opts.method ?? 'GET',
      body: opts.body,
      cookies: session.state.cookies,
      timeoutMs: this.config.defaultTimeoutMs,
      headers: opts.method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : undefined,
    });
    session.state.cookies = parseSetCookies(res.setCookies, session.state.cookies);
    session.state.url = res.finalUrl;
    session.html = res.text;
    const conv = convertHtmlToDocument(res.text, res.finalUrl, { onlyMainContent: true });
    session.state.title = conv.metadata.title;
    session.lastMarkdown = conv.markdown;

    if (opts.pushHistory !== false) {
      session.state.history = session.state.history.slice(0, session.state.historyIndex + 1);
      session.state.history.push(res.finalUrl);
      session.state.historyIndex = session.state.history.length - 1;
    }
    session.state.updatedAt = new Date().toISOString();
    this.store.saveSession(session.state);
  }

  private promptToActions(prompt: string, session: LiveVirtualPage): ScrapeAction[] {
    const p = prompt.trim();
    const actions: ScrapeAction[] = [];

    const gotoMatch = p.match(/(?:go to|navigate to|open|visit)\s+(https?:\/\/\S+|\S+\.\S+)/i);
    if (gotoMatch) {
      actions.push({ type: 'navigate', url: normalizeUrl(gotoMatch[1]) });
      return actions;
    }
    if (/^(?:go\s+)?back$/i.test(p)) {
      if (session.state.historyIndex > 0) {
        const target = session.state.history[session.state.historyIndex - 1];
        actions.push({ type: 'navigate', url: target });
      }
      return actions;
    }

    const searchMatch = p.match(/search\s+(?:for\s+)?["']?([^"'\n]+)["']?/i);
    if (searchMatch) {
      const q = searchMatch[1].trim();
      const $ = cheerio.load(session.html);
      const input = $('input[type="search"], input[name*="q" i], input[name*="search" i], input[type="text"]').first();
      const name = input.attr('name');
      const id = input.attr('id');
      if (id || name) {
        actions.push({ type: 'fill', selector: id ? `#${id}` : `input[name="${name}"]`, text: q });
        actions.push({ type: 'submit', selector: 'form' });
      }
      return actions;
    }

    const fillMatch = p.match(/(?:fill|type|enter)\s+["']?([^"']+)["']?\s+(?:with|in|into)\s+["']?([^"']+)["']?/i);
    if (fillMatch) {
      actions.push({ type: 'fill', selector: fillMatch[1].trim(), text: fillMatch[2].trim() });
      return actions;
    }

    const clickMatch = p.match(/click\s+(?:on\s+)?(?:the\s+)?["']?([^"'\n]+)["']?/i);
    if (clickMatch) {
      const target = clickMatch[1].trim();
      // If it looks like a CSS selector, use directly; otherwise match link/button text
      if (/^[#.[]/.test(target)) {
        actions.push({ type: 'click', selector: target });
      } else {
        const $ = cheerio.load(session.html);
        const lower = target.toLowerCase();
        let foundSel: string | undefined;
        $('a[href], button, input[type="submit"]').each((_, el) => {
          if (foundSel) return;
          const label = ($(el).text() || $(el).attr('value') || $(el).attr('aria-label') || '').toLowerCase().trim();
          if (label === lower || label.includes(lower)) {
            const href = $(el).attr('href');
            const id = $(el).attr('id');
            foundSel = id ? `#${id}` : href ? `a[href="${href}"]` : $(el).prop('tagName')?.toLowerCase();
          }
        });
        if (foundSel) actions.push({ type: 'click', selector: foundSel });
      }
      return actions;
    }

    return actions;
  }

  async interact(req: InteractRequest): Promise<InteractResult> {
    let scrapeId = req.scrapeId;
    let session = scrapeId ? this.sessions.get(scrapeId) : undefined;

    if (!session && scrapeId) {
      // Restore persisted session state if server restarted
      const saved = this.store.getSession(scrapeId);
      if (saved) {
        session = { state: saved, html: '', lastMarkdown: '' };
        await this.loadUrlIntoSession(session, saved.url, { pushHistory: false });
        this.sessions.set(scrapeId, session);
      }
    }

    if (!session) {
      if (!req.url) {
        return {
          success: false,
          scrapeId: scrapeId ?? '',
          url: '',
          mode: 'virtual-dom',
          output: '',
          actionsExecuted: [],
          error: 'Provide either "url" to start a new session or a valid "scrapeId" to continue one.',
        };
      }
      scrapeId = scrapeId ?? crypto.randomUUID();
      const now = new Date().toISOString();
      const startUrl = normalizeUrl(req.url);
      session = {
        state: {
          scrapeId,
          url: startUrl,
          mode: 'virtual-dom',
          history: [],
          historyIndex: -1,
          createdAt: now,
          updatedAt: now,
          cookies: {},
        },
        html: '',
        lastMarkdown: '',
      };
      try {
        await this.loadUrlIntoSession(session, startUrl, { pushHistory: true });
      } catch (err) {
        return {
          success: false,
          scrapeId,
          url: startUrl,
          mode: 'virtual-dom',
          output: '',
          actionsExecuted: [],
          error: (err as Error).message,
        };
      }
      this.sessions.set(scrapeId, session);
    }

    const actionsExecuted: string[] = [];
    const warnings: string[] = [];
    const pendingFormValues = new Map<string, string>();
    const actionList: ScrapeAction[] = [...(req.actions ?? [])];

    if (req.prompt && actionList.length === 0) {
      const derived = this.promptToActions(req.prompt, session);
      if (derived.length === 0) {
        warnings.push(`Could not map prompt "${req.prompt}" directly to a Virtual DOM action; returning current page state and interactive elements.`);
      } else {
        actionList.push(...derived);
      }
    }

    if (req.code) {
      warnings.push('Arbitrary JS code execution requires optional Playwright browser mode; inspect `forms` and `interactiveElements` or pass structured `actions[]`.');
    }

    let outputLines: string[] = [];

    for (const action of actionList) {
      try {
        if (action.type === 'navigate' && action.url) {
          const next = resolveAbsUrl(action.url, session.state.url) ?? normalizeUrl(action.url);
          await this.loadUrlIntoSession(session, next, { pushHistory: true });
          actionsExecuted.push(`navigate(${next})`);
          outputLines.push(`Navigated to ${session.state.url} — "${session.state.title ?? ''}"`);
        } else if (action.type === 'fill' || action.type === 'write') {
          if (action.selector) {
            const $ = cheerio.load(session.html);
            const el = $(action.selector).first();
            const fieldName = el.attr('name') || action.selector.replace(/^[#.]/, '');
            pendingFormValues.set(fieldName, action.text ?? action.value ?? '');
            actionsExecuted.push(`fill(${fieldName})`);
            outputLines.push(`Filled "${fieldName}" with "${action.text ?? action.value ?? ''}"`);
          }
        } else if (action.type === 'click' && action.selector) {
          const $ = cheerio.load(session.html);
          const el = $(action.selector).first();
          if (el.length === 0) {
            warnings.push(`Selector not found: ${action.selector}`);
            continue;
          }
          const href = el.attr('href');
          if (href) {
            const next = resolveAbsUrl(href, session.state.url);
            if (next) {
              await this.loadUrlIntoSession(session, next, { pushHistory: true });
              actionsExecuted.push(`click(${action.selector}) -> ${next}`);
              outputLines.push(`Clicked link -> ${session.state.url}`);
              continue;
            }
          }
          // Clicking submit button submits parent form
          const parentForm = el.closest('form');
          if (parentForm.length > 0) {
            await this.submitForm(session, $, parentForm, pendingFormValues);
            actionsExecuted.push(`click-submit(${action.selector}) -> ${session.state.url}`);
            outputLines.push(`Submitted form -> ${session.state.url}`);
          } else {
            actionsExecuted.push(`click(${action.selector})`);
            outputLines.push(`Clicked "${el.text().trim()}" (no href/form target in Virtual DOM mode)`);
          }
        } else if (action.type === 'submit') {
          const $ = cheerio.load(session.html);
          const form = action.selector ? $(action.selector).first() : $('form').first();
          if (form.length === 0) {
            warnings.push('No form found to submit.');
            continue;
          }
          await this.submitForm(session, $, form, pendingFormValues);
          actionsExecuted.push(`submit(${action.selector ?? 'form'}) -> ${session.state.url}`);
          outputLines.push(`Submitted form -> ${session.state.url}`);
        } else if (action.type === 'wait') {
          const ms = Math.min(action.milliseconds ?? 200, 2000);
          await new Promise((r) => setTimeout(r, ms));
          actionsExecuted.push(`wait(${ms})`);
        } else if (action.type === 'scroll') {
          actionsExecuted.push(`scroll(${action.direction ?? 'down'})`);
          outputLines.push('Full document already loaded in Virtual DOM mode.');
        }
      } catch (err) {
        warnings.push(`Action "${action.type}" failed: ${(err as Error).message}`);
      }
    }

    const { forms, interactiveElements } = this.extractFormsAndElements(session.html, session.state.url);
    if (outputLines.length === 0) {
      outputLines = [
        `Session active at ${session.state.url} (${session.state.title ?? 'Untitled'}). Found ${forms.length} form(s) and ${interactiveElements.length} interactive element(s).`,
      ];
    }

    this.store.recordUsage({
      operation: 'interact',
      target: session.state.url,
      status: 'success',
      durationMs: 0,
      rawBytes: session.html.length,
      markdownBytes: session.lastMarkdown.length,
      estimatedRawTokens: Math.round(session.html.length / 4),
      estimatedMarkdownTokens: Math.round(session.lastMarkdown.length / 4),
      cacheHit: false,
      engine: 'virtual-dom',
      createdAt: new Date().toISOString(),
    });

    return {
      success: true,
      scrapeId: session.state.scrapeId,
      url: session.state.url,
      title: session.state.title,
      mode: 'virtual-dom',
      output: outputLines.join('\n'),
      markdown: session.lastMarkdown.slice(0, 12_000),
      forms,
      interactiveElements,
      actionsExecuted,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  private async submitForm(
    session: LiveVirtualPage,
    $: cheerio.CheerioAPI,
    form: ReturnType<cheerio.CheerioAPI>,
    overrides: Map<string, string>
  ): Promise<void> {
    const actionRaw = form.attr('action') || session.state.url;
    const actionUrl = resolveAbsUrl(actionRaw, session.state.url) ?? session.state.url;
    const method = (form.attr('method') || 'GET').toUpperCase();
    const params = new URLSearchParams();

    form.find('input, select, textarea').each((_, el) => {
      const name = $(el).attr('name');
      if (!name) return;
      const type = ($(el).attr('type') || '').toLowerCase();
      if (type === 'submit' || type === 'button' || type === 'reset') return;
      const val = overrides.has(name) ? overrides.get(name)! : $(el).attr('value') ?? '';
      params.append(name, val);
    });
    for (const [k, v] of overrides.entries()) {
      if (!params.has(k)) params.append(k, v);
    }

    if (method === 'POST') {
      await this.loadUrlIntoSession(session, actionUrl, { method: 'POST', body: params, pushHistory: true });
    } else {
      const u = new URL(actionUrl);
      params.forEach((v, k) => u.searchParams.set(k, v));
      await this.loadUrlIntoSession(session, u.toString(), { method: 'GET', pushHistory: true });
    }
  }

  stop(scrapeId: string): boolean {
    const existed = this.sessions.has(scrapeId) || Boolean(this.store.getSession(scrapeId));
    this.sessions.delete(scrapeId);
    this.store.deleteSession(scrapeId);
    return existed;
  }

  getState(scrapeId: string): InteractSessionState | null {
    return this.sessions.get(scrapeId)?.state ?? this.store.getSession(scrapeId);
  }
}
