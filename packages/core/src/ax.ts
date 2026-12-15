import * as cheerio from 'cheerio';
import { resolveAbsUrl } from './markdown.js';

export interface IndexedElement {
  index: number;
  role: string;
  tag: string;
  text: string;
  selector: string;
  href?: string;
  name?: string;
  type?: string;
  placeholder?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  required?: boolean;
  formIndex?: number;
  formAction?: string;
  formMethod?: string;
  options?: string[];
  backendNodeId?: number;
}

export interface IndexedForm {
  index: number;
  id?: string;
  name?: string;
  action: string;
  method: string;
  fields: Array<{
    index?: number;
    name: string;
    type: string;
    value?: string;
    placeholder?: string;
    required?: boolean;
  }>;
}

export interface IndexedPageState {
  url: string;
  title: string;
  text: string;
  elements: IndexedElement[];
  forms: IndexedForm[];
  headings: string[];
  elementCount: number;
  truncated: boolean;
}

export interface StateDiff {
  urlChanged: boolean;
  previousUrl?: string;
  newUrl: string;
  titleChanged: boolean;
  addedElements: Array<{ index: number; role: string; text: string }>;
  removedElements: Array<{ role: string; text: string }>;
  summary: string;
}

function inferRole(tag: string, el: cheerio.Cheerio<any>): string {
  const explicit = el.attr('role')?.toLowerCase().trim();
  if (explicit) return explicit;
  if (tag === 'a') return 'link';
  if (tag === 'button') return 'button';
  if (tag === 'select') return 'combobox';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'summary') return 'button';
  if (tag === 'input') {
    const t = (el.attr('type') || 'text').toLowerCase();
    if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
    if (t === 'checkbox') return 'checkbox';
    if (t === 'radio') return 'radio';
    if (t === 'search') return 'searchbox';
    if (t === 'range') return 'slider';
    if (t === 'number') return 'spinbutton';
    return 'textbox';
  }
  return tag;
}

function compactText(raw: string | undefined, max = 90): string {
  if (!raw) return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Builds a compact, numbered accessibility/interactive representation of an HTML document.
 * Gives agents unambiguous numeric targets (e.g. click index=3, fill index=1 text="query") using far fewer tokens than raw HTML.
 */
export function buildIndexedState(
  html: string,
  baseUrl: string,
  options: { maxElements?: number; includeHeadings?: boolean; includeContextText?: boolean } = {}
): IndexedPageState {
  const maxElements = Math.min(Math.max(options.maxElements ?? 120, 10), 400);
  const $ = cheerio.load(html);
  const title = compactText($('title').first().text(), 140);

  const headings: string[] = [];
  if (options.includeHeadings !== false) {
    $('h1, h2, h3').each((_, h) => {
      if (headings.length >= 20) return;
      const t = compactText($(h).text(), 100);
      if (t) headings.push(t);
    });
  }

  // Index forms first so elements can reference their parent form cleanly
  const forms: IndexedForm[] = [];
  const formIndexMap = new WeakMap<object, number>();
  $('form').each((idx, f) => {
    const actionRaw = $(f).attr('action') || baseUrl;
    const action = resolveAbsUrl(actionRaw, baseUrl) ?? baseUrl;
    const method = ($(f).attr('method') || 'GET').toUpperCase();
    const fields: IndexedForm['fields'] = [];
    $(f)
      .find('input, select, textarea')
      .each((_, inp) => {
        const name = $(inp).attr('name');
        if (!name) return;
        const type = ($(inp).attr('type') || inp.tagName.toLowerCase()).toLowerCase();
        fields.push({
          name,
          type,
          value: type === 'password' ? undefined : $(inp).attr('value'),
          placeholder: $(inp).attr('placeholder'),
          required: $(inp).attr('required') !== undefined || undefined,
        });
      });
    const formObj: IndexedForm = {
      index: idx,
      id: $(f).attr('id'),
      name: $(f).attr('name') || `form-${idx}`,
      action,
      method,
      fields,
    };
    forms.push(formObj);
    formIndexMap.set(f, idx);
  });

  const elements: IndexedElement[] = [];
  let truncated = false;

  const interactiveSelector = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    'summary',
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="combobox"]',
  ].join(', ');

  const tagCounts = new Map<string, number>();
  $(interactiveSelector).each((_rawIdx, node) => {
    const tag = node.type === 'tag' ? (node.tagName || '').toLowerCase() : '';
    const tagOrdinal = (tagCounts.get(tag) ?? 0) + 1;
    tagCounts.set(tag, tagOrdinal);

    const el = $(node);
    // Skip clearly hidden elements
    if (el.attr('hidden') !== undefined || el.attr('aria-hidden') === 'true') return;
    const style = (el.attr('style') || '').toLowerCase().replace(/\s+/g, '');
    if (style.includes('display:none') || style.includes('visibility:hidden')) return;

    if (elements.length >= maxElements) {
      truncated = true;
      return;
    }

    const role = inferRole(tag, el);
    const id = el.attr('id');
    const name = el.attr('name');
    const type = el.attr('type')?.toLowerCase();
    const placeholder = compactText(el.attr('placeholder'), 60) || undefined;
    const isPassword = type === 'password';
    const rawValue = isPassword ? undefined : el.attr('value');

    let label = compactText(
      el.attr('aria-label') ||
        (isPassword
          ? ''
          : tag === 'input' || tag === 'textarea'
          ? el.attr('value')
          : el.text()) ||
        el.attr('title') ||
        placeholder ||
        '',
      90
    );

    // Check associated <label for="id">
    if (!label && id) {
      const assoc = $(`label[for="${id.replace(/"/g, '\\"')}"]`).first();
      if (assoc.length > 0) label = compactText(assoc.text(), 90);
    }

    const href = tag === 'a' ? resolveAbsUrl(el.attr('href'), baseUrl) : undefined;
    if (tag === 'a' && !label && !href) return;

    // Build stable CSS selector
    let selector: string;
    if (id) selector = `#${id}`;
    else if (name) selector = `${tag}[name="${name.replace(/"/g, '\\"')}"]`;
    else if (href && el.attr('href')) selector = `a[href="${(el.attr('href') || '').replace(/"/g, '\\"')}"]`;
    else selector = `${tag}:nth-of-type(${tagOrdinal})`;

    const parentFormNode = el.closest('form')[0];
    const formIndex = parentFormNode ? formIndexMap.get(parentFormNode) : undefined;
    const formMeta = formIndex !== undefined ? forms[formIndex] : undefined;

    let optionsList: string[] | undefined;
    if (tag === 'select') {
      optionsList = [];
      el.find('option').each((_, opt) => {
        if (optionsList!.length < 15) {
          optionsList!.push(compactText($(opt).text() || $(opt).attr('value'), 40));
        }
      });
    }

    const index = elements.length + 1;
    elements.push({
      index,
      role,
      tag,
      text: label,
      selector,
      href,
      name,
      type,
      placeholder,
      value: rawValue,
      checked: el.attr('checked') !== undefined ? true : undefined,
      disabled: el.attr('disabled') !== undefined ? true : undefined,
      required: el.attr('required') !== undefined ? true : undefined,
      formIndex,
      formAction: formMeta?.action,
      formMethod: formMeta?.method,
      options: optionsList,
    });

    // Attach index back onto matching form field metadata
    if (formMeta && name) {
      const f = formMeta.fields.find((field) => field.name === name && field.index === undefined);
      if (f) f.index = index;
    }
  });

  // Render ultra-compact text representation for LLM agents
  const lines: string[] = [];
  lines.push(`Page: ${title || '(untitled)'} (${baseUrl})`);
  if (headings.length > 0) {
    lines.push(`Headings: ${headings.slice(0, 6).join(' | ')}`);
  }
  if (options.includeContextText) {
    const preview = compactText($('main, article, body').first().clone().find('script, style, nav, footer').remove().end().text(), 450);
    if (preview) lines.push(`Context: ${preview}`);
  }
  lines.push('');
  for (const e of elements) {
    const attrs: string[] = [];
    if (e.name) attrs.push(`name="${e.name}"`);
    if (e.type && e.type !== 'text' && e.role !== 'button') attrs.push(`type=${e.type}`);
    if (e.placeholder && e.placeholder !== e.text) attrs.push(`placeholder="${e.placeholder}"`);
    if (e.value && e.role !== 'button') attrs.push(`value="${compactText(e.value, 30)}"`);
    if (e.required) attrs.push('required');
    if (e.disabled) attrs.push('disabled');
    if (e.checked) attrs.push('checked');
    if (e.options && e.options.length > 0) attrs.push(`options=[${e.options.slice(0, 6).join(', ')}]`);
    if (e.formMethod && e.role === 'button' && e.formAction) {
      attrs.push(`submits ${e.formMethod} ${shortUrl(e.formAction, baseUrl)}`);
    }
    const labelPart = e.text ? ` "${e.text}"` : '';
    const attrPart = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
    const hrefPart = e.href ? ` -> ${shortUrl(e.href, baseUrl)}` : '';
    lines.push(`[${e.index}] ${e.role}${labelPart}${attrPart}${hrefPart}`);
  }
  if (truncated) {
    lines.push(`... (truncated at ${maxElements} elements)`);
  }

  return {
    url: baseUrl,
    title,
    text: lines.join('\n'),
    elements,
    forms,
    headings,
    elementCount: elements.length,
    truncated,
  };
}

function shortUrl(target: string, baseUrl: string): string {
  try {
    const t = new URL(target);
    const b = new URL(baseUrl);
    if (t.origin === b.origin) return t.pathname + t.search;
    return target;
  } catch {
    return target;
  }
}

function elSignature(e: Pick<IndexedElement, 'role' | 'text' | 'href' | 'name'>): string {
  return `${e.role}|${e.text.toLowerCase()}|${e.href ?? ''}|${e.name ?? ''}`;
}

/**
 * Computes a compact semantic diff between two indexed page states so agents
 * immediately know what changed after clicking, typing, or submitting a form.
 */
export function diffIndexedStates(prev: IndexedPageState | undefined, next: IndexedPageState): StateDiff {
  if (!prev) {
    return {
      urlChanged: true,
      newUrl: next.url,
      titleChanged: true,
      addedElements: next.elements.slice(0, 12).map((e) => ({ index: e.index, role: e.role, text: e.text })),
      removedElements: [],
      summary: `Opened ${next.url} (${next.elementCount} interactive element(s), ${next.forms.length} form(s)).`,
    };
  }
  const prevSigs = new Set(prev.elements.map(elSignature));
  const nextSigs = new Set(next.elements.map(elSignature));
  const added = next.elements
    .filter((e) => !prevSigs.has(elSignature(e)))
    .slice(0, 15)
    .map((e) => ({ index: e.index, role: e.role, text: e.text }));
  const removed = prev.elements
    .filter((e) => !nextSigs.has(elSignature(e)))
    .slice(0, 15)
    .map((e) => ({ role: e.role, text: e.text }));

  const urlChanged = prev.url !== next.url;
  const titleChanged = prev.title !== next.title;
  const parts: string[] = [];
  if (urlChanged) parts.push(`URL -> ${next.url}`);
  if (titleChanged) parts.push(`Title -> "${next.title}"`);
  if (added.length > 0) parts.push(`+${added.length} element(s)`);
  if (removed.length > 0) parts.push(`-${removed.length} element(s)`);
  if (parts.length === 0) parts.push('No interactive element changes detected');

  return {
    urlChanged,
    previousUrl: prev.url,
    newUrl: next.url,
    titleChanged,
    addedElements: added,
    removedElements: removed,
    summary: parts.join(' · '),
  };
}
