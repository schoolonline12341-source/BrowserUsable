import fs from 'node:fs';
import path from 'node:path';
import type { RawCdpClient } from '../cdp.js';
import {
  assertUrlAllowedByPolicy,
  redactSecrets,
  resolveScopedSecret,
  type SecretVault,
} from '../domains.js';
import { assertSafeUrl, normalizeUrl } from '../security.js';
import type { BrowserUsableConfig, ScrapeAction } from '../types.js';
import { findElementScript } from './snapshot.js';
import {
  getOrigin,
  redactTextAndUrls,
  redactUrlAndSecrets,
  setTabUrl,
  type CdpLiveSession,
  type CdpRefEntry,
  type CdpTabState,
} from './types.js';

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

export interface ActionExecutionContext {
  config: BrowserUsableConfig;
  navigateTab: (
    session: CdpLiveSession,
    tab: CdpTabState,
    rawUrl: string,
    vault?: SecretVault
  ) => Promise<void>;
  setScreenshot: (dataUrl: string) => void;
}

export function promptToActions(prompt: string): ScrapeAction[] {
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

/**
 * Waits for network/frame activity to settle (quiet window ~150ms, bounded by maxWaitMs).
 * When no CDP network/frame events occur (e.g. static SPA update or mock WS), exits after minQuietMs.
 */
export async function waitForSettle(tab: CdpTabState, minQuietMs = 150, maxWaitMs = 2_500): Promise<void> {
  const start = Date.now();
  const deadline = start + maxWaitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    const quietMs = Date.now() - Math.max(start, tab.lastNetworkActivityAt);
    if (tab.inFlightRequests <= 0 && quietMs >= minQuietMs) return;
  }
}

export function recordTrace(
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

function resolveRefTarget(
  tab: CdpTabState,
  globalIndex?: number
): { sendTarget: string | false; localRef?: number; entry?: CdpRefEntry } {
  if (globalIndex !== undefined) {
    const entry = tab.refMap.get(globalIndex);
    if (entry) return { sendTarget: entry.sendTarget, localRef: entry.localRef, entry };
  }
  return { sendTarget: tab.sendTarget, localRef: globalIndex };
}

/**
 * Resolves box center preferring backendNodeId (anti-ref-spoofing) when available,
 * falling back to data-bu-ref / CSS selector lookup.
 */
async function resolveBoxCenter(
  client: RawCdpClient,
  sendTarget: string | false,
  localRef?: number,
  selector?: string,
  backendNodeId?: number
): Promise<{ x: number; y: number }> {
  if (backendNodeId) {
    try {
      await client.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }, 5_000, sendTarget);
      const box = await client.send('DOM.getBoxModel', { backendNodeId }, 5_000, sendTarget);
      const content = (box.model as { content?: number[] } | undefined)?.content;
      if (Array.isArray(content) && content.length >= 8) {
        const x = (content[0] + content[2] + content[4] + content[6]) / 4;
        const y = (content[1] + content[3] + content[5] + content[7]) / 4;
        if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
      }
    } catch {
      // Fall back to Runtime.evaluate geometry lookup
    }
  }
  const script = `(() => {
    const el = ${findElementScript(localRef, selector)};
    if (!el) return { error: 'Element not found (stale ref or missing selector)' };
    el.scrollIntoView?.({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return { error: 'Element has zero size or is hidden' };
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`;
  const res = await client.evaluate<{ x?: number; y?: number; error?: string }>(script, sendTarget);
  if (!res || res.error || typeof res.x !== 'number' || typeof res.y !== 'number') {
    throw new Error(res?.error ?? `Element ${localRef !== undefined ? `[${localRef}]` : selector} not found`);
  }
  return { x: res.x, y: res.y };
}

async function focusElement(
  client: RawCdpClient,
  sendTarget: string | false,
  localRef?: number,
  selector?: string,
  clear = false,
  backendNodeId?: number
): Promise<{ isPassword: boolean }> {
  if (backendNodeId) {
    try {
      const resolved = await client.send('DOM.resolveNode', { backendNodeId }, 5_000, sendTarget);
      const objectId = (resolved.object as { objectId?: string } | undefined)?.objectId;
      if (objectId) {
        const fnRes = await client.send(
          'Runtime.callFunctionOn',
          {
            objectId,
            returnByValue: true,
            functionDeclaration: `function(shouldClear) {
              this.scrollIntoView?.({ block: 'center', inline: 'center' });
              this.focus?.();
              if (shouldClear && 'value' in this) this.select?.();
              const isPassword = this.tagName?.toLowerCase() === 'input' && (this.getAttribute('type') || '').toLowerCase() === 'password';
              return { ok: true, isPassword };
            }`,
            arguments: [{ value: clear }],
          },
          5_000,
          sendTarget
        );
        void client.send('Runtime.releaseObject', { objectId }, 2_000, sendTarget).catch(() => undefined);
        const val = (fnRes.result as { value?: { ok?: boolean; isPassword?: boolean } } | undefined)?.value;
        if (val?.ok) {
          if (clear) await sendBackspace(client, sendTarget);
          return { isPassword: Boolean(val.isPassword) };
        }
      }
    } catch {
      // Fall back to selector/ref evaluation
    }
  }
  const script = `(() => {
    const el = ${findElementScript(localRef, selector)};
    if (!el) return { error: 'Element not found (stale ref or missing selector)' };
    el.scrollIntoView?.({ block: 'center', inline: 'center' });
    el.focus?.();
    if (${JSON.stringify(clear)} && 'value' in el) {
      el.select?.();
    }
    const isPassword = el.tagName?.toLowerCase() === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'password';
    return { ok: true, isPassword };
  })()`;
  const res = await client.evaluate<{ ok?: boolean; isPassword?: boolean; error?: string }>(
    script,
    sendTarget
  );
  if (!res?.ok) {
    throw new Error(res?.error ?? `Element ${localRef !== undefined ? `[${localRef}]` : selector} not found`);
  }
  if (clear) await sendBackspace(client, sendTarget);
  return { isPassword: Boolean(res.isPassword) };
}

async function sendBackspace(client: RawCdpClient, sendTarget: string | false): Promise<void> {
  await client.send(
    'Input.dispatchKeyEvent',
    { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
    10_000,
    sendTarget
  );
  await client.send(
    'Input.dispatchKeyEvent',
    { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
    10_000,
    sendTarget
  );
}

async function dispatchKey(client: RawCdpClient, sendTarget: string | false, keyName: string): Promise<void> {
  const def = KEY_DEFS[keyName] ?? { key: keyName, code: keyName, windowsVirtualKeyCode: 0 };
  await client.send(
    'Input.dispatchKeyEvent',
    {
      type: 'keyDown',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.windowsVirtualKeyCode,
      ...(def.text ? { text: def.text } : {}),
    },
    10_000,
    sendTarget
  );
  await client.send(
    'Input.dispatchKeyEvent',
    {
      type: 'keyUp',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.windowsVirtualKeyCode,
    },
    10_000,
    sendTarget
  );
}

function resolveJailedFiles(files: string[], config: BrowserUsableConfig): string[] {
  if (!config.allowLocalFileParse) {
    throw new Error(
      'Refusing upload: local file access is disabled by default. Set BROWSERUSABLE_ALLOW_LOCAL_FILES=true to opt in.'
    );
  }
  const rootDir = fs.realpathSync(path.resolve(config.allowedFileRoot ?? process.cwd()));
  const rootPrefix = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  const out: string[] = [];
  for (const raw of files) {
    const resolved = path.resolve(rootDir, raw);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Upload file not found: ${path.basename(raw)}`);
    }
    const real = fs.realpathSync(resolved);
    if (real !== rootDir && !real.startsWith(rootPrefix)) {
      throw new Error(`Refusing upload: file "${path.basename(raw)}" escapes allowedFileRoot`);
    }
    out.push(real);
  }
  return out;
}

export async function executeCdpAction(
  session: CdpLiveSession,
  tab: CdpTabState,
  action: ScrapeAction,
  vault: SecretVault | undefined,
  actionsExecuted: string[],
  ctx: ActionExecutionContext
): Promise<void> {
  const { config, navigateTab, setScreenshot } = ctx;
  switch (action.type) {
    case 'navigate': {
      if (!action.url) throw new Error('navigate action requires url');
      await navigateTab(session, tab, action.url, vault);
      actionsExecuted.push(`navigate(${tab.displayUrl})`);
      recordTrace(session, tab, action, `Navigated to ${tab.displayUrl}`, vault);
      break;
    }
    case 'wait': {
      const ms = Math.min(Math.max(action.milliseconds ?? 300, 0), 10_000);
      await new Promise((r) => setTimeout(r, ms));
      actionsExecuted.push(`wait(${ms})`);
      break;
    }
    case 'click': {
      const target = resolveRefTarget(tab, action.index);
      const { x, y } = await resolveBoxCenter(
        session.client,
        target.sendTarget,
        target.localRef,
        action.selector,
        target.entry?.backendNodeId
      );
      await session.client.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseMoved', x, y },
        10_000,
        target.sendTarget
      );
      await session.client.send(
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
        10_000,
        target.sendTarget
      );
      await session.client.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
        10_000,
        target.sendTarget
      );
      await waitForSettle(tab, 150, 2_500);
      const liveHref = await session.client
        .evaluate<string>('location.href', tab.sendTarget)
        .catch(() => tab.url);
      if (liveHref && /^https?:/i.test(liveHref)) {
        assertUrlAllowedByPolicy(liveHref, session.policy);
        await assertSafeUrl(liveHref, { allowPrivateNetwork: config.allowPrivateNetwork });
      }
      setTabUrl(tab, liveHref || tab.url, vault);
      actionsExecuted.push(`click(${action.index !== undefined ? `[${action.index}]` : action.selector})`);
      recordTrace(session, tab, action, `Clicked at (${Math.round(x)}, ${Math.round(y)})`, vault);
      break;
    }
    case 'fill':
    case 'write': {
      const text = action.text ?? action.value ?? '';
      const target = resolveRefTarget(tab, action.index);
      const { isPassword } = await focusElement(
        session.client,
        target.sendTarget,
        target.localRef,
        action.selector,
        action.type === 'fill',
        target.entry?.backendNodeId
      );
      if (isPassword) {
        tab.hasSecretFilled = true;
        session.hasSecretFilled = true;
      }
      await session.client.send('Input.insertText', { text }, 10_000, target.sendTarget);
      actionsExecuted.push(
        `${action.type}(${action.index !== undefined ? `[${action.index}]` : action.selector})`
      );
      recordTrace(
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
      // Always resolve live href and origin against the TARGET FRAME (never parent origin for an OOPIF!)
      const target = resolveRefTarget(tab, action.index);
      const expectedOrigin = target.entry?.isChildFrame ? target.entry.frameOrigin : tab.lastSnapshotOrigin;
      const liveHref = await session.client.evaluate<string>('location.href', target.sendTarget);
      const liveOrigin = getOrigin(liveHref);
      if (!expectedOrigin || !liveOrigin || liveOrigin !== expectedOrigin) {
        throw new Error(
          `Refusing fill_secret: origin changed since last snapshot (${expectedOrigin ?? 'unknown'} -> ${liveOrigin ?? 'unknown'})`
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
      await focusElement(
        session.client,
        target.sendTarget,
        target.localRef,
        action.selector,
        true,
        target.entry?.backendNodeId
      );
      await session.client.send('Input.insertText', { text: resolved }, 10_000, target.sendTarget);
      actionsExecuted.push(`fill_secret([redacted:${action.secretKey}])`);
      recordTrace(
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
      await dispatchKey(session.client, tab.sendTarget, key);
      if (key === 'Enter') {
        await waitForSettle(tab, 150, 2_500);
        const liveHref = await session.client
          .evaluate<string>('location.href', tab.sendTarget)
          .catch(() => tab.url);
        if (liveHref && /^https?:/i.test(liveHref)) {
          assertUrlAllowedByPolicy(liveHref, session.policy);
          await assertSafeUrl(liveHref, { allowPrivateNetwork: config.allowPrivateNetwork });
        }
        setTabUrl(tab, liveHref || tab.url, vault);
      }
      actionsExecuted.push(`press(${key})`);
      recordTrace(session, tab, action, `Pressed ${key}`, vault);
      break;
    }
    case 'select': {
      const val = action.value ?? action.text ?? '';
      const safeVal = redactSecrets(val, vault);
      const target = resolveRefTarget(tab, action.index);
      const script = `(() => {
        const el = ${findElementScript(target.localRef, action.selector)};
        if (!el) return { error: 'Element not found' };
        el.value = ${JSON.stringify(val)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true };
      })()`;
      const res = await session.client.evaluate<{ ok?: boolean; error?: string }>(script, target.sendTarget);
      if (!res?.ok) throw new Error(res?.error ?? 'select failed');
      actionsExecuted.push(`select(${safeVal})`);
      recordTrace(session, tab, action, `Selected value "${safeVal}"`, vault);
      break;
    }
    case 'upload': {
      if (!action.files || action.files.length === 0) throw new Error('upload action requires files[]');
      const jailedFiles = resolveJailedFiles(action.files, config);
      const target = resolveRefTarget(tab, action.index);
      let backendNodeId = target.entry?.backendNodeId;
      if (!backendNodeId) {
        const evalRes = await session.client.send(
          'Runtime.evaluate',
          { expression: findElementScript(target.localRef, action.selector), returnByValue: false },
          5_000,
          target.sendTarget
        );
        const objectId = (evalRes.result as { objectId?: string } | undefined)?.objectId;
        if (!objectId) throw new Error('File input element not found');
        const desc = await session.client.send('DOM.describeNode', { objectId }, 5_000, target.sendTarget);
        backendNodeId = (desc.node as { backendNodeId?: number } | undefined)?.backendNodeId;
        void session.client
          .send('Runtime.releaseObject', { objectId }, 2_000, target.sendTarget)
          .catch(() => undefined);
      }
      if (!backendNodeId) throw new Error('Could not resolve backendNodeId for file input');
      await session.client.send(
        'DOM.setFileInputFiles',
        { files: jailedFiles, backendNodeId },
        10_000,
        target.sendTarget
      );
      actionsExecuted.push(`upload(${jailedFiles.length} file(s))`);
      recordTrace(
        session,
        tab,
        { type: 'upload', index: action.index },
        `Uploaded ${jailedFiles.length} file(s)`,
        vault
      );
      break;
    }
    case 'scroll': {
      const deltaY = action.direction === 'up' ? -600 : 600;
      await session.client.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseWheel', x: 400, y: 400, deltaX: 0, deltaY },
        10_000,
        tab.sendTarget
      );
      actionsExecuted.push(`scroll(${action.direction ?? 'down'})`);
      break;
    }
    case 'back':
    case 'forward': {
      const hist = (await session.client.send('Page.getNavigationHistory', {}, 10_000, tab.sendTarget)) as {
        currentIndex?: number;
        entries?: Array<{ id: number; url: string }>;
      };
      const curIdx = typeof hist.currentIndex === 'number' ? hist.currentIndex : 0;
      const nextIdx = action.type === 'back' ? curIdx - 1 : curIdx + 1;
      const entry = hist.entries?.[nextIdx];
      if (!entry) throw new Error(`No ${action.type} history entry available`);
      assertUrlAllowedByPolicy(entry.url, session.policy);
      if (/^https?:/i.test(entry.url)) {
        await assertSafeUrl(entry.url, { allowPrivateNetwork: config.allowPrivateNetwork });
      }
      await session.client.send('Page.navigateToHistoryEntry', { entryId: entry.id }, 10_000, tab.sendTarget);
      await waitForSettle(tab, 150, 2_500);
      setTabUrl(tab, entry.url, vault);
      actionsExecuted.push(action.type);
      recordTrace(session, tab, action, `Navigated ${action.type} to ${tab.displayUrl}`, vault);
      break;
    }
    case 'screenshot': {
      const res = await session.client.send(
        'Page.captureScreenshot',
        { format: 'png' },
        15_000,
        tab.sendTarget
      );
      if (typeof res.data === 'string' && res.data) {
        setScreenshot(`data:image/png;base64,${res.data}`);
      }
      actionsExecuted.push('screenshot');
      break;
    }
    case 'submit': {
      const target = resolveRefTarget(tab, action.index);
      const script = `(() => {
        const el = ${findElementScript(target.localRef, action.selector)};
        const form = el ? (el.tagName?.toLowerCase() === 'form' ? el : el.form || el.closest?.('form')) : null;
        if (!form) return { error: 'Form not found' };
        if (typeof form.requestSubmit === 'function') form.requestSubmit();
        else form.submit();
        return { ok: true };
      })()`;
      const res = await session.client.evaluate<{ ok?: boolean; error?: string }>(script, target.sendTarget);
      if (!res?.ok) throw new Error(res?.error ?? 'submit failed');
      await waitForSettle(tab, 150, 2_500);
      const liveHref = await session.client
        .evaluate<string>('location.href', tab.sendTarget)
        .catch(() => tab.url);
      if (liveHref && /^https?:/i.test(liveHref)) {
        assertUrlAllowedByPolicy(liveHref, session.policy);
        await assertSafeUrl(liveHref, { allowPrivateNetwork: config.allowPrivateNetwork });
      }
      setTabUrl(tab, liveHref || tab.url, vault);
      actionsExecuted.push('submit');
      recordTrace(session, tab, action, 'Submitted form', vault);
      break;
    }
    case 'evaluate': {
      if (!config.allowCdpEval) {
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
      await session.client.evaluate(action.script, tab.sendTarget);
      actionsExecuted.push('evaluate(script)');
      recordTrace(session, tab, { type: 'evaluate' }, 'Executed custom script', vault);
      break;
    }
  }
}
