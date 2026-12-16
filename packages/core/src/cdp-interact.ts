import crypto from 'node:crypto';
import { diffIndexedStates, type IndexedElement, type IndexedForm, type IndexedPageState } from './ax.js';
import { RawCdpClient } from './cdp.js';
import {
  assertUrlAllowedByPolicy,
  redactSecrets,
  resolveScopedSecret,
  type DomainPolicy,
  type SecretVault,
} from './domains.js';
import { assertSafeUrl, normalizeUrl, redactUrlSecrets } from './security.js';
import type { BrowserUsableStore } from './store.js';
import type {
  ActionTraceEntry,
  BrowserUsableConfig,
  InteractRequest,
  InteractResult,
  InteractSessionState,
  InteractTabSummary,
  ScrapeAction,
} from './types.js';

interface CdpTabState {
  id: string;
  targetId: string;
  sessionId: string;
  owned: boolean;
  url: string;
  displayUrl: string;
  rawUrlForDisplay: string;
  title?: string;
  rawTitleForDisplay?: string;
  hasSecretFilled: boolean;
  indexedState?: IndexedPageState;
  lastSnapshotOrigin?: string;
  guardUnsubscribe?: () => void;
}

interface CdpLiveSession {
  id: string;
  client: RawCdpClient;
  tabs: Map<string, CdpTabState>;
  activeTabId: string;
  tabCounter: number;
  policy: DomainPolicy;
  hasSecretFilled: boolean;
  profile?: string;
  actionLog: ActionTraceEntry[];
  createdAt: string;
  lastActiveAt: number;
  mutex: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
}

function redactUrlAndSecrets(urlStr: string, vault?: SecretVault): string {
  if (!urlStr) return '';
  return redactSecrets(redactUrlSecrets(urlStr), vault);
}

function redactTextAndUrls(text: string, vault?: SecretVault): string {
  if (!text) return '';
  const withSafeUrls = text.replace(/\b(?:wss?|https?):\/\/[^\s"'<>)]+/gi, (m) => redactUrlSecrets(m));
  return redactSecrets(withSafeUrls, vault);
}

function mergeStickyDomains(
  existing: string[] | undefined,
  incoming: string[] | undefined
): string[] | undefined {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...(existing ?? []), ...(incoming ?? [])]) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(trimmed);
    }
  }
  return merged.length > 0 ? merged : undefined;
}

const KEY_DEFS: Record<string, { key: string; code: string; windowsVirtualKeyCode: number; text?: string }> =
  {
    Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
    Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
    Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
    Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
    Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  };

const SNAPSHOT_SCRIPT = `(() => {
  const MAX = 150;
  const SELECTOR = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[role="searchbox"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="combobox"]',
    '[tabindex]:not([tabindex="-1"])'
  ].join(',');

  const walkRoots = (root, out = []) => {
    out.push(root);
    const all = root.querySelectorAll('*');
    for (const el of all) {
      if (el.shadowRoot) walkRoots(el.shadowRoot, out);
    }
    return out;
  };

  const roots = walkRoots(document);
  for (const r of roots) {
    for (const old of r.querySelectorAll('[data-bu-ref]')) old.removeAttribute('data-bu-ref');
  }

  const isVisible = (el) => {
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    return true;
  };

  const inferRole = (el) => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
      if (t === 'search') return 'searchbox';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      return 'textbox';
    }
    return tag;
  };

  const elements = [];
  const seen = new Set();
  for (const r of roots) {
    for (const el of r.querySelectorAll(SELECTOR)) {
      if (elements.length >= MAX) break;
      if (seen.has(el) || !isVisible(el)) continue;
      seen.add(el);
      const index = elements.length + 1;
      el.setAttribute('data-bu-ref', String(index));
      const tag = el.tagName.toLowerCase();
      const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : undefined;
      const isPassword = type === 'password';
      const label = (
        el.getAttribute('aria-label') ||
        (el.innerText || el.textContent || '') ||
        el.getAttribute('placeholder') ||
        el.getAttribute('title') ||
        el.getAttribute('name') ||
        ''
      ).replace(/\\s+/g, ' ').trim().slice(0, 120);
      const rawVal = 'value' in el && typeof el.value === 'string' ? el.value : undefined;
      const value = isPassword ? (rawVal ? '[masked]' : undefined) : rawVal ? rawVal.slice(0, 120) : undefined;
      const options = tag === 'select'
        ? Array.from(el.options || []).slice(0, 10).map((o) => (o.text || o.value || '').trim())
        : undefined;
      elements.push({
        index,
        role: inferRole(el),
        tag,
        text: label,
        selector: '[data-bu-ref="' + index + '"]',
        href: el.href || el.getAttribute('href') || undefined,
        name: el.getAttribute('name') || undefined,
        type,
        placeholder: el.getAttribute('placeholder') || undefined,
        value,
        checked: Boolean(el.checked),
        disabled: Boolean(el.disabled),
        required: Boolean(el.required),
        options,
      });
    }
  }

  const headings = Array.from(document.querySelectorAll('h1,h2,h3'))
    .slice(0, 8)
    .map((h) => (h.textContent || '').replace(/\\s+/g, ' ').trim())
    .filter(Boolean);

  const forms = Array.from(document.querySelectorAll('form')).slice(0, 10).map((f, idx) => ({
    index: idx + 1,
    id: f.id || undefined,
    name: f.getAttribute('name') || undefined,
    action: f.action || location.href,
    method: (f.method || 'GET').toUpperCase(),
    fields: Array.from(f.querySelectorAll('input,select,textarea'))
      .filter((el) => el.getAttribute('type') !== 'hidden')
      .slice(0, 20)
      .map((el) => {
        const ref = el.getAttribute('data-bu-ref');
        const t = (el.getAttribute('type') || el.tagName).toLowerCase();
        return {
          index: ref ? Number(ref) : undefined,
          name: el.getAttribute('name') || '',
          type: t,
          value: t === 'password' ? (el.value ? '[masked]' : undefined) : undefined,
          placeholder: el.getAttribute('placeholder') || undefined,
          required: Boolean(el.required),
        };
      }),
  }));

  const contextText = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 450);
  return {
    url: location.href,
    title: document.title || '',
    headings,
    contextText,
    elements,
    forms,
    truncated: elements.length >= MAX,
  };
})()`;

function findElementScript(ref?: number, selector?: string): string {
  const refJson = JSON.stringify(ref ?? null);
  const selJson = JSON.stringify(selector ?? null);
  return `(() => {
    const ref = ${refJson};
    const sel = ${selJson};
    const walkRoots = (root, out = []) => {
      out.push(root);
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) walkRoots(el.shadowRoot, out);
      }
      return out;
    };
    const targetSel = ref !== null ? '[data-bu-ref="' + ref + '"]' : sel;
    if (!targetSel) return null;
    for (const root of walkRoots(document)) {
      try {
        const el = root.querySelector(targetSel);
        if (el) return el;
      } catch {
        // invalid selector in this root
      }
    }
    return null;
  })()`;
}

function getOrigin(urlStr: string): string | null {
  try {
    return new URL(urlStr).origin;
  } catch {
    return null;
  }
}

export class CdpInteractManager {
  private sessions = new Map<string, CdpLiveSession>();
  private pendingCreations = 0;
  private readonly idleTimeoutMs: number;

  constructor(
    private readonly config: BrowserUsableConfig,
    private readonly store: BrowserUsableStore,
    options: { idleTimeoutMs?: number } = {}
  ) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? 10 * 60 * 1000;
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  private touchIdleTimer(session: CdpLiveSession): void {
    session.lastActiveAt = Date.now();
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      void this.deleteSession(session.id);
    }, this.idleTimeoutMs);
    if (typeof session.idleTimer.unref === 'function') session.idleTimer.unref();
  }

  private async runExclusive<T>(session: CdpLiveSession, fn: () => Promise<T>): Promise<T> {
    const prev = session.mutex;
    let release!: () => void;
    session.mutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      this.touchIdleTimer(session);
      return await fn();
    } finally {
      release();
    }
  }

  private setTabUrl(tab: CdpTabState, rawUrl: string, vault?: SecretVault): void {
    tab.url = rawUrl;
    if (vault !== undefined || tab.rawUrlForDisplay !== rawUrl) {
      tab.displayUrl = redactUrlAndSecrets(rawUrl, vault);
      tab.rawUrlForDisplay = rawUrl;
    }
  }

  private persistSession(session: CdpLiveSession, vault?: SecretVault): void {
    for (const t of session.tabs.values()) {
      if (vault !== undefined) this.setTabUrl(t, t.url, vault);
    }
    const active = session.tabs.get(session.activeTabId);
    const activeUrl = active ? active.displayUrl : '';
    const state: InteractSessionState = {
      sessionId: session.id,
      url: activeUrl,
      title: active?.title,
      mode: 'cdp',
      history: active ? [activeUrl] : [],
      historyIndex: active ? 0 : -1,
      createdAt: session.createdAt,
      updatedAt: new Date().toISOString(),
      // Remote browser owns cookies; do not overwrite/leak remote cookies into local virtual-dom jar
      cookies: [],
      profile: session.profile,
      allowedDomains: session.policy.allowedDomains,
      prohibitedDomains: session.policy.prohibitedDomains,
      tabs: [...session.tabs.values()].map((t) => ({
        id: t.id,
        url: t.displayUrl,
        title: t.title,
        history: [t.displayUrl],
        historyIndex: 0,
      })),
      activeTabId: session.activeTabId,
      actionLog: session.actionLog.slice(-100),
    };
    this.store.saveSession(state);
  }

  private getTabSummaries(session: CdpLiveSession): InteractTabSummary[] {
    return [...session.tabs.values()].map((t) => ({
      id: t.id,
      url: t.displayUrl,
      title: t.title,
      active: t.id === session.activeTabId,
    }));
  }

  private async openNewTab(
    session: CdpLiveSession,
    initialUrl?: string,
    vault?: SecretVault
  ): Promise<CdpTabState> {
    const maxTabs = this.config.maxCdpTabsPerSession ?? 8;
    if (session.tabs.size >= maxTabs) {
      throw new Error(`Maximum CDP tabs per session limit exceeded (${maxTabs})`);
    }
    const nextNum = session.tabCounter + 1;
    const id = `tab-${nextNum}`;
    let targetId = '';
    let cdpSessionId = '';
    let guardUnsubscribe: (() => void) | undefined;
    try {
      targetId = await session.client.createTarget('about:blank');
      cdpSessionId = await session.client.attachTarget(targetId);
      await session.client.enableDefaults(cdpSessionId);
      guardUnsubscribe = await session.client.enableSsrfGuardForSession(
        cdpSessionId,
        this.config.allowPrivateNetwork,
        session.policy,
        this.config.cdpInterceptMode ?? 'all'
      );
      const startUrl = initialUrl ?? 'about:blank';
      const tab: CdpTabState = {
        id,
        targetId,
        sessionId: cdpSessionId,
        owned: true,
        url: startUrl,
        displayUrl: redactUrlAndSecrets(startUrl, vault),
        rawUrlForDisplay: startUrl,
        hasSecretFilled: false,
        guardUnsubscribe,
      };
      session.tabCounter = nextNum;
      session.tabs.set(id, tab);
      if (initialUrl) {
        await this.navigateTab(session, tab, initialUrl, vault);
      }
      return tab;
    } catch (err) {
      guardUnsubscribe?.();
      session.tabs.delete(id);
      if (cdpSessionId) await session.client.detachSession(cdpSessionId).catch(() => undefined);
      if (targetId) await session.client.closeTarget(targetId).catch(() => undefined);
      throw err;
    }
  }

  private async navigateTab(
    session: CdpLiveSession,
    tab: CdpTabState,
    rawUrl: string,
    vault?: SecretVault
  ): Promise<void> {
    const targetUrl = normalizeUrl(rawUrl);
    assertUrlAllowedByPolicy(targetUrl, session.policy);
    await assertSafeUrl(targetUrl, { allowPrivateNetwork: this.config.allowPrivateNetwork });
    await session.client.navigate(targetUrl, 400, tab.sessionId);
    const liveHref = await session.client
      .evaluate<string>('location.href', tab.sessionId)
      .catch(() => targetUrl);
    if (liveHref && /^https?:/i.test(liveHref)) {
      assertUrlAllowedByPolicy(liveHref, session.policy);
      await assertSafeUrl(liveHref, { allowPrivateNetwork: this.config.allowPrivateNetwork });
    }
    this.setTabUrl(tab, liveHref || targetUrl, vault);
  }

  private async snapshotTab(
    session: CdpLiveSession,
    tab: CdpTabState,
    vault?: SecretVault
  ): Promise<IndexedPageState> {
    const raw = await session.client.evaluate<{
      url: string;
      title: string;
      headings: string[];
      contextText: string;
      elements: IndexedElement[];
      forms: IndexedForm[];
      truncated: boolean;
    }>(SNAPSHOT_SCRIPT, tab.sessionId);

    const rawUrl = raw?.url || tab.url;
    this.setTabUrl(tab, rawUrl, vault);
    const rawTitle = raw?.title || '';
    if (vault !== undefined || tab.rawTitleForDisplay !== rawTitle) {
      tab.title = redactTextAndUrls(rawTitle, vault);
      tab.rawTitleForDisplay = rawTitle;
    }
    const safeUrl = tab.displayUrl;
    const safeTitle = tab.title ?? '';
    const safeHeadings = (raw?.headings ?? []).map((h) => redactTextAndUrls(h, vault));
    const safeContext = redactTextAndUrls(raw?.contextText ?? '', vault);
    const safeElements: IndexedElement[] = (raw?.elements ?? []).map((el) => ({
      ...el,
      text: redactTextAndUrls(el.text, vault),
      name: el.name ? redactTextAndUrls(el.name, vault) : undefined,
      value: el.value !== undefined ? redactTextAndUrls(el.value, vault) : undefined,
      href: el.href ? redactUrlAndSecrets(el.href, vault) : undefined,
      placeholder: el.placeholder ? redactTextAndUrls(el.placeholder, vault) : undefined,
      options: el.options ? el.options.map((o) => redactTextAndUrls(o, vault)) : undefined,
    }));
    const safeForms: IndexedForm[] = (raw?.forms ?? []).map((f) => ({
      ...f,
      id: f.id ? redactTextAndUrls(f.id, vault) : undefined,
      name: f.name ? redactTextAndUrls(f.name, vault) : undefined,
      action: redactUrlAndSecrets(f.action, vault),
      fields: (f.fields ?? []).map((field) => ({
        ...field,
        name: redactTextAndUrls(field.name, vault),
        value:
          field.type === 'password'
            ? field.value
              ? '[masked]'
              : undefined
            : field.value !== undefined
              ? redactTextAndUrls(field.value, vault)
              : undefined,
        placeholder: field.placeholder ? redactTextAndUrls(field.placeholder, vault) : undefined,
      })),
    }));

    const lines: string[] = [`Page: ${safeTitle || '(untitled)'} (${safeUrl})`];
    if (safeHeadings.length > 0) lines.push(`Headings: ${safeHeadings.slice(0, 6).join(' | ')}`);
    if (safeContext) lines.push(`Context: ${safeContext}`);
    lines.push('');
    for (const e of safeElements) {
      const attrs: string[] = [];
      if (e.name) attrs.push(`name="${e.name}"`);
      if (e.type && e.type !== 'text' && e.role !== 'button') attrs.push(`type=${e.type}`);
      if (e.placeholder && e.placeholder !== e.text) attrs.push(`placeholder="${e.placeholder}"`);
      if (e.value && e.role !== 'button') attrs.push(`value="${e.value.slice(0, 30)}"`);
      if (e.required) attrs.push('required');
      if (e.disabled) attrs.push('disabled');
      if (e.checked) attrs.push('checked');
      if (e.options && e.options.length > 0) attrs.push(`options=[${e.options.slice(0, 6).join(', ')}]`);
      const labelPart = e.text ? ` "${e.text}"` : '';
      const attrPart = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
      const hrefPart = e.href ? ` -> ${e.href}` : '';
      lines.push(`[${e.index}] ${e.role}${labelPart}${attrPart}${hrefPart}`);
    }
    if (raw?.truncated) lines.push('... (truncated at 150 elements)');

    const state: IndexedPageState = {
      url: safeUrl,
      title: safeTitle,
      text: lines.join('\n'),
      elements: safeElements,
      forms: safeForms,
      headings: safeHeadings,
      elementCount: safeElements.length,
      truncated: Boolean(raw?.truncated),
    };

    tab.lastSnapshotOrigin = getOrigin(raw?.url || tab.url) ?? undefined;
    tab.indexedState = state;
    return state;
  }

  private async resolveBoxCenter(
    session: CdpLiveSession,
    tab: CdpTabState,
    ref?: number,
    selector?: string
  ): Promise<{ x: number; y: number }> {
    const script = `(() => {
      const el = ${findElementScript(ref, selector)};
      if (!el) return { error: 'Element not found (stale ref or missing selector)' };
      el.scrollIntoView?.({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return { error: 'Element has zero size or is hidden' };
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`;
    const res = await session.client.evaluate<{ x?: number; y?: number; error?: string }>(
      script,
      tab.sessionId
    );
    if (!res || res.error || typeof res.x !== 'number' || typeof res.y !== 'number') {
      throw new Error(res?.error ?? `Element ${ref !== undefined ? `[${ref}]` : selector} not found`);
    }
    return { x: res.x, y: res.y };
  }

  private async focusElement(
    session: CdpLiveSession,
    tab: CdpTabState,
    ref?: number,
    selector?: string,
    clear = false
  ): Promise<{ isPassword: boolean }> {
    const script = `(() => {
      const el = ${findElementScript(ref, selector)};
      if (!el) return { error: 'Element not found (stale ref or missing selector)' };
      el.scrollIntoView?.({ block: 'center', inline: 'center' });
      el.focus?.();
      if (${JSON.stringify(clear)} && 'value' in el) {
        el.select?.();
      }
      const isPassword = el.tagName?.toLowerCase() === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'password';
      return { ok: true, isPassword };
    })()`;
    const res = await session.client.evaluate<{ ok?: boolean; isPassword?: boolean; error?: string }>(
      script,
      tab.sessionId
    );
    if (!res?.ok) {
      throw new Error(res?.error ?? `Element ${ref !== undefined ? `[${ref}]` : selector} not found`);
    }
    if (clear) {
      await session.client.send(
        'Input.dispatchKeyEvent',
        { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
        10_000,
        tab.sessionId
      );
      await session.client.send(
        'Input.dispatchKeyEvent',
        { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
        10_000,
        tab.sessionId
      );
    }
    return { isPassword: Boolean(res.isPassword) };
  }

  private async dispatchKey(session: CdpLiveSession, tab: CdpTabState, keyName: string): Promise<void> {
    const def = KEY_DEFS[keyName] ?? { key: keyName, code: keyName, windowsVirtualKeyCode: 0 };
    await session.client.send(
      'Input.dispatchKeyEvent',
      {
        type: 'keyDown',
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.windowsVirtualKeyCode,
        ...(def.text ? { text: def.text } : {}),
      },
      10_000,
      tab.sessionId
    );
    await session.client.send(
      'Input.dispatchKeyEvent',
      {
        type: 'keyUp',
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.windowsVirtualKeyCode,
      },
      10_000,
      tab.sessionId
    );
  }

  private promptToActions(prompt: string): ScrapeAction[] {
    const p = prompt.trim();
    const gotoMatch = p.match(/(?:go to|navigate to|open|visit)\s+(https?:\/\/\S+|\S+\.\S+)/i);
    if (gotoMatch) return [{ type: 'navigate', url: normalizeUrl(gotoMatch[1]) }];
    if (/^(?:go\s+)?back$/i.test(p)) return [{ type: 'back' }];
    if (/^(?:go\s+)?forward$/i.test(p)) return [{ type: 'forward' }];
    const clickIdx = p.match(/^(?:click|press|open)\s+\[?(\d+)\]?$/i);
    if (clickIdx) return [{ type: 'click', index: Number(clickIdx[1]) }];
    const fillIdx = p.match(/^(?:fill|type|enter)\s+\[?(\d+)\]?\s+(?:with\s+)?["']?([^"'\n]+)["']?$/i);
    if (fillIdx) return [{ type: 'fill', index: Number(fillIdx[1]), text: fillIdx[2].trim() }];
    return [];
  }

  private recordTrace(
    session: CdpLiveSession,
    tab: CdpTabState,
    action: ScrapeAction,
    summary: string,
    vault?: SecretVault,
    maskText = false
  ): void {
    const safeAction: ScrapeAction = {
      type: action.type,
      ...(action.index !== undefined ? { index: action.index } : {}),
      ...(action.selector ? { selector: action.selector } : {}),
      ...(action.secretKey ? { secretKey: action.secretKey } : {}),
      ...(action.url ? { url: redactUrlAndSecrets(action.url, vault) } : {}),
      ...(action.key ? { key: action.key } : {}),
      ...(action.direction ? { direction: action.direction } : {}),
      ...(action.type === 'fill' || action.type === 'write'
        ? { text: maskText ? '[masked]' : redactSecrets(action.text ?? action.value ?? '', vault) }
        : {}),
      ...(action.type === 'select' ? { value: redactSecrets(action.value ?? action.text ?? '', vault) } : {}),
    };
    session.actionLog.push({
      timestamp: new Date().toISOString(),
      tabId: tab.id,
      action: safeAction,
      resultUrl: tab.displayUrl,
      summary: redactTextAndUrls(summary, vault),
    });
  }

  private async executeAction(
    session: CdpLiveSession,
    tab: CdpTabState,
    action: ScrapeAction,
    vault: SecretVault | undefined,
    actionsExecuted: string[],
    setScreenshot: (s: string) => void
  ): Promise<void> {
    switch (action.type) {
      case 'navigate': {
        if (!action.url) throw new Error('navigate action requires url');
        await this.navigateTab(session, tab, action.url, vault);
        actionsExecuted.push(`navigate(${tab.displayUrl})`);
        this.recordTrace(session, tab, action, `Navigated to ${tab.displayUrl}`, vault);
        break;
      }
      case 'wait': {
        const ms = Math.min(Math.max(action.milliseconds ?? 300, 0), 10_000);
        await new Promise((r) => setTimeout(r, ms));
        actionsExecuted.push(`wait(${ms})`);
        break;
      }
      case 'click': {
        const { x, y } = await this.resolveBoxCenter(session, tab, action.index, action.selector);
        await session.client.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseMoved', x, y },
          10_000,
          tab.sessionId
        );
        await session.client.send(
          'Input.dispatchMouseEvent',
          { type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
          10_000,
          tab.sessionId
        );
        await session.client.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
          10_000,
          tab.sessionId
        );
        // Wait briefly for SPA mutation / navigation settle before re-indexing
        await new Promise((r) => setTimeout(r, 300));
        const liveHref = await session.client
          .evaluate<string>('location.href', tab.sessionId)
          .catch(() => tab.url);
        if (liveHref && /^https?:/i.test(liveHref)) {
          assertUrlAllowedByPolicy(liveHref, session.policy);
          await assertSafeUrl(liveHref, { allowPrivateNetwork: this.config.allowPrivateNetwork });
        }
        this.setTabUrl(tab, liveHref || tab.url, vault);
        actionsExecuted.push(`click(${action.index !== undefined ? `[${action.index}]` : action.selector})`);
        this.recordTrace(session, tab, action, `Clicked at (${Math.round(x)}, ${Math.round(y)})`, vault);
        break;
      }
      case 'fill':
      case 'write': {
        const text = action.text ?? action.value ?? '';
        const { isPassword } = await this.focusElement(
          session,
          tab,
          action.index,
          action.selector,
          action.type === 'fill'
        );
        if (isPassword) {
          tab.hasSecretFilled = true;
          session.hasSecretFilled = true;
        }
        await session.client.send('Input.insertText', { text }, 10_000, tab.sessionId);
        actionsExecuted.push(
          `${action.type}(${action.index !== undefined ? `[${action.index}]` : action.selector})`
        );
        this.recordTrace(
          session,
          tab,
          action,
          isPassword ? 'Entered text into password field [masked]' : 'Entered text into element',
          vault,
          isPassword
        );
        break;
      }
      case 'fill_secret': {
        if (!action.secretKey) throw new Error('fill_secret requires secretKey');
        const liveHref = await session.client.evaluate<string>('location.href', tab.sessionId);
        const liveOrigin = getOrigin(liveHref);
        if (!tab.lastSnapshotOrigin || !liveOrigin || liveOrigin !== tab.lastSnapshotOrigin) {
          throw new Error(
            `Refusing fill_secret: origin changed since last snapshot (${tab.lastSnapshotOrigin ?? 'unknown'} -> ${liveOrigin ?? 'unknown'})`
          );
        }
        assertUrlAllowedByPolicy(liveHref, session.policy);
        const resolved = resolveScopedSecret(vault, action.secretKey, liveHref);
        if (resolved === null) {
          throw new Error(
            `Secret "${action.secretKey}" is missing or not allowed for ${redactUrlAndSecrets(liveHref, vault)}`
          );
        }
        tab.hasSecretFilled = true;
        session.hasSecretFilled = true;
        await this.focusElement(session, tab, action.index, action.selector, true);
        await session.client.send('Input.insertText', { text: resolved }, 10_000, tab.sessionId);
        actionsExecuted.push(`fill_secret([redacted:${action.secretKey}])`);
        this.recordTrace(
          session,
          tab,
          {
            type: 'fill_secret',
            index: action.index,
            selector: action.selector,
            secretKey: action.secretKey,
          },
          `Filled secret <secret:${action.secretKey}>`,
          vault
        );
        break;
      }
      case 'press': {
        const key = action.key ?? 'Enter';
        await this.dispatchKey(session, tab, key);
        if (key === 'Enter') {
          await new Promise((r) => setTimeout(r, 300));
          const liveHref = await session.client
            .evaluate<string>('location.href', tab.sessionId)
            .catch(() => tab.url);
          if (liveHref && /^https?:/i.test(liveHref)) {
            assertUrlAllowedByPolicy(liveHref, session.policy);
            await assertSafeUrl(liveHref, { allowPrivateNetwork: this.config.allowPrivateNetwork });
          }
          this.setTabUrl(tab, liveHref || tab.url, vault);
        }
        actionsExecuted.push(`press(${key})`);
        this.recordTrace(session, tab, action, `Pressed ${key}`, vault);
        break;
      }
      case 'select': {
        const val = action.value ?? action.text ?? '';
        const safeVal = redactSecrets(val, vault);
        const script = `(() => {
          const el = ${findElementScript(action.index, action.selector)};
          if (!el) return { error: 'Element not found' };
          el.value = ${JSON.stringify(val)};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true };
        })()`;
        const res = await session.client.evaluate<{ ok?: boolean; error?: string }>(script, tab.sessionId);
        if (!res?.ok) throw new Error(res?.error ?? 'select failed');
        actionsExecuted.push(`select(${safeVal})`);
        this.recordTrace(session, tab, action, `Selected value "${safeVal}"`, vault);
        break;
      }
      case 'scroll': {
        const deltaY = action.direction === 'up' ? -600 : 600;
        await session.client.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseWheel', x: 400, y: 400, deltaX: 0, deltaY },
          10_000,
          tab.sessionId
        );
        actionsExecuted.push(`scroll(${action.direction ?? 'down'})`);
        break;
      }
      case 'back':
      case 'forward': {
        const hist = (await session.client.send('Page.getNavigationHistory', {}, 10_000, tab.sessionId)) as {
          currentIndex?: number;
          entries?: Array<{ id: number; url: string }>;
        };
        const curIdx = typeof hist.currentIndex === 'number' ? hist.currentIndex : 0;
        const nextIdx = action.type === 'back' ? curIdx - 1 : curIdx + 1;
        const entry = hist.entries?.[nextIdx];
        if (!entry) throw new Error(`No ${action.type} history entry available`);
        assertUrlAllowedByPolicy(entry.url, session.policy);
        if (/^https?:/i.test(entry.url)) {
          await assertSafeUrl(entry.url, { allowPrivateNetwork: this.config.allowPrivateNetwork });
        }
        await session.client.send(
          'Page.navigateToHistoryEntry',
          { entryId: entry.id },
          10_000,
          tab.sessionId
        );
        await new Promise((r) => setTimeout(r, 300));
        this.setTabUrl(tab, entry.url, vault);
        actionsExecuted.push(action.type);
        this.recordTrace(session, tab, action, `Navigated ${action.type} to ${tab.displayUrl}`, vault);
        break;
      }
      case 'screenshot': {
        const res = await session.client.send(
          'Page.captureScreenshot',
          { format: 'png' },
          15_000,
          tab.sessionId
        );
        if (typeof res.data === 'string' && res.data) {
          setScreenshot(`data:image/png;base64,${res.data}`);
        }
        actionsExecuted.push('screenshot');
        break;
      }
      case 'submit': {
        const script = `(() => {
          const el = ${findElementScript(action.index, action.selector)};
          const form = el ? (el.tagName?.toLowerCase() === 'form' ? el : el.form || el.closest?.('form')) : null;
          if (!form) return { error: 'Form not found' };
          if (typeof form.requestSubmit === 'function') form.requestSubmit();
          else form.submit();
          return { ok: true };
        })()`;
        const res = await session.client.evaluate<{ ok?: boolean; error?: string }>(script, tab.sessionId);
        if (!res?.ok) throw new Error(res?.error ?? 'submit failed');
        await new Promise((r) => setTimeout(r, 350));
        const liveHref = await session.client
          .evaluate<string>('location.href', tab.sessionId)
          .catch(() => tab.url);
        if (liveHref && /^https?:/i.test(liveHref)) {
          assertUrlAllowedByPolicy(liveHref, session.policy);
          await assertSafeUrl(liveHref, { allowPrivateNetwork: this.config.allowPrivateNetwork });
        }
        this.setTabUrl(tab, liveHref || tab.url, vault);
        actionsExecuted.push('submit');
        this.recordTrace(session, tab, action, 'Submitted form', vault);
        break;
      }
      case 'evaluate': {
        if (!this.config.allowCdpEval) {
          throw new Error(
            'Refusing evaluate: arbitrary JavaScript execution is disabled by default. Set BROWSERUSABLE_ALLOW_CDP_EVAL=true to opt in.'
          );
        }
        if (tab.hasSecretFilled || session.hasSecretFilled) {
          throw new Error(
            'Refusing evaluate: arbitrary JavaScript execution is blocked on sessions that have received fill_secret or password input.'
          );
        }
        if (!action.script) throw new Error('evaluate requires script');
        await session.client.evaluate(action.script, tab.sessionId);
        actionsExecuted.push('evaluate(script)');
        this.recordTrace(session, tab, { type: 'evaluate' }, 'Executed custom script', vault);
        break;
      }
    }
  }

  async interact(req: InteractRequest): Promise<InteractResult> {
    if (!this.config.cdpUrl) {
      return {
        success: false,
        sessionId: req.sessionId ?? '',
        url: req.url ?? '',
        mode: 'cdp',
        output: '',
        actionsExecuted: [],
        error: 'CDP backend requested, but BROWSERUSABLE_CDP_URL is not configured.',
      };
    }

    let session = req.sessionId ? this.sessions.get(req.sessionId) : undefined;
    let justCreatedSession = false;
    if (!session) {
      if (!req.url) {
        return {
          success: false,
          sessionId: req.sessionId ?? '',
          url: '',
          mode: 'cdp',
          output: '',
          actionsExecuted: [],
          error: 'Provide "url" to start a new CDP session (or a valid active "sessionId").',
        };
      }
      const maxSessions = this.config.maxCdpSessions ?? 4;
      if (this.sessions.size + this.pendingCreations >= maxSessions) {
        return {
          success: false,
          sessionId: req.sessionId ?? '',
          url: redactUrlAndSecrets(req.url, req.secrets),
          mode: 'cdp',
          output: '',
          actionsExecuted: [],
          error: `Maximum concurrent CDP sessions limit exceeded (${maxSessions}). Close an active session or raise BROWSERUSABLE_MAX_CDP_SESSIONS.`,
        };
      }
      const sessionId = req.sessionId ?? crypto.randomUUID();
      let client: RawCdpClient | null = null;
      this.pendingCreations += 1;
      try {
        const startUrl = normalizeUrl(req.url);
        const policy: DomainPolicy = {
          allowedDomains: req.allowedDomains,
          prohibitedDomains: mergeStickyDomains(undefined, req.prohibitedDomains),
        };
        assertUrlAllowedByPolicy(startUrl, policy);
        await assertSafeUrl(startUrl, { allowPrivateNetwork: this.config.allowPrivateNetwork });

        client = await RawCdpClient.connectFromEndpoint(this.config.cdpUrl, 10_000, {
          headers: this.config.cdpHeaders,
          allowInsecure: this.config.allowInsecureCdp,
          closeRemote: this.config.closeRemoteCdp,
          autoCreateTarget: false,
        });

        session = {
          id: sessionId,
          client,
          tabs: new Map(),
          activeTabId: '',
          tabCounter: 0,
          policy,
          hasSecretFilled: false,
          profile: req.profile,
          actionLog: [],
          createdAt: new Date().toISOString(),
          lastActiveAt: Date.now(),
          mutex: Promise.resolve(),
        };

        const initialTab = await this.openNewTab(session, startUrl, req.secrets);
        session.activeTabId = initialTab.id;
        this.sessions.set(sessionId, session);
        this.touchIdleTimer(session);
        justCreatedSession = true;
      } catch (err) {
        if (session) {
          for (const t of session.tabs.values()) {
            t.guardUnsubscribe?.();
            await client?.detachSession(t.sessionId).catch(() => undefined);
            if (t.owned) await client?.closeTarget(t.targetId).catch(() => undefined);
          }
        }
        if (client) await client.close().catch(() => undefined);
        const safeMsg = redactSecrets(
          (err as Error).message.replace(/\b(?:wss?|https?):\/\/[^\s"'<>]+/gi, (m) => redactUrlSecrets(m)),
          req.secrets
        );
        return {
          success: false,
          sessionId,
          url: redactUrlAndSecrets(req.url, req.secrets),
          mode: 'cdp',
          output: '',
          actionsExecuted: [],
          error: `CDP session error: ${safeMsg}`,
        };
      } finally {
        this.pendingCreations -= 1;
      }
    }

    return this.runExclusive(session, async () => {
      if (req.allowedDomains !== undefined) session!.policy.allowedDomains = req.allowedDomains;
      // Keep session prohibitedDomains sticky: follow-up calls may add deny entries, never clear existing ones
      if (req.prohibitedDomains !== undefined) {
        session!.policy.prohibitedDomains = mergeStickyDomains(
          session!.policy.prohibitedDomains,
          req.prohibitedDomains
        );
      }
      if (req.profile !== undefined) session!.profile = req.profile;

      const actionsExecuted: string[] = [];
      let screenshot: string | undefined;
      const warnings: string[] = [];

      try {
        if (req.tabAction === 'new') {
          if (justCreatedSession) {
            actionsExecuted.push(`tab:new(${session!.activeTabId})`);
          } else {
            const tab = await this.openNewTab(session!, req.url, req.secrets);
            session!.activeTabId = tab.id;
            actionsExecuted.push(`tab:new(${tab.id})`);
          }
        } else if (req.tabAction === 'switch' && req.tabId) {
          if (!session!.tabs.has(req.tabId)) throw new Error(`Tab "${req.tabId}" not found`);
          session!.activeTabId = req.tabId;
          actionsExecuted.push(`tab:switch(${req.tabId})`);
        } else if (req.tabAction === 'close') {
          const closeId = req.tabId ?? session!.activeTabId;
          const targetTab = session!.tabs.get(closeId);
          if (!targetTab) throw new Error(`Tab "${closeId}" not found`);
          if (session!.tabs.size <= 1) throw new Error('Cannot close the last tab in a session');
          targetTab.guardUnsubscribe?.();
          await session!.client.detachSession(targetTab.sessionId);
          if (targetTab.owned) await session!.client.closeTarget(targetTab.targetId);
          session!.tabs.delete(closeId);
          if (session!.activeTabId === closeId) {
            session!.activeTabId = session!.tabs.keys().next().value!;
          }
          actionsExecuted.push(`tab:close(${closeId})`);
        }

        const activeTab = session!.tabs.get(session!.activeTabId)!;
        const prevState = activeTab.indexedState;

        if (!req.tabAction && req.url && normalizeUrl(req.url) !== activeTab.url) {
          await this.navigateTab(session!, activeTab, req.url, req.secrets);
          actionsExecuted.push(`navigate(${activeTab.displayUrl})`);
        }

        const toRun: ScrapeAction[] = [
          ...(req.actions ?? []),
          ...(req.prompt ? this.promptToActions(req.prompt) : []),
        ];
        for (const action of toRun) {
          await this.executeAction(session!, activeTab, action, req.secrets, actionsExecuted, (s) => {
            screenshot = s;
          });
        }

        if (req.includeScreenshot && !screenshot) {
          const res = await session!.client.send(
            'Page.captureScreenshot',
            { format: 'png' },
            15_000,
            activeTab.sessionId
          );
          if (typeof res.data === 'string' && res.data) {
            screenshot = `data:image/png;base64,${res.data}`;
          }
        }

        const nextState = await this.snapshotTab(session!, activeTab, req.secrets);
        const stateDiff = diffIndexedStates(prevState, nextState);
        this.persistSession(session!, req.secrets);

        const format = req.stateFormat ?? 'both';
        const output = nextState.text;
        return {
          success: true,
          sessionId: session!.id,
          url: nextState.url,
          title: nextState.title,
          mode: 'cdp',
          output,
          ...(format === 'ax' || format === 'both' ? { axState: nextState.text } : {}),
          stateDiff,
          tabs: this.getTabSummaries(session!),
          activeTabId: session!.activeTabId,
          profile: session!.profile,
          actionLog: session!.actionLog.slice(-50),
          forms: nextState.forms,
          interactiveElements: nextState.elements.map((e) => ({
            index: e.index,
            role: e.role,
            tag: e.tag,
            text: e.text,
            href: e.href,
            selector: e.selector,
            type: e.type,
            name: e.name,
            placeholder: e.placeholder,
          })),
          ...(screenshot ? { screenshot } : {}),
          actionsExecuted,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      } catch (err) {
        const safeMsg = redactSecrets(
          (err as Error).message.replace(/\b(?:wss?|https?):\/\/[^\s"'<>]+/gi, (m) => redactUrlSecrets(m)),
          req.secrets
        );
        return {
          success: false,
          sessionId: session!.id,
          url: session!.tabs.get(session!.activeTabId)?.displayUrl ?? '',
          mode: 'cdp',
          output: '',
          tabs: this.getTabSummaries(session!),
          activeTabId: session!.activeTabId,
          actionsExecuted,
          error: safeMsg,
        };
      }
    });
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.sessions.delete(sessionId);
    if (session.idleTimer) clearTimeout(session.idleTimer);
    for (const tab of session.tabs.values()) {
      tab.guardUnsubscribe?.();
      await session.client.detachSession(tab.sessionId).catch(() => undefined);
      if (tab.owned) await session.client.closeTarget(tab.targetId).catch(() => undefined);
    }
    await session.client.close().catch(() => undefined);
    return true;
  }

  async closeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.deleteSession(id)));
  }
}
