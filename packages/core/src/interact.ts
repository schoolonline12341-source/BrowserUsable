import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import { buildIndexedState, diffIndexedStates, type IndexedElement, type IndexedPageState } from './ax.js';
import { detectBrowser } from './browser.js';
import { CdpInteractManager, type CdpSessionSummary } from './cdp-interact.js';
import { normalizeCookieJar } from './cookies.js';
import {
  assertUrlAllowedByPolicy,
  redactSecrets,
  resolveScopedSecret,
  type DomainPolicy,
  type SecretVault,
} from './domains.js';
import { SmartFetcher } from './fetcher.js';
import { convertHtmlToDocument, resolveAbsUrl } from './markdown.js';
import { normalizeUrl } from './security.js';
import type { BrowserUsableStore } from './store.js';
import type {
  ActionTraceEntry,
  BrowserProfile,
  BrowserUsableConfig,
  InteractRequest,
  InteractResult,
  InteractSessionState,
  InteractTabSummary,
  ScrapeAction,
} from './types.js';

interface LiveTab {
  id: string;
  url: string;
  title?: string;
  html: string;
  lastMarkdown: string;
  indexedState?: IndexedPageState;
  history: string[];
  historyIndex: number;
  /** Non-secret pending form inputs (persisted across calls, cleared on navigation/submit). */
  pendingFormValues: Map<string, string>;
  /** Secret pending form inputs (fill_secret / <secret:...>). Strictly in memory; never persisted or exposed. */
  pendingSecretValues: Map<string, string>;
}

interface LiveVirtualSession {
  state: InteractSessionState;
  tabs: Map<string, LiveTab>;
  activeTabId: string;
  actionLog: ActionTraceEntry[];
  tabCounter: number;
}

const SECRET_TOKEN_RE = /<secret:([a-zA-Z0-9_.-]+)>/g;

export class InteractService {
  private sessions = new Map<string, LiveVirtualSession>();
  private readonly cdpManager: CdpInteractManager;

  constructor(
    private readonly config: BrowserUsableConfig,
    private readonly fetcher: SmartFetcher,
    private readonly store: BrowserUsableStore,
    cdpManager?: CdpInteractManager
  ) {
    this.cdpManager = cdpManager ?? new CdpInteractManager(config, store);
  }

  private persistSession(session: LiveVirtualSession): void {
    const activeTab = session.tabs.get(session.activeTabId);
    session.state.activeTabId = session.activeTabId;
    session.state.url = activeTab?.url ?? session.state.url;
    session.state.title = activeTab?.title ?? session.state.title;
    session.state.history = activeTab?.history ?? session.state.history;
    session.state.historyIndex = activeTab?.historyIndex ?? session.state.historyIndex;
    session.state.tabs = [...session.tabs.values()].map((t) => ({
      id: t.id,
      url: t.url,
      title: t.title,
      history: t.history.slice(-20),
      historyIndex: Math.min(t.historyIndex, 19),
      ...(t.pendingFormValues.size > 0
        ? { pendingFormValues: Object.fromEntries(t.pendingFormValues.entries()) }
        : {}),
    }));
    session.state.actionLog = session.actionLog.slice(-100);
    session.state.updatedAt = new Date().toISOString();
    this.store.saveSession(session.state);

    if (session.state.profile) {
      const existing = this.store.getProfile(session.state.profile);
      const profile: BrowserProfile = {
        name: session.state.profile,
        cookies: normalizeCookieJar(session.state.cookies, session.state.url),
        lastUrl: session.state.url,
        createdAt: existing?.createdAt ?? session.state.updatedAt,
        updatedAt: session.state.updatedAt,
      };
      this.store.saveProfile(profile);
    }
  }

  private getTabSummaries(session: LiveVirtualSession): InteractTabSummary[] {
    return [...session.tabs.values()].map((t) => ({
      id: t.id,
      url: t.url,
      title: t.title,
      active: t.id === session.activeTabId,
    }));
  }

  private getPolicy(session: LiveVirtualSession, req: InteractRequest): DomainPolicy {
    return {
      allowedDomains: req.allowedDomains ?? session.state.allowedDomains,
      prohibitedDomains: req.prohibitedDomains ?? session.state.prohibitedDomains,
    };
  }

  private async loadUrlIntoTab(
    session: LiveVirtualSession,
    tab: LiveTab,
    rawUrl: string,
    policy: DomainPolicy,
    opts: { method?: string; body?: URLSearchParams; pushHistory?: boolean } = {}
  ): Promise<void> {
    assertUrlAllowedByPolicy(rawUrl, policy);

    const res = await this.fetcher.fetch(rawUrl, {
      method: opts.method ?? 'GET',
      body: opts.body,
      cookies: session.state.cookies,
      timeoutMs: this.config.defaultTimeoutMs,
      headers: opts.method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : undefined,
    });

    // Re-check final URL after redirects so redirects cannot escape domain allow/prohibit policy
    assertUrlAllowedByPolicy(res.finalUrl, policy);

    // Use per-hop cookie jar computed inside SmartFetcher so redirect hops attribute Set-Cookie
    // strictly to each hop's own origin (never res.finalUrl).
    session.state.cookies = res.cookies;
    tab.url = res.finalUrl;
    tab.html = res.text;

    const conv = convertHtmlToDocument(res.text, res.finalUrl, { onlyMainContent: true });
    tab.title = conv.metadata.title;
    tab.lastMarkdown = conv.markdown;
    tab.indexedState = buildIndexedState(res.text, res.finalUrl, { includeContextText: true });

    if (opts.pushHistory !== false) {
      // Clear pending form values and in-memory secrets on any navigation so values cannot leak to the next page
      tab.pendingFormValues.clear();
      tab.pendingSecretValues.clear();
      tab.history = tab.history.slice(0, tab.historyIndex + 1);
      tab.history.push(res.finalUrl);
      tab.historyIndex = tab.history.length - 1;
    }

    this.persistSession(session);
  }

  private promptToActions(prompt: string, tab: LiveTab): ScrapeAction[] {
    const p = prompt.trim();
    const actions: ScrapeAction[] = [];

    const gotoMatch = p.match(/(?:go to|navigate to|open|visit)\s+(https?:\/\/\S+|\S+\.\S+)/i);
    if (gotoMatch) {
      actions.push({ type: 'navigate', url: normalizeUrl(gotoMatch[1]) });
      return actions;
    }
    if (/^(?:go\s+)?back$/i.test(p)) {
      if (tab.historyIndex > 0) {
        actions.push({ type: 'navigate', url: tab.history[tab.historyIndex - 1] });
      }
      return actions;
    }

    // Direct indexed actions: "click 3", "click [3]", "fill 2 with hello"
    const clickIdxMatch = p.match(/^(?:click|press|open)\s+\[?(\d+)\]?$/i);
    if (clickIdxMatch) {
      actions.push({ type: 'click', index: Number(clickIdxMatch[1]) });
      return actions;
    }
    const fillIdxMatch = p.match(/^(?:fill|type|enter)\s+\[?(\d+)\]?\s+(?:with\s+)?["']?([^"'\n]+)["']?$/i);
    if (fillIdxMatch) {
      actions.push({ type: 'fill', index: Number(fillIdxMatch[1]), text: fillIdxMatch[2].trim() });
      return actions;
    }

    const searchMatch = p.match(/search\s+(?:for\s+)?["']?([^"'\n]+)["']?/i);
    if (searchMatch) {
      const q = searchMatch[1].trim();
      const inputEl = tab.indexedState?.elements.find(
        (e) =>
          e.role === 'searchbox' ||
          (e.role === 'textbox' && /q|search|query/i.test(`${e.name ?? ''} ${e.placeholder ?? ''}`))
      );
      if (inputEl) {
        actions.push({ type: 'fill', index: inputEl.index, text: q });
        actions.push({ type: 'submit', index: inputEl.index });
      } else {
        const $ = cheerio.load(tab.html);
        const input = $(
          'input[type="search"], input[name*="q" i], input[name*="search" i], input[type="text"]'
        ).first();
        const name = input.attr('name');
        const id = input.attr('id');
        if (id || name) {
          actions.push({ type: 'fill', selector: id ? `#${id}` : `input[name="${name}"]`, text: q });
          actions.push({ type: 'submit', selector: 'form' });
        }
      }
      return actions;
    }

    const fillMatch = p.match(
      /(?:fill|type|enter)\s+["']?([^"']+)["']?\s+(?:with|in|into)\s+["']?([^"']+)["']?/i
    );
    if (fillMatch) {
      actions.push({ type: 'fill', selector: fillMatch[1].trim(), text: fillMatch[2].trim() });
      return actions;
    }

    const clickMatch = p.match(/click\s+(?:on\s+)?(?:the\s+)?["']?([^"'\n]+)["']?/i);
    if (clickMatch) {
      const target = clickMatch[1].trim();
      if (/^[#.[]/.test(target)) {
        actions.push({ type: 'click', selector: target });
      } else {
        const lower = target.toLowerCase();
        const elMatch = tab.indexedState?.elements.find(
          (e) => e.text.toLowerCase() === lower || e.text.toLowerCase().includes(lower)
        );
        if (elMatch) {
          actions.push({ type: 'click', index: elMatch.index });
        }
      }
      return actions;
    }

    return actions;
  }

  private resolveElement(tab: LiveTab, action: ScrapeAction): IndexedElement | undefined {
    if (action.index !== undefined && tab.indexedState) {
      return tab.indexedState.elements.find((e) => e.index === action.index);
    }
    if (action.selector && tab.indexedState) {
      return tab.indexedState.elements.find((e) => e.selector === action.selector);
    }
    return undefined;
  }

  private interpolateSecrets(
    raw: string,
    vault: SecretVault | undefined,
    currentUrl: string
  ): { resolved: string; redactedDisplay: string; error?: string } {
    if (!raw.includes('<secret:')) {
      return { resolved: raw, redactedDisplay: raw };
    }
    let error: string | undefined;
    const resolved = raw.replace(SECRET_TOKEN_RE, (_match, key: string) => {
      const val = resolveScopedSecret(vault, key, currentUrl);
      if (val === null) {
        error = `Secret "${key}" is unavailable or not authorized for URL "${currentUrl}".`;
        return _match;
      }
      return val;
    });
    return { resolved, redactedDisplay: raw, error };
  }

  private sanitizeActionForLog(action: ScrapeAction, vault: SecretVault | undefined): ScrapeAction {
    if (action.type === 'fill_secret') {
      return {
        type: 'fill_secret',
        index: action.index,
        selector: action.selector,
        secretKey: action.secretKey,
        value: `<secret:${action.secretKey ?? 'redacted'}>`,
      };
    }
    return {
      ...action,
      text: action.text ? redactSecrets(action.text, vault) : undefined,
      value: action.value ? redactSecrets(action.value, vault) : undefined,
    };
  }

  async interact(req: InteractRequest): Promise<InteractResult> {
    let sessionId = req.sessionId;
    if (sessionId && this.cdpManager.hasSession(sessionId)) {
      return this.cdpManager.interact(req);
    }
    const requestedBackend = req.backend ?? 'virtual-dom';
    if (!sessionId || (!this.sessions.has(sessionId) && !this.store.getSession(sessionId))) {
      if (requestedBackend === 'cdp') {
        return this.cdpManager.interact(req);
      }
      if (requestedBackend === 'auto' && this.config.cdpUrl) {
        const info = await detectBrowser(this.config.chromePath, false, this.config.cdpUrl, {
          allowInsecureCdp: this.config.allowInsecureCdp,
        });
        if (info.available && info.kind === 'cdp') {
          return this.cdpManager.interact(req);
        }
      }
    } else {
      const saved = this.store.getSession(sessionId);
      if (saved?.mode === 'cdp' || (requestedBackend === 'cdp' && !this.sessions.has(sessionId))) {
        return this.cdpManager.interact(req);
      }
    }

    let session = sessionId ? this.sessions.get(sessionId) : undefined;
    const vault = req.secrets;
    const warnings: string[] = [];

    if (!session && sessionId) {
      // Restore persisted session state (including tabs & cookies) after restart
      const saved = this.store.getSession(sessionId);
      if (saved) {
        const tabs = new Map<string, LiveTab>();
        const savedTabs =
          saved.tabs && saved.tabs.length > 0
            ? saved.tabs
            : [
                {
                  id: 'tab-1',
                  url: saved.url,
                  title: saved.title,
                  history: saved.history,
                  historyIndex: saved.historyIndex,
                  pendingFormValues: undefined,
                },
              ];
        for (const st of savedTabs) {
          tabs.set(st.id, {
            id: st.id,
            url: st.url,
            title: st.title,
            html: '',
            lastMarkdown: '',
            history: [...st.history],
            historyIndex: st.historyIndex,
            pendingFormValues: new Map(Object.entries(st.pendingFormValues ?? {})),
            pendingSecretValues: new Map(),
          });
        }
        saved.cookies = normalizeCookieJar(saved.cookies, saved.url);
        const activeTabId =
          saved.activeTabId && tabs.has(saved.activeTabId) ? saved.activeTabId : savedTabs[0].id;
        session = {
          state: saved,
          tabs,
          activeTabId,
          actionLog: saved.actionLog ? [...saved.actionLog] : [],
          tabCounter: savedTabs.length,
        };
        const activeTab = tabs.get(activeTabId)!;
        const policy: DomainPolicy = {
          allowedDomains: req.allowedDomains ?? saved.allowedDomains,
          prohibitedDomains: req.prohibitedDomains ?? saved.prohibitedDomains,
        };
        try {
          await this.loadUrlIntoTab(session, activeTab, activeTab.url, policy, { pushHistory: false });
        } catch (err) {
          warnings.push(`Failed to reload restored tab: ${(err as Error).message}`);
        }
        this.sessions.set(sessionId, session);
      }
    }

    if (!session) {
      if (!req.url) {
        return {
          success: false,
          sessionId: sessionId ?? '',
          url: '',
          mode: 'virtual-dom',
          output: '',
          actionsExecuted: [],
          error: 'Provide either "url" to start a new session or a valid "sessionId" to continue one.',
        };
      }
      sessionId = sessionId ?? crypto.randomUUID();
      const now = new Date().toISOString();
      let startUrl: string;
      try {
        startUrl = normalizeUrl(req.url);
        assertUrlAllowedByPolicy(startUrl, {
          allowedDomains: req.allowedDomains,
          prohibitedDomains: req.prohibitedDomains,
        });
      } catch (err) {
        return {
          success: false,
          sessionId,
          url: req.url,
          mode: 'virtual-dom',
          output: '',
          actionsExecuted: [],
          error: (err as Error).message,
        };
      }

      // Load named persistent cookie profile if requested
      const existingProfile = req.profile ? this.store.getProfile(req.profile) : null;
      const initialTab: LiveTab = {
        id: 'tab-1',
        url: startUrl,
        html: '',
        lastMarkdown: '',
        history: [],
        historyIndex: -1,
        pendingFormValues: new Map(),
        pendingSecretValues: new Map(),
      };
      session = {
        state: {
          sessionId,
          url: startUrl,
          mode: 'virtual-dom',
          history: [],
          historyIndex: -1,
          createdAt: now,
          updatedAt: now,
          cookies: existingProfile
            ? normalizeCookieJar(existingProfile.cookies, existingProfile.lastUrl ?? startUrl)
            : [],
          profile: req.profile,
          allowedDomains: req.allowedDomains,
          prohibitedDomains: req.prohibitedDomains,
        },
        tabs: new Map([[initialTab.id, initialTab]]),
        activeTabId: initialTab.id,
        actionLog: [],
        tabCounter: 1,
      };

      try {
        await this.loadUrlIntoTab(session, initialTab, startUrl, this.getPolicy(session, req), {
          pushHistory: true,
        });
      } catch (err) {
        return {
          success: false,
          sessionId,
          url: startUrl,
          mode: 'virtual-dom',
          output: '',
          actionsExecuted: [],
          error: (err as Error).message,
        };
      }
      this.sessions.set(sessionId, session);
    }

    // Update session-level domain policy if caller narrowed/updated it
    if (req.allowedDomains !== undefined) session.state.allowedDomains = req.allowedDomains;
    if (req.prohibitedDomains !== undefined) session.state.prohibitedDomains = req.prohibitedDomains;
    if (req.profile !== undefined) session.state.profile = req.profile;

    const policy = this.getPolicy(session, req);
    const actionsExecuted: string[] = [];
    let outputLines: string[] = [];

    // Handle multi-tab lifecycle requests first
    if (req.tabAction === 'new') {
      session.tabCounter += 1;
      const newId = `tab-${session.tabCounter}`;
      let targetUrl = session.tabs.get(session.activeTabId)?.url ?? '';
      if (req.url) {
        try {
          targetUrl = normalizeUrl(req.url);
        } catch (err) {
          return {
            success: false,
            sessionId: session.state.sessionId,
            url: '',
            mode: 'virtual-dom',
            output: '',
            actionsExecuted: [],
            error: (err as Error).message,
          };
        }
      }
      if (!targetUrl) {
        return {
          success: false,
          sessionId: session.state.sessionId,
          url: '',
          mode: 'virtual-dom',
          output: '',
          actionsExecuted: [],
          error: 'Provide "url" when opening a new tab.',
        };
      }
      const newTab: LiveTab = {
        id: newId,
        url: targetUrl,
        html: '',
        lastMarkdown: '',
        history: [],
        historyIndex: -1,
        pendingFormValues: new Map(),
        pendingSecretValues: new Map(),
      };
      try {
        await this.loadUrlIntoTab(session, newTab, targetUrl, policy, { pushHistory: true });
        session.tabs.set(newId, newTab);
        session.activeTabId = newId;
        this.persistSession(session);
        actionsExecuted.push(`tab.new(${newId}, ${newTab.url})`);
        outputLines.push(`Opened new tab ${newId} at ${newTab.url}`);
      } catch (err) {
        warnings.push(`Failed to open new tab: ${(err as Error).message}`);
      }
    } else if (req.tabAction === 'switch' && req.tabId) {
      const target = session.tabs.get(req.tabId);
      if (!target) {
        warnings.push(`Tab not found: ${req.tabId}`);
      } else {
        session.activeTabId = target.id;
        if (!target.html) {
          try {
            await this.loadUrlIntoTab(session, target, target.url, policy, { pushHistory: false });
          } catch (err) {
            warnings.push(`Failed to reload tab ${target.id}: ${(err as Error).message}`);
          }
        }
        this.persistSession(session);
        actionsExecuted.push(`tab.switch(${target.id})`);
        outputLines.push(`Switched to tab ${target.id} (${target.url})`);
      }
    } else if (req.tabAction === 'close' && req.tabId) {
      if (session.tabs.size <= 1) {
        warnings.push('Cannot close the last remaining tab; call stopInteract to end the session.');
      } else if (session.tabs.delete(req.tabId)) {
        if (session.activeTabId === req.tabId) {
          session.activeTabId = [...session.tabs.keys()][0];
        }
        this.persistSession(session);
        actionsExecuted.push(`tab.close(${req.tabId})`);
        outputLines.push(`Closed tab ${req.tabId}`);
      } else {
        warnings.push(`Tab not found: ${req.tabId}`);
      }
    }

    const activeTab = session.tabs.get(session.activeTabId)!;
    const prevState = activeTab.indexedState;
    const pendingFormValues = activeTab.pendingFormValues;
    const pendingSecretValues = activeTab.pendingSecretValues;
    const actionList: ScrapeAction[] = [...(req.actions ?? [])];

    if (req.prompt && actionList.length === 0) {
      const derived = this.promptToActions(req.prompt, activeTab);
      if (derived.length === 0) {
        warnings.push(
          `Could not map prompt "${req.prompt}" directly to a Virtual DOM action; returning indexed AX state.`
        );
      } else {
        actionList.push(...derived);
      }
    }

    if (req.code) {
      warnings.push(
        'Arbitrary host code execution is disabled for safety. Use structured indexed `actions[]` (click/fill/fill_secret/submit/navigate by `index` or `selector`).'
      );
    }

    for (const action of actionList) {
      try {
        if (action.type === 'navigate' && action.url) {
          const next = resolveAbsUrl(action.url, activeTab.url) ?? normalizeUrl(action.url);
          await this.loadUrlIntoTab(session, activeTab, next, policy, { pushHistory: true });
          const summary = `Navigated to ${activeTab.url} — "${activeTab.title ?? ''}"`;
          actionsExecuted.push(`navigate(${next})`);
          outputLines.push(summary);
          session.actionLog.push({
            timestamp: new Date().toISOString(),
            tabId: activeTab.id,
            action: this.sanitizeActionForLog(action, vault),
            resultUrl: activeTab.url,
            summary,
          });
        } else if (action.type === 'fill_secret') {
          const el = this.resolveElement(activeTab, action);
          const fieldName =
            el?.name ||
            action.selector?.replace(/^[#.]/, '') ||
            (action.index ? `index-${action.index}` : '');
          const secretKey = action.secretKey ?? action.text ?? action.value ?? '';
          if (!fieldName || !secretKey) {
            warnings.push('fill_secret requires a target ("index" or "selector") and "secretKey".');
            continue;
          }
          const secretVal = resolveScopedSecret(vault, secretKey, activeTab.url);
          if (secretVal === null) {
            warnings.push(
              `Blocked secret "${secretKey}": missing or not authorized for domain "${activeTab.url}".`
            );
            continue;
          }
          // Store secret values strictly in memory — never persist or expose via API
          pendingFormValues.delete(fieldName);
          pendingSecretValues.set(fieldName, secretVal);
          const summary = `Filled "${fieldName}" with <secret:${secretKey}> (domain-verified)`;
          actionsExecuted.push(`fill_secret(${fieldName}, <secret:${secretKey}>)`);
          outputLines.push(summary);
          session.actionLog.push({
            timestamp: new Date().toISOString(),
            tabId: activeTab.id,
            action: this.sanitizeActionForLog(action, vault),
            resultUrl: activeTab.url,
            summary,
          });
        } else if (action.type === 'fill' || action.type === 'write') {
          const el = this.resolveElement(activeTab, action);
          let fieldName = el?.name;
          if (!fieldName && action.selector) {
            const $ = cheerio.load(activeTab.html);
            fieldName = $(action.selector).first().attr('name') || action.selector.replace(/^[#.]/, '');
          }
          if (!fieldName) {
            warnings.push(
              `Could not resolve input field for fill action (${action.index ?? action.selector ?? 'missing target'}).`
            );
            continue;
          }
          const rawVal = action.text ?? action.value ?? '';
          const interp = this.interpolateSecrets(rawVal, vault, activeTab.url);
          if (interp.error) {
            warnings.push(interp.error);
            continue;
          }
          if (rawVal.includes('<secret:')) {
            pendingFormValues.delete(fieldName);
            pendingSecretValues.set(fieldName, interp.resolved);
          } else {
            pendingSecretValues.delete(fieldName);
            pendingFormValues.set(fieldName, interp.resolved);
          }
          const display = redactSecrets(interp.redactedDisplay, vault);
          const targetLabel = action.index !== undefined ? `[${action.index}] ${fieldName}` : fieldName;
          const summary = `Filled "${targetLabel}" with "${display}"`;
          actionsExecuted.push(`fill(${targetLabel})`);
          outputLines.push(summary);
          session.actionLog.push({
            timestamp: new Date().toISOString(),
            tabId: activeTab.id,
            action: this.sanitizeActionForLog(action, vault),
            resultUrl: activeTab.url,
            summary,
          });
        } else if (action.type === 'click') {
          const elMeta = this.resolveElement(activeTab, action);
          const sel = elMeta?.selector ?? action.selector;
          if (!sel) {
            warnings.push(
              `Target element not found for click (${action.index !== undefined ? `[${action.index}]` : 'missing selector'}).`
            );
            continue;
          }
          const $ = cheerio.load(activeTab.html);
          const el = $(sel).first();
          const href =
            elMeta?.href ?? (el.length > 0 ? resolveAbsUrl(el.attr('href'), activeTab.url) : undefined);
          if (href) {
            await this.loadUrlIntoTab(session, activeTab, href, policy, { pushHistory: true });
            const label = action.index !== undefined ? `[${action.index}]` : sel;
            const summary = `Clicked ${label} -> ${activeTab.url}`;
            actionsExecuted.push(`click(${label}) -> ${activeTab.url}`);
            outputLines.push(summary);
            session.actionLog.push({
              timestamp: new Date().toISOString(),
              tabId: activeTab.id,
              action: this.sanitizeActionForLog(action, vault),
              resultUrl: activeTab.url,
              summary,
            });
            continue;
          }
          const parentForm =
            elMeta?.formIndex !== undefined ? $('form').eq(elMeta.formIndex) : el.closest('form');
          if (parentForm.length > 0) {
            await this.submitForm(
              session,
              activeTab,
              $,
              parentForm,
              pendingFormValues,
              pendingSecretValues,
              policy
            );
            const label = action.index !== undefined ? `[${action.index}]` : sel;
            const summary = `Submitted form via ${label} -> ${activeTab.url}`;
            actionsExecuted.push(`click-submit(${label}) -> ${activeTab.url}`);
            outputLines.push(summary);
            session.actionLog.push({
              timestamp: new Date().toISOString(),
              tabId: activeTab.id,
              action: this.sanitizeActionForLog(action, vault),
              resultUrl: activeTab.url,
              summary,
            });
          } else {
            const label = elMeta?.text || el.text().trim() || sel;
            const summary = `Clicked "${label}" (no href/form target in Virtual DOM mode)`;
            actionsExecuted.push(`click(${sel})`);
            outputLines.push(summary);
            session.actionLog.push({
              timestamp: new Date().toISOString(),
              tabId: activeTab.id,
              action: this.sanitizeActionForLog(action, vault),
              resultUrl: activeTab.url,
              summary,
            });
          }
        } else if (action.type === 'submit') {
          const $ = cheerio.load(activeTab.html);
          const elMeta = this.resolveElement(activeTab, action);
          const form =
            elMeta?.formIndex !== undefined
              ? $('form').eq(elMeta.formIndex)
              : action.selector
                ? $(action.selector).first().is('form')
                  ? $(action.selector).first()
                  : $(action.selector).first().closest('form')
                : $('form').first();
          if (form.length === 0) {
            warnings.push('No form found to submit.');
            continue;
          }
          await this.submitForm(session, activeTab, $, form, pendingFormValues, pendingSecretValues, policy);
          const summary = `Submitted form -> ${activeTab.url}`;
          actionsExecuted.push(`submit -> ${activeTab.url}`);
          outputLines.push(summary);
          session.actionLog.push({
            timestamp: new Date().toISOString(),
            tabId: activeTab.id,
            action: this.sanitizeActionForLog(action, vault),
            resultUrl: activeTab.url,
            summary,
          });
        } else if (action.type === 'wait') {
          const ms = Math.min(action.milliseconds ?? 200, 2000);
          await new Promise((r) => setTimeout(r, ms));
          actionsExecuted.push(`wait(${ms})`);
        } else if (action.type === 'scroll') {
          actionsExecuted.push(`scroll(${action.direction ?? 'down'})`);
          outputLines.push('Full document already loaded in Virtual DOM mode.');
        }
      } catch (err) {
        warnings.push(`Action "${action.type}" failed: ${redactSecrets((err as Error).message, vault)}`);
      }
    }

    this.persistSession(session);

    const nextState =
      activeTab.indexedState ??
      buildIndexedState(activeTab.html, activeTab.url, { includeContextText: true });
    activeTab.indexedState = nextState;
    const stateDiff =
      actionList.length > 0 || req.tabAction ? diffIndexedStates(prevState, nextState) : undefined;

    if (outputLines.length === 0) {
      outputLines = [
        `Session active at ${activeTab.url} (${activeTab.title ?? 'Untitled'}) on ${activeTab.id} (${session.tabs.size} tab(s)). Found ${nextState.forms.length} form(s) and ${nextState.elementCount} indexed element(s).`,
      ];
    }

    this.store.recordUsage({
      operation: 'interact',
      target: activeTab.url,
      status: 'success',
      durationMs: 0,
      rawBytes: activeTab.html.length,
      markdownBytes: activeTab.lastMarkdown.length,
      estimatedRawTokens: Math.round(activeTab.html.length / 4),
      estimatedMarkdownTokens: Math.round(activeTab.lastMarkdown.length / 4),
      cacheHit: false,
      engine: 'virtual-dom',
      createdAt: new Date().toISOString(),
    });

    const stateFormat = req.stateFormat ?? 'both';
    const safeOutput = redactSecrets(outputLines.join('\n'), vault);
    const safeMarkdown =
      stateFormat === 'ax' ? undefined : redactSecrets(activeTab.lastMarkdown.slice(0, 12_000), vault);
    const safeAxState = stateFormat === 'markdown' ? undefined : redactSecrets(nextState.text, vault);
    const safeWarnings = warnings.length > 0 ? warnings.map((w) => redactSecrets(w, vault)) : undefined;

    return {
      success: true,
      sessionId: session.state.sessionId,
      url: activeTab.url,
      title: activeTab.title ? redactSecrets(activeTab.title, vault) : undefined,
      mode: 'virtual-dom',
      output: safeOutput,
      markdown: safeMarkdown,
      axState: safeAxState,
      stateDiff: stateDiff
        ? {
            ...stateDiff,
            summary: redactSecrets(stateDiff.summary, vault),
            addedElements: stateDiff.addedElements.map((e) => ({ ...e, text: redactSecrets(e.text, vault) })),
            removedElements: stateDiff.removedElements.map((e) => ({
              ...e,
              text: redactSecrets(e.text, vault),
            })),
          }
        : undefined,
      tabs: this.getTabSummaries(session),
      activeTabId: session.activeTabId,
      profile: session.state.profile,
      actionLog: session.actionLog.slice(-30),
      forms: nextState.forms,
      interactiveElements: nextState.elements.slice(0, 100).map((e) => ({
        index: e.index,
        role: e.role,
        tag: e.tag,
        text: redactSecrets(e.text, vault),
        href: e.href,
        selector: e.selector,
        type: e.type,
        name: e.name,
        placeholder: e.placeholder,
        formIndex: e.formIndex,
      })),
      actionsExecuted: actionsExecuted.map((a) => redactSecrets(a, vault)),
      warnings: safeWarnings,
    };
  }

  private async submitForm(
    session: LiveVirtualSession,
    tab: LiveTab,
    $: cheerio.CheerioAPI,
    form: ReturnType<cheerio.CheerioAPI>,
    overrides: Map<string, string>,
    secretOverrides: Map<string, string>,
    policy: DomainPolicy
  ): Promise<void> {
    const actionRaw = form.attr('action') || tab.url;
    const actionUrl = resolveAbsUrl(actionRaw, tab.url) ?? tab.url;
    assertUrlAllowedByPolicy(actionUrl, policy);

    const method = (form.attr('method') || 'GET').toUpperCase();
    const params = new URLSearchParams();
    const merged = new Map<string, string>(overrides);
    for (const [k, v] of secretOverrides.entries()) merged.set(k, v);

    form.find('input, select, textarea').each((_, el) => {
      const node = $(el);
      const name = node.attr('name');
      if (!name) return;
      const tag = (el.type === 'tag' ? el.tagName : '').toLowerCase();
      const type = (node.attr('type') || '').toLowerCase();
      if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image' || type === 'file')
        return;

      if (merged.has(name)) {
        params.append(name, merged.get(name)!);
        return;
      }

      if (type === 'checkbox' || type === 'radio') {
        if (node.attr('checked') !== undefined) {
          params.append(name, node.attr('value') ?? 'on');
        }
        return;
      }

      if (tag === 'select') {
        const selected = node.find('option[selected]').first();
        const chosen = selected.length > 0 ? selected : node.find('option').first();
        if (chosen.length > 0) {
          params.append(name, chosen.attr('value') ?? chosen.text());
        }
        return;
      }

      if (tag === 'textarea') {
        params.append(name, node.text() ?? '');
        return;
      }

      params.append(name, node.attr('value') ?? '');
    });
    for (const [k, v] of merged.entries()) {
      if (!params.has(k)) params.append(k, v);
    }
    // Clear both non-secret drafts and in-memory secrets after submission
    overrides.clear();
    secretOverrides.clear();

    if (method === 'POST') {
      await this.loadUrlIntoTab(session, tab, actionUrl, policy, {
        method: 'POST',
        body: params,
        pushHistory: true,
      });
    } else {
      const u = new URL(actionUrl);
      params.forEach((v, k) => u.searchParams.set(k, v));
      await this.loadUrlIntoTab(session, tab, u.toString(), policy, { method: 'GET', pushHistory: true });
    }
  }

  stop(sessionId: string): boolean {
    const hadCdp = this.cdpManager.hasSession(sessionId);
    const existed = hadCdp || this.sessions.has(sessionId) || Boolean(this.store.getSession(sessionId));
    if (hadCdp) void this.cdpManager.deleteSession(sessionId);
    this.sessions.delete(sessionId);
    this.store.deleteSession(sessionId);
    return existed;
  }

  async stopAsync(sessionId: string): Promise<boolean> {
    const hadCdp = await this.cdpManager.deleteSession(sessionId);
    const existed = hadCdp || this.sessions.has(sessionId) || Boolean(this.store.getSession(sessionId));
    this.sessions.delete(sessionId);
    this.store.deleteSession(sessionId);
    return existed;
  }

  async closeAll(): Promise<void> {
    await this.cdpManager.closeAll();
  }

  listActiveCdpSessions(): CdpSessionSummary[] {
    return this.cdpManager.listSessions();
  }

  getState(sessionId: string): InteractSessionState | null {
    return this.sessions.get(sessionId)?.state ?? this.store.getSession(sessionId);
  }
}
