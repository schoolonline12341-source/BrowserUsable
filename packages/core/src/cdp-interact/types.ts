import type { IndexedPageState } from '../ax.js';
import type { RawCdpClient } from '../cdp.js';
import { redactSecrets, type DomainPolicy, type SecretVault } from '../domains.js';
import { redactUrlSecrets } from '../security.js';
import type { ActionTraceEntry } from '../types.js';

export interface CdpChildSession {
  targetId: string;
  sessionId: string;
  url: string;
  lastSnapshotOrigin?: string;
  guardUnsubscribe?: () => void;
  unsubscribers: Array<() => void>;
}

export interface CdpRefEntry {
  /** Flattened CDP sessionId for OOPIF/tab, or false for root single-page WebSocket. */
  sendTarget: string | false;
  /** Local data-bu-ref index inside that frame's document. */
  localRef: number;
  /** Live frame URL captured when this ref was indexed (for origin-locked fill_secret). */
  frameUrl: string;
  /** Snapshot origin of this specific frame (parent or OOPIF). */
  frameOrigin?: string;
  /** Optional backendNodeId for anti-ref-spoofing DOM resolution. */
  backendNodeId?: number;
  /** True when the element lives inside an auto-attached child iframe session. */
  isChildFrame: boolean;
}

export interface CdpTabState {
  id: string;
  targetId: string;
  /** Flattened CDP sessionId, or '' when in singlePageMode. */
  sessionId: string;
  /** Send target passed to RawCdpClient.send(): string sessionId or false for page-level WS. */
  sendTarget: string | false;
  owned: boolean;
  singlePageMode: boolean;
  url: string;
  displayUrl: string;
  rawUrlForDisplay: string;
  title?: string;
  rawTitleForDisplay?: string;
  hasSecretFilled: boolean;
  indexedState?: IndexedPageState;
  lastSnapshotOrigin?: string;
  refMap: Map<number, CdpRefEntry>;
  childSessions: Map<string, CdpChildSession>;
  guardUnsubscribe?: () => void;
  unsubscribers: Array<() => void>;
  pendingDialogs: string[];
  lastNetworkActivityAt: number;
  inFlightRequests: number;
}

export interface CdpDownloadRecord {
  guid: string;
  suggestedFilename?: string;
  sizeBytes?: number;
  state: 'inProgress' | 'completed' | 'canceled';
}

export interface CdpLiveSession {
  id: string;
  client: RawCdpClient;
  tabs: Map<string, CdpTabState>;
  activeTabId: string;
  tabCounter: number;
  policy: DomainPolicy;
  hasSecretFilled: boolean;
  singlePageMode: boolean;
  profile?: string;
  downloadDir?: string;
  downloads: Map<string, CdpDownloadRecord>;
  rootUnsubscribers: Array<() => void>;
  actionLog: ActionTraceEntry[];
  createdAt: string;
  lastActiveAt: number;
  mutex: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export interface CdpSessionSummary {
  sessionId: string;
  mode: 'cdp';
  singlePageMode: boolean;
  tabCount: number;
  activeTabId: string;
  activeUrl: string;
  hasSecretFilled: boolean;
  createdAt: string;
  lastActiveAt: string;
  expiresInMs: number;
}

export function redactUrlAndSecrets(urlStr: string, vault?: SecretVault): string {
  if (!urlStr) return '';
  return redactSecrets(redactUrlSecrets(urlStr), vault);
}

export function redactTextAndUrls(text: string, vault?: SecretVault): string {
  if (!text) return '';
  const withSafeUrls = text.replace(/\b(?:wss?|https?):\/\/[^\s"'<>)]+/gi, (m) => redactUrlSecrets(m));
  return redactSecrets(withSafeUrls, vault);
}

export function mergeStickyDomains(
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

export function getOrigin(urlStr: string): string | null {
  try {
    return new URL(urlStr).origin;
  } catch {
    return null;
  }
}

export function setTabUrl(tab: CdpTabState, rawUrl: string, vault?: SecretVault): void {
  tab.url = rawUrl;
  if (vault !== undefined || tab.rawUrlForDisplay !== rawUrl) {
    tab.displayUrl = redactUrlAndSecrets(rawUrl, vault);
    tab.rawUrlForDisplay = rawUrl;
  }
}
