import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diffIndexedStates } from '../ax.js';
import { RawCdpClient } from '../cdp.js';
import { assertUrlAllowedByPolicy, type DomainPolicy, type SecretVault } from '../domains.js';
import { assertSafeUrl, normalizeUrl } from '../security.js';
import type { BrowserUsableStore } from '../store.js';
import { deliverSafeWebhook } from '../webhook.js';
import type {
  BrowserUsableConfig,
  CdpCookieParam,
  CdpCookieSummary,
  InteractRequest,
  InteractResult,
  InteractSessionState,
  InteractTabSummary,
  ScrapeAction,
} from '../types.js';
import { executeCdpAction, promptToActions, recordTrace, waitForSettle } from './actions.js';
import { exportRemoteCookies, getRemoteCookieSummary, importRemoteCookies } from './cookies.js';
import { snapshotTabWithOopifs } from './snapshot.js';
import {
  mergeStickyDomains,
  redactTextAndUrls,
  redactUrlAndSecrets,
  setTabUrl,
  type CdpChildSession,
  type CdpLiveSession,
  type CdpSessionSummary,
  type CdpTabState,
} from './types.js';

const MAX_DOWNLOAD_RECORDS = 100;

export function isLocalCdpEndpoint(cdpUrl: string | undefined): boolean {
  if (!cdpUrl) return false;
  try {
    const host = new URL(cdpUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === '127.0.0.1' || host === '::1' || host === 'localhost';
  } catch {
    return false;
  }
}

export function isSameOriginForCdp(stopUrl: string, cdpUrl: string | undefined): boolean {
  if (!cdpUrl) return false;
  try {
    const stop = new URL(stopUrl);
    const cdp = new URL(cdpUrl);
    // Match exact scheme family (wss -> https, ws -> http) to prevent TLS downgrade leaks
    const expectedStopProtocol =
      cdp.protocol === 'wss:' ? 'https:' : cdp.protocol === 'ws:' ? 'http:' : cdp.protocol;
    if (stop.protocol !== expectedStopProtocol) return false;
    return stop.host.toLowerCase() === cdp.host.toLowerCase();
  } catch {
    return false;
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

  getActiveCount(): number {
    return this.sessions.size;
  }

  listSessions(): CdpSessionSummary[] {
    const now = Date.now();
    return [...this.sessions.values()].map((session) => {
      const active = session.tabs.get(session.activeTabId);
      const expiresInMs = Math.max(0, this.idleTimeoutMs - (now - session.lastActiveAt));
      return {
        sessionId: session.id,
        mode: 'cdp',
        singlePageMode: session.singlePageMode,
        tabCount: session.tabs.size,
        activeTabId: session.activeTabId,
        activeUrl: active?.displayUrl ?? '',
        hasSecretFilled: session.hasSecretFilled,
        createdAt: session.createdAt,
        lastActiveAt: new Date(session.lastActiveAt).toISOString(),
        expiresInMs,
      };
    });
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

  private persistSession(session: CdpLiveSession, vault?: SecretVault): void {
    for (const t of session.tabs.values()) {
      if (vault !== undefined) setTabUrl(t, t.url, vault);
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
      // Remote browser owns cookies; do not persist plaintext cookies into local store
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

  private subscribeOnTarget(
    client: RawCdpClient,
    sendTarget: string | false,
    method: string,
    listener: (params: Record<string, unknown>) => void
  ): () => void {
    if (typeof sendTarget === 'string') return client.onSession(sendTarget, method, listener);
    return client.on(method, listener);
  }

  private async attachChildIframeSession(
    session: CdpLiveSession,
    tab: CdpTabState,
    childSessionId: string,
    targetInfo: { targetId?: string; url?: string }
  ): Promise<void> {
    if (!childSessionId || tab.childSessions.has(childSessionId)) return;
    const child: CdpChildSession = {
      targetId: String(targetInfo.targetId ?? ''),
      sessionId: childSessionId,
      url: String(targetInfo.url ?? ''),
      unsubscribers: [],
    };
    tab.childSessions.set(childSessionId, child);
    try {
      await session.client.enableDefaults(childSessionId);
      child.guardUnsubscribe = await session.client.enableSsrfGuardForSession(
        childSessionId,
        this.config.allowPrivateNetwork,
        session.policy,
        this.config.cdpInterceptMode ?? 'all'
      );
      child.unsubscribers.push(
        session.client.onSession(childSessionId, 'Page.javascriptDialogOpening', (params) => {
          const msg = String(params.message ?? '');
          tab.pendingDialogs.push(`Auto-dismissed iframe dialog: ${redactTextAndUrls(msg)}`);
          void session.client
            .send('Page.handleJavaScriptDialog', { accept: false }, 3_000, childSessionId)
            .catch(() => undefined);
        }),
        session.client.onSession(childSessionId, 'Network.requestWillBeSent', () => {
          tab.inFlightRequests += 1;
          tab.lastNetworkActivityAt = Date.now();
        }),
        session.client.onSession(childSessionId, 'Network.loadingFinished', () => {
          tab.inFlightRequests = Math.max(0, tab.inFlightRequests - 1);
          tab.lastNetworkActivityAt = Date.now();
        }),
        session.client.onSession(childSessionId, 'Network.loadingFailed', () => {
          tab.inFlightRequests = Math.max(0, tab.inFlightRequests - 1);
          tab.lastNetworkActivityAt = Date.now();
        })
      );
    } catch {
      // Child target may have navigated away or closed before initialization finished
      child.guardUnsubscribe?.();
      for (const unsub of child.unsubscribers) unsub();
      tab.childSessions.delete(childSessionId);
    }
  }

  private detachChildIframeSession(tab: CdpTabState, childSessionId: string): void {
    const child = tab.childSessions.get(childSessionId);
    if (!child) return;
    child.guardUnsubscribe?.();
    for (const unsub of child.unsubscribers) unsub();
    tab.childSessions.delete(childSessionId);
    for (const [ref, entry] of tab.refMap.entries()) {
      if (entry.sendTarget === childSessionId) tab.refMap.delete(ref);
    }
  }

  private async wireTabListenersAndAutoAttach(session: CdpLiveSession, tab: CdpTabState): Promise<void> {
    const client = session.client;
    const t = tab.sendTarget;

    tab.unsubscribers.push(
      this.subscribeOnTarget(client, t, 'Page.javascriptDialogOpening', (params) => {
        const msg = String(params.message ?? '');
        const kind = String(params.type ?? 'alert');
        tab.pendingDialogs.push(`Auto-dismissed ${kind} dialog: ${redactTextAndUrls(msg)}`);
        void client.send('Page.handleJavaScriptDialog', { accept: false }, 3_000, t).catch(() => undefined);
      }),
      this.subscribeOnTarget(client, t, 'Page.frameStoppedLoading', () => {
        tab.lastNetworkActivityAt = Date.now();
      }),
      this.subscribeOnTarget(client, t, 'Network.requestWillBeSent', () => {
        tab.inFlightRequests += 1;
        tab.lastNetworkActivityAt = Date.now();
      }),
      this.subscribeOnTarget(client, t, 'Network.loadingFinished', () => {
        tab.inFlightRequests = Math.max(0, tab.inFlightRequests - 1);
        tab.lastNetworkActivityAt = Date.now();
      }),
      this.subscribeOnTarget(client, t, 'Network.loadingFailed', () => {
        tab.inFlightRequests = Math.max(0, tab.inFlightRequests - 1);
        tab.lastNetworkActivityAt = Date.now();
      }),
      this.subscribeOnTarget(client, t, 'Target.attachedToTarget', (params) => {
        const childSessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
        const targetInfo = (params.targetInfo as { type?: string; targetId?: string; url?: string }) ?? {};
        if (childSessionId && targetInfo.type === 'iframe') {
          void this.attachChildIframeSession(session, tab, childSessionId, targetInfo);
        }
      }),
      this.subscribeOnTarget(client, t, 'Target.detachedFromTarget', (params) => {
        const childSessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
        if (childSessionId) this.detachChildIframeSession(tab, childSessionId);
      })
    );

    // Enable auto-attach for cross-origin iframes (OOPIFs) — ignore unsupported errors on minimal mocks/endpoints
    await client
      .send(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        5_000,
        t
      )
      .catch(() => undefined);
  }

  private async cleanupTab(client: RawCdpClient, tab: CdpTabState): Promise<void> {
    for (const childSessionId of [...tab.childSessions.keys()]) {
      this.detachChildIframeSession(tab, childSessionId);
      await client.detachSession(childSessionId).catch(() => undefined);
    }
    tab.guardUnsubscribe?.();
    for (const unsub of tab.unsubscribers) unsub();
    tab.unsubscribers = [];
    if (tab.singlePageMode) {
      await client.disableSsrfGuard(tab.sendTarget);
      return;
    }
    if (tab.sessionId) await client.detachSession(tab.sessionId).catch(() => undefined);
    if (tab.owned && tab.targetId) await client.closeTarget(tab.targetId).catch(() => undefined);
  }

  private async setupSinglePageTab(
    session: CdpLiveSession,
    initialUrl: string,
    vault?: SecretVault
  ): Promise<CdpTabState> {
    const id = 'tab-1';
    const sendTarget: string | false = false;
    let guardUnsubscribe: (() => void) | undefined;
    try {
      await session.client.enableDefaults(sendTarget);
      guardUnsubscribe = await session.client.enableSsrfGuardForSession(
        sendTarget,
        this.config.allowPrivateNetwork,
        session.policy,
        this.config.cdpInterceptMode ?? 'all'
      );
      const tab: CdpTabState = {
        id,
        targetId: '',
        sessionId: '',
        sendTarget,
        owned: false,
        singlePageMode: true,
        url: initialUrl,
        displayUrl: redactUrlAndSecrets(initialUrl, vault),
        rawUrlForDisplay: initialUrl,
        hasSecretFilled: false,
        refMap: new Map(),
        childSessions: new Map(),
        guardUnsubscribe,
        unsubscribers: [],
        pendingDialogs: [],
        lastNetworkActivityAt: Date.now(),
        inFlightRequests: 0,
      };
      await this.wireTabListenersAndAutoAttach(session, tab);
      session.tabCounter = 1;
      session.singlePageMode = true;
      session.tabs.set(id, tab);
      await this.navigateTab(session, tab, initialUrl, vault);
      return tab;
    } catch (err) {
      guardUnsubscribe?.();
      session.tabs.delete(id);
      throw err;
    }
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
    let tab: CdpTabState | undefined;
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
      tab = {
        id,
        targetId,
        sessionId: cdpSessionId,
        sendTarget: cdpSessionId,
        owned: true,
        singlePageMode: false,
        url: startUrl,
        displayUrl: redactUrlAndSecrets(startUrl, vault),
        rawUrlForDisplay: startUrl,
        hasSecretFilled: false,
        refMap: new Map(),
        childSessions: new Map(),
        guardUnsubscribe,
        unsubscribers: [],
        pendingDialogs: [],
        lastNetworkActivityAt: Date.now(),
        inFlightRequests: 0,
      };
      await this.wireTabListenersAndAutoAttach(session, tab);
      session.tabCounter = nextNum;
      session.tabs.set(id, tab);
      if (initialUrl) {
        await this.navigateTab(session, tab, initialUrl, vault);
      }
      return tab;
    } catch (err) {
      if (tab) {
        for (const unsub of tab.unsubscribers) unsub();
        for (const childSid of [...tab.childSessions.keys()]) {
          this.detachChildIframeSession(tab, childSid);
        }
      }
      guardUnsubscribe?.();
      session.tabs.delete(id);
      if (cdpSessionId) await session.client.detachSession(cdpSessionId).catch(() => undefined);
      if (targetId) await session.client.closeTarget(targetId).catch(() => undefined);
      throw err;
    }
  }

  private readonly navigateTab = async (
    session: CdpLiveSession,
    tab: CdpTabState,
    rawUrl: string,
    vault?: SecretVault
  ): Promise<void> => {
    const targetUrl = normalizeUrl(rawUrl);
    assertUrlAllowedByPolicy(targetUrl, session.policy);
    await assertSafeUrl(targetUrl, { allowPrivateNetwork: this.config.allowPrivateNetwork });
    await session.client.navigate(targetUrl, 0, tab.sendTarget);
    await waitForSettle(tab, 150, 2_500);
    const liveHref = await session.client
      .evaluate<string>('location.href', tab.sendTarget)
      .catch(() => targetUrl);
    if (liveHref && (/^chrome-error:\/\//i.test(liveHref) || /^about:neterror/i.test(liveHref))) {
      throw new Error(`Navigation failed or was blocked (${liveHref})`);
    }
    if (liveHref && /^https?:/i.test(liveHref)) {
      assertUrlAllowedByPolicy(liveHref, session.policy);
      await assertSafeUrl(liveHref, { allowPrivateNetwork: this.config.allowPrivateNetwork });
    }
    setTabUrl(tab, liveHref || targetUrl, vault);
  };

  private async setupDownloadTracking(session: CdpLiveSession): Promise<void> {
    const recordDownload = (
      guid: string,
      entry: {
        guid: string;
        suggestedFilename?: string;
        sizeBytes?: number;
        state: 'inProgress' | 'completed' | 'canceled';
      }
    ) => {
      if (!session.downloads.has(guid) && session.downloads.size >= MAX_DOWNLOAD_RECORDS) {
        const oldest = session.downloads.keys().next().value;
        if (oldest !== undefined) session.downloads.delete(oldest);
      }
      session.downloads.set(guid, entry);
    };

    try {
      const localCdp = isLocalCdpEndpoint(this.config.cdpUrl);
      let downloadDir: string | undefined;
      if (localCdp) {
        downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-cdp-dl-'));
        session.downloadDir = downloadDir;
      }
      session.rootUnsubscribers.push(
        session.client.on('Browser.downloadWillBegin', (params) => {
          const guid = typeof params.guid === 'string' ? params.guid : '';
          if (!guid) return;
          recordDownload(guid, {
            guid,
            suggestedFilename:
              typeof params.suggestedFilename === 'string'
                ? path.basename(params.suggestedFilename)
                : undefined,
            state: 'inProgress',
          });
        }),
        session.client.on('Browser.downloadProgress', (params) => {
          const guid = typeof params.guid === 'string' ? params.guid : '';
          if (!guid) return;
          const prev = session.downloads.get(guid) ?? { guid, state: 'inProgress' as const };
          const stateRaw = String(params.state ?? '');
          const state = stateRaw === 'completed' || stateRaw === 'canceled' ? stateRaw : 'inProgress';
          recordDownload(guid, {
            ...prev,
            sizeBytes: typeof params.receivedBytes === 'number' ? params.receivedBytes : prev.sizeBytes,
            state,
          });
        })
      );
      await session.client
        .send(
          'Browser.setDownloadBehavior',
          localCdp && downloadDir
            ? { behavior: 'allow', downloadPath: downloadDir, eventsEnabled: true }
            : { behavior: 'default', eventsEnabled: true },
          3_000,
          false
        )
        .catch(() => undefined);
    } catch {
      // Optional capability; ignore if remote browser rejects download configuration
    }
  }

  private async invokeProviderStopHook(sessionId: string): Promise<void> {
    const rawTemplate = this.config.cdpStopUrl?.trim();
    if (!rawTemplate) return;
    const stopUrl = rawTemplate.replace(/\{sessionId\}/g, encodeURIComponent(sessionId));
    // Only forward cdpHeaders when stopUrl shares exact host/port/TLS family with cdpUrl,
    // or use dedicated cdpStopHeaders when explicitly configured.
    const headers = this.config.cdpStopHeaders
      ? { ...this.config.cdpStopHeaders }
      : isSameOriginForCdp(stopUrl, this.config.cdpUrl) && this.config.cdpHeaders
        ? { ...this.config.cdpHeaders }
        : undefined;
    await deliverSafeWebhook(
      stopUrl,
      { sessionId },
      {
        allowPrivateNetwork: this.config.allowPrivateNetwork,
        timeoutMs: 5_000,
        maxRedirects: 3,
        headers,
      }
    );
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
          singlePageMode: false,
          profile: req.profile,
          downloads: new Map(),
          rootUnsubscribers: [],
          actionLog: [],
          createdAt: new Date().toISOString(),
          lastActiveAt: Date.now(),
          mutex: Promise.resolve(),
        };
        await this.setupDownloadTracking(session);

        let initialTab: CdpTabState;
        if (!client.isBrowserRoot()) {
          // Single-page /devtools/page/... socket: attach directly without Target.createTarget
          initialTab = await this.setupSinglePageTab(session, startUrl, req.secrets);
        } else {
          try {
            initialTab = await this.openNewTab(session, startUrl, req.secrets);
          } catch (err) {
            const msg = (err as Error).message;
            if (/not supported|method not found|wasn't found/i.test(msg)) {
              initialTab = await this.setupSinglePageTab(session, startUrl, req.secrets);
            } else {
              throw err;
            }
          }
        }
        session.activeTabId = initialTab.id;
        this.sessions.set(sessionId, session);
        this.touchIdleTimer(session);
        justCreatedSession = true;
      } catch (err) {
        if (session && client) {
          for (const t of session.tabs.values()) await this.cleanupTab(client, t);
        }
        if (client) await client.close().catch(() => undefined);
        const safeMsg = redactTextAndUrls((err as Error).message, req.secrets);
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
      let cookieSummary: CdpCookieSummary[] | undefined;
      let exportedCookies: CdpCookieParam[] | undefined;
      const warnings: string[] = [];

      try {
        if (req.tabAction === 'new') {
          if (justCreatedSession) {
            actionsExecuted.push(`tab:new(${session!.activeTabId})`);
          } else if (session!.singlePageMode) {
            throw new Error(
              'This CDP endpoint is page-scoped and supports 1 tab; connect to a /devtools/browser endpoint for multi-tab.'
            );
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
          await this.cleanupTab(session!.client, targetTab);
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

        if (req.cookieAction === 'import' && req.cookiesToImport?.length) {
          const res = await importRemoteCookies(
            session!.client,
            activeTab.sendTarget,
            req.cookiesToImport,
            session!.policy
          );
          actionsExecuted.push(`cookies:import(${res.imported} imported, ${res.rejected} rejected)`);
          recordTrace(
            session!,
            activeTab,
            { type: 'wait' },
            `Imported ${res.imported} cookie(s), rejected ${res.rejected}`,
            req.secrets
          );
        }

        const toRun: ScrapeAction[] = [
          ...(req.actions ?? []),
          ...(req.prompt ? promptToActions(req.prompt) : []),
        ];
        for (const action of toRun) {
          await executeCdpAction(session!, activeTab, action, req.secrets, actionsExecuted, {
            config: this.config,
            navigateTab: this.navigateTab,
            setScreenshot: (s) => {
              screenshot = s;
            },
          });
        }

        if (req.cookieAction === 'summary') {
          cookieSummary = await getRemoteCookieSummary(session!.client, activeTab.sendTarget);
          actionsExecuted.push(`cookies:summary(${cookieSummary.length})`);
        } else if (req.cookieAction === 'export') {
          exportedCookies = await exportRemoteCookies(
            session!.client,
            activeTab.sendTarget,
            Boolean(this.config.allowCookieExport && req.includeCookieValues)
          );
          actionsExecuted.push(`cookies:export(${exportedCookies.length})`);
        }

        if (req.includeScreenshot && !screenshot) {
          const res = await session!.client.send(
            'Page.captureScreenshot',
            { format: 'png' },
            15_000,
            activeTab.sendTarget
          );
          if (typeof res.data === 'string' && res.data) {
            screenshot = `data:image/png;base64,${res.data}`;
          }
        }

        if (activeTab.pendingDialogs.length > 0) {
          warnings.push(...activeTab.pendingDialogs.splice(0));
        }

        const nextState = await snapshotTabWithOopifs(session!.client, activeTab, req.secrets);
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
          ...(cookieSummary ? { cookieSummary } : {}),
          ...(exportedCookies ? { exportedCookies } : {}),
          ...(session!.downloads.size > 0 ? { downloadedFiles: [...session!.downloads.values()] } : {}),
          actionsExecuted,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      } catch (err) {
        const safeMsg = redactTextAndUrls((err as Error).message, req.secrets);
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
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }
    });
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.sessions.delete(sessionId);
    if (session.idleTimer) clearTimeout(session.idleTimer);
    for (const unsub of session.rootUnsubscribers) unsub();
    session.rootUnsubscribers = [];
    for (const tab of session.tabs.values()) {
      await this.cleanupTab(session.client, tab);
    }
    await session.client.close().catch(() => undefined);
    if (session.downloadDir) {
      try {
        fs.rmSync(session.downloadDir, { recursive: true, force: true });
      } catch {
        // ignore temp dir cleanup failure
      }
      session.downloadDir = undefined;
    }
    await this.invokeProviderStopHook(sessionId);
    return true;
  }

  async closeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.deleteSession(id)));
  }
}
