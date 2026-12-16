import type { IndexedElement, IndexedForm, IndexedPageState } from '../ax.js';
import type { RawCdpClient } from '../cdp.js';
import type { SecretVault } from '../domains.js';
import {
  getOrigin,
  redactTextAndUrls,
  redactUrlAndSecrets,
  setTabUrl,
  type CdpRefEntry,
  type CdpTabState,
} from './types.js';

export const SNAPSHOT_SCRIPT = `(() => {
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

export function findElementScript(ref?: number, selector?: string): string {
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

interface RawFrameSnapshot {
  url: string;
  title: string;
  headings: string[];
  contextText: string;
  elements: IndexedElement[];
  forms: IndexedForm[];
  truncated: boolean;
}

/**
 * Optionally resolves a DOM element's backendNodeId for anti-ref-spoofing.
 * Falls back cleanly to undefined on mock/minimal CDP endpoints without DOM.describeNode.
 */
async function tryResolveBackendNodeId(
  client: RawCdpClient,
  sendTarget: string | false,
  localRef: number
): Promise<number | undefined> {
  try {
    const evalRes = await client.send(
      'Runtime.evaluate',
      {
        expression: findElementScript(localRef, undefined),
        returnByValue: false,
      },
      2_500,
      sendTarget
    );
    const objectId = (evalRes.result as { objectId?: string } | undefined)?.objectId;
    if (!objectId) return undefined;
    const desc = await client.send('DOM.describeNode', { objectId }, 2_500, sendTarget);
    const backendNodeId = (desc.node as { backendNodeId?: number } | undefined)?.backendNodeId;
    void client.send('Runtime.releaseObject', { objectId }, 2_000, sendTarget).catch(() => undefined);
    return typeof backendNodeId === 'number' && backendNodeId > 0 ? backendNodeId : undefined;
  } catch {
    return undefined;
  }
}

export async function snapshotTabWithOopifs(
  client: RawCdpClient,
  tab: CdpTabState,
  vault?: SecretVault
): Promise<IndexedPageState> {
  const raw = await client.evaluate<RawFrameSnapshot>(SNAPSHOT_SCRIPT, tab.sendTarget);
  const rawUrl = raw?.url || tab.url;
  setTabUrl(tab, rawUrl, vault);
  const rawTitle = raw?.title || '';
  if (vault !== undefined || tab.rawTitleForDisplay !== rawTitle) {
    tab.title = redactTextAndUrls(rawTitle, vault);
    tab.rawTitleForDisplay = rawTitle;
  }
  const safeUrl = tab.displayUrl;
  const safeTitle = tab.title ?? '';
  const safeHeadings = (raw?.headings ?? []).map((h) => redactTextAndUrls(h, vault));
  const safeContext = redactTextAndUrls(raw?.contextText ?? '', vault);

  const nextRefMap = new Map<number, CdpRefEntry>();
  const mainOrigin = getOrigin(rawUrl) ?? undefined;
  const safeElements: IndexedElement[] = [];
  let truncated = Boolean(raw?.truncated);

  const appendFrameElements = async (
    frameElements: IndexedElement[],
    sendTarget: string | false,
    frameUrl: string,
    frameOrigin: string | undefined,
    isChildFrame: boolean,
    frameLabel?: string
  ) => {
    for (const el of frameElements) {
      if (safeElements.length >= 200) {
        truncated = true;
        break;
      }
      const globalIndex = safeElements.length + 1;
      const backendNodeId = await tryResolveBackendNodeId(client, sendTarget, el.index);
      nextRefMap.set(globalIndex, {
        sendTarget,
        localRef: el.index,
        frameUrl,
        frameOrigin,
        backendNodeId,
        isChildFrame,
      });
      const baseText = redactTextAndUrls(el.text, vault);
      safeElements.push({
        ...el,
        index: globalIndex,
        selector: `[data-bu-ref="${el.index}"]`,
        backendNodeId,
        text: frameLabel ? `[iframe:${frameLabel}] ${baseText}` : baseText,
        name: el.name ? redactTextAndUrls(el.name, vault) : undefined,
        value: el.value !== undefined ? redactTextAndUrls(el.value, vault) : undefined,
        href: el.href ? redactUrlAndSecrets(el.href, vault) : undefined,
        placeholder: el.placeholder ? redactTextAndUrls(el.placeholder, vault) : undefined,
        options: el.options ? el.options.map((o) => redactTextAndUrls(o, vault)) : undefined,
      });
    }
  };

  await appendFrameElements(raw?.elements ?? [], tab.sendTarget, rawUrl, mainOrigin, false);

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

  // Snapshot all auto-attached cross-origin iframe (OOPIF) child sessions
  let frameCounter = 0;
  for (const child of tab.childSessions.values()) {
    frameCounter += 1;
    try {
      const childRaw = await client.evaluate<RawFrameSnapshot>(SNAPSHOT_SCRIPT, child.sessionId);
      if (!childRaw || !Array.isArray(childRaw.elements) || childRaw.elements.length === 0) continue;
      const childUrl = childRaw.url || child.url;
      const childOrigin = getOrigin(childUrl) ?? undefined;
      child.url = childUrl;
      child.lastSnapshotOrigin = childOrigin;
      const label = childOrigin && childOrigin !== 'null' ? childOrigin : `f${frameCounter}`;
      await appendFrameElements(childRaw.elements, child.sessionId, childUrl, childOrigin, true, label);
      if (childRaw.forms?.length) {
        for (const f of childRaw.forms) {
          safeForms.push({
            ...f,
            index: safeForms.length + 1,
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
          });
        }
      }
      if (childRaw.truncated) truncated = true;
    } catch {
      // Child frame may have detached mid-snapshot
    }
  }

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
  if (truncated) lines.push('... (truncated)');

  const state: IndexedPageState = {
    url: safeUrl,
    title: safeTitle,
    text: lines.join('\n'),
    elements: safeElements,
    forms: safeForms,
    headings: safeHeadings,
    elementCount: safeElements.length,
    truncated,
  };

  tab.refMap = nextRefMap;
  tab.lastSnapshotOrigin = mainOrigin;
  tab.indexedState = state;
  return state;
}
