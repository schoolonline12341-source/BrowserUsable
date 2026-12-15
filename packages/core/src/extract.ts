import * as cheerio from 'cheerio';
import { completeWithLlm, extractJsonFromText, getLlmStatus } from './llm.js';
import type { BrowserUsableConfig, ExtractedMeta } from './types_local.js';

// Re-export helpers to avoid circular import
function coerceValue(raw: unknown, schema: Record<string, unknown>): unknown {
  const type = schema.type;
  if (raw === undefined || raw === null) return null;
  if (type === 'string') return String(raw).trim();
  if (type === 'number' || type === 'integer') {
    const num = typeof raw === 'number' ? raw : Number.parseFloat(String(raw).replace(/[^0-9.-]/g, ''));
    if (Number.isNaN(num)) return null;
    return type === 'integer' ? Math.round(num) : num;
  }
  if (type === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    const s = String(raw).toLowerCase().trim();
    if (['true', 'yes', '1', 'in stock', 'available', 'enabled'].includes(s)) return true;
    if (['false', 'no', '0', 'out of stock', 'unavailable', 'disabled'].includes(s)) return false;
    return null;
  }
  if (type === 'array') {
    return Array.isArray(raw) ? raw : [raw];
  }
  return raw;
}

function findInJsonLd(jsonLd: unknown[], fieldKey: string): unknown {
  const lower = fieldKey.toLowerCase();
  const aliases: Record<string, string[]> = {
    title: ['name', 'headline', 'title'],
    name: ['name', 'headline', 'title'],
    description: ['description', 'abstract'],
    author: ['author', 'creator'],
    price: ['price', 'offers'],
    date: ['datepublished', 'datecreated', 'datemodified'],
    publisheddate: ['datepublished', 'datecreated'],
    image: ['image', 'thumbnailurl'],
    rating: ['aggregaterating', 'ratingvalue'],
    url: ['url', '@id'],
  };
  const targets = aliases[lower] ?? [lower];

  for (const obj of jsonLd) {
    if (!obj || typeof obj !== 'object') continue;
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (targets.includes(k.toLowerCase())) {
        if (k.toLowerCase() === 'offers' && v && typeof v === 'object') {
          const offers = Array.isArray(v) ? v[0] : v;
          if (offers && typeof offers === 'object' && 'price' in offers) {
            return (offers as Record<string, unknown>).price;
          }
        }
        if (k.toLowerCase() === 'author' && v && typeof v === 'object') {
          const author = Array.isArray(v) ? v[0] : v;
          if (author && typeof author === 'object' && 'name' in author) {
            return (author as Record<string, unknown>).name;
          }
        }
        if (k.toLowerCase() === 'aggregaterating' && v && typeof v === 'object' && 'ratingValue' in v) {
          return (v as Record<string, unknown>).ratingValue;
        }
        return v;
      }
    }
  }
  return undefined;
}

function findByLabelOrPattern(
  key: string,
  schema: Record<string, unknown>,
  text: string,
  $: cheerio.CheerioAPI,
  meta: {
    title?: string;
    description?: string;
    author?: string;
    publishedTime?: string;
    ogImage?: string;
    url?: string;
  }
): unknown {
  // Explicit x-selector hint supported!
  if (typeof schema['x-selector'] === 'string') {
    const el = $(schema['x-selector']).first();
    const val = el.text().trim() || el.attr('content') || el.attr('href');
    if (val) return coerceValue(val, schema);
  }

  const lower = key.toLowerCase().replace(/[_-]/g, ' ');
  const compact = key.toLowerCase().replace(/[_-]/g, '');

  // Metadata shortcuts
  if (['title', 'name', 'heading', 'headline'].includes(compact) && meta.title) return meta.title;
  if (['description', 'summary', 'subtitle', 'excerpt'].includes(compact) && meta.description)
    return meta.description;
  if (['author', 'byline', 'creator'].includes(compact) && meta.author) return meta.author;
  if (
    ['date', 'published', 'publishedat', 'publisheddate', 'publishedtime'].includes(compact) &&
    meta.publishedTime
  ) {
    return meta.publishedTime;
  }
  if (['image', 'ogimage', 'thumbnail', 'cover'].includes(compact) && meta.ogImage) return meta.ogImage;
  if (['url', 'sourceurl', 'link'].includes(compact) && meta.url) return meta.url;

  // Definition list <dt>/<dd> and table row <th>/<td> matching
  let kvMatch: string | undefined;
  $('tr').each((_, tr) => {
    if (kvMatch) return;
    const cells = $(tr).find('th, td');
    if (cells.length >= 2) {
      const label = $(cells[0])
        .text()
        .toLowerCase()
        .replace(/[:\s]+/g, ' ')
        .trim();
      if (label === lower || label.includes(lower)) {
        kvMatch = $(cells[1]).text().replace(/\s+/g, ' ').trim();
      }
    }
  });
  if (!kvMatch) {
    $('dt').each((_, dt) => {
      if (kvMatch) return;
      const label = $(dt)
        .text()
        .toLowerCase()
        .replace(/[:\s]+/g, ' ')
        .trim();
      if (label === lower || label.includes(lower)) {
        kvMatch = $(dt).next('dd').text().replace(/\s+/g, ' ').trim();
      }
    });
  }
  if (kvMatch) return coerceValue(kvMatch, schema);

  // Common typed patterns
  if (lower.includes('email')) {
    const m = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    if (m)
      return schema.type === 'array'
        ? [...new Set(text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ?? [])]
        : m[0];
  }
  if (lower.includes('price') || lower.includes('cost') || lower.includes('amount')) {
    const m = text.match(/[$€£¥]\s?\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?/);
    if (m) return coerceValue(m[0], schema);
  }
  if (lower.includes('phone') || lower.includes('tel')) {
    const m = text.match(/(?:\+\d{1,3}[\s-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/);
    if (m) return m[0];
  }
  if (schema.type === 'array') {
    const itemsSchema = (schema.items ?? {}) as Record<string, unknown>;
    if (itemsSchema.type === 'object' && itemsSchema.properties) {
      // Try extracting rows from HTML tables first
      const rows = extractTableObjects($, itemsSchema.properties as Record<string, Record<string, unknown>>);
      if (rows.length > 0) return rows;
    }
    // Extract list items under matching heading
    const items: string[] = [];
    $('h1, h2, h3, h4').each((_, h) => {
      if (items.length > 0) return;
      const heading = $(h).text().toLowerCase();
      if (heading.includes(lower)) {
        const list = $(h).nextAll('ul, ol').first();
        list.find('li').each((__, li) => {
          const t = $(li).text().replace(/\s+/g, ' ').trim();
          if (t) items.push(t);
        });
      }
    });
    if (items.length > 0) return items;
    if (lower === 'links') {
      const links: string[] = [];
      $('a[href]').each((_, a) => {
        const href = $(a).attr('href');
        if (href && /^https?:\/\//.test(href)) links.push(href);
      });
      return [...new Set(links)].slice(0, 50);
    }
    if (lower === 'headings') {
      const hs: string[] = [];
      $('h1, h2, h3').each((_, h) => {
        const t = $(h).text().trim();
        if (t) hs.push(t);
      });
      return hs;
    }
  }

  // Inline "Label: value" text match
  const escaped = lower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const labelRe = new RegExp(`${escaped}\\s*[:\\-]\\s*([^\\n|]{1,120})`, 'i');
  const m = text.match(labelRe);
  if (m) return coerceValue(m[1].trim(), schema);

  return null;
}

function extractTableObjects(
  $: cheerio.CheerioAPI,
  props: Record<string, Record<string, unknown>>
): Array<Record<string, unknown>> {
  const propKeys = Object.keys(props);
  let best: Array<Record<string, unknown>> = [];

  $('table').each((_, table) => {
    const headers: string[] = [];
    $(table)
      .find('thead tr th, tr:first-child th')
      .each((__, th) => {
        headers.push($(th).text().toLowerCase().trim());
      });
    if (headers.length === 0) return;

    const rows: Array<Record<string, unknown>> = [];
    $(table)
      .find('tbody tr, tr')
      .each((rowIdx, tr) => {
        if (rowIdx === 0 && $(tr).find('th').length > 0) return;
        const cells = $(tr).find('td');
        if (cells.length === 0) return;
        const obj: Record<string, unknown> = {};
        let filled = 0;
        for (const key of propKeys) {
          const lk = key.toLowerCase().replace(/[_-]/g, ' ');
          const idx = headers.findIndex((h) => h === lk || h.includes(lk) || lk.includes(h));
          if (idx !== -1 && idx < cells.length) {
            obj[key] = coerceValue($(cells[idx]).text().replace(/\s+/g, ' ').trim(), props[key]);
            filled++;
          } else {
            obj[key] = null;
          }
        }
        if (filled > 0) rows.push(obj);
      });
    if (rows.length > best.length) best = rows;
  });

  return best;
}

function extractBySchemaHeuristic(
  schema: Record<string, unknown>,
  html: string,
  markdown: string,
  meta: {
    title?: string;
    description?: string;
    author?: string;
    publishedTime?: string;
    ogImage?: string;
    url?: string;
    jsonLd?: unknown[];
  }
): unknown {
  const $ = cheerio.load(html);
  const jsonLd = meta.jsonLd ?? [];

  if (schema.type === 'object' && schema.properties && typeof schema.properties === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, propSchemaRaw] of Object.entries(schema.properties as Record<string, unknown>)) {
      const propSchema = (propSchemaRaw ?? {}) as Record<string, unknown>;
      const ldVal = findInJsonLd(jsonLd, key);
      if (ldVal !== undefined) {
        out[key] = coerceValue(ldVal, propSchema);
        continue;
      }
      out[key] = findByLabelOrPattern(key, propSchema, markdown, $, meta);
    }
    return out;
  }

  // No schema provided: return compact structured digest
  const headings: string[] = [];
  $('h1, h2, h3').each((_, h) => {
    const t = $(h).text().replace(/\s+/g, ' ').trim();
    if (t) headings.push(t);
  });
  const emails = [...new Set(markdown.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ?? [])];
  const prices = [...new Set(markdown.match(/[$€£¥]\s?\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?/g) ?? [])].slice(
    0,
    20
  );
  return {
    title: meta.title ?? null,
    description: meta.description ?? null,
    author: meta.author ?? null,
    publishedTime: meta.publishedTime ?? null,
    url: meta.url ?? null,
    headings: headings.slice(0, 25),
    prices,
    emails,
    jsonLd: jsonLd.slice(0, 5),
  };
}

export async function extractStructuredData(params: {
  config: BrowserUsableConfig;
  html: string;
  markdown: string;
  meta: ExtractedMeta & { url: string };
  schema?: Record<string, unknown>;
  prompt?: string;
  systemPrompt?: string;
}): Promise<{ data: unknown; mode: 'llm' | 'heuristic'; llmProvider?: string }> {
  const llmStatus = getLlmStatus(params.config);
  if (llmStatus.configured) {
    const schemaText = params.schema
      ? JSON.stringify(params.schema, null, 2)
      : 'Infer the best structured JSON object.';
    const contentSlice = params.markdown.slice(0, 24_000);
    const llmResp = await completeWithLlm(params.config, {
      systemPrompt:
        params.systemPrompt ??
        'You extract accurate structured JSON strictly from the provided web page content. Return ONLY valid JSON. Use null for missing fields. Do not fabricate data.',
      userPrompt: `Source URL: ${params.meta.url}\n\nInstruction: ${params.prompt ?? 'Extract fields matching the schema.'}\n\nTarget JSON Schema:\n${schemaText}\n\nPage Content (Markdown):\n${contentSlice}`,
      jsonMode: true,
    });
    if (llmResp) {
      const parsed = extractJsonFromText(llmResp.text);
      if (parsed !== null) {
        return { data: parsed, mode: 'llm', llmProvider: llmResp.provider };
      }
    }
  }

  const data = extractBySchemaHeuristic(params.schema ?? {}, params.html, params.markdown, {
    title: params.meta.title,
    description: params.meta.description,
    author: params.meta.author,
    publishedTime: params.meta.publishedTime,
    ogImage: params.meta.ogImage,
    url: params.meta.url,
    jsonLd: params.meta.jsonLd,
  });
  return { data, mode: 'heuristic' };
}
