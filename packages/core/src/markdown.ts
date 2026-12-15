import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import { parseHTML } from 'linkedom';
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import type { BrandingData } from './types.js';

export function estimateTokens(text: string): number {
  if (!text) return 0;
  // Blend char/4 with word count heuristic for realistic LLM token estimate
  const charEst = text.length / 4;
  const wordEst = text.trim().split(/\s+/).filter(Boolean).length * 1.3;
  return Math.max(1, Math.round((charEst + wordEst) / 2));
}

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 24);
}

/** 64-bit SimHash over word trigrams for fast near-duplicate crawl detection */
export function simHash64(text: string): string {
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = normalized.split(' ').filter((w) => w.length > 2);
  if (words.length === 0) return '0000000000000000';

  const features: string[] = [];
  for (let i = 0; i < words.length; i++) {
    features.push(words[i]);
    if (i + 1 < words.length) features.push(`${words[i]} ${words[i + 1]}`);
  }

  const weights = new Int32Array(64);
  for (const feat of features.slice(0, 4000)) {
    const hash = crypto.createHash('sha256').update(feat).digest();
    for (let byteIdx = 0; byteIdx < 8; byteIdx++) {
      const b = hash[byteIdx];
      for (let bit = 0; bit < 8; bit++) {
        const pos = byteIdx * 8 + bit;
        weights[pos] += (b & (1 << bit)) !== 0 ? 1 : -1;
      }
    }
  }
  let out = BigInt(0);
  for (let i = 0; i < 64; i++) {
    if (weights[i] > 0) {
      out |= BigInt(1) << BigInt(i);
    }
  }
  return out.toString(16).padStart(16, '0');
}

export function hammingDistanceHex64(a: string, b: string): number {
  let x = BigInt('0x' + a) ^ BigInt('0x' + b);
  let dist = 0;
  while (x > 0n) {
    dist += Number(x & 1n);
    x >>= 1n;
  }
  return dist;
}

export function resolveAbsUrl(raw: string | undefined, baseUrl: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('javascript:') ||
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('tel:') ||
    trimmed.startsWith('data:')
  ) {
    return undefined;
  }
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return undefined;
    resolved.hash = '';
    return resolved.toString();
  } catch {
    return undefined;
  }
}

export interface ExtractedMeta {
  title?: string;
  description?: string;
  language?: string;
  canonical?: string;
  author?: string;
  publishedTime?: string;
  modifiedTime?: string;
  siteName?: string;
  keywords?: string[];
  ogImage?: string;
  favicon?: string;
  jsonLd: unknown[];
}

export function extractMeta(html: string, baseUrl: string): ExtractedMeta {
  const $ = cheerio.load(html);
  const meta = (selector: string): string | undefined => {
    const v = $(selector).first().attr('content')?.trim();
    return v || undefined;
  };

  const title =
    meta('meta[property="og:title"]') ||
    meta('meta[name="twitter:title"]') ||
    $('title').first().text().trim() ||
    $('h1').first().text().trim() ||
    undefined;

  const description =
    meta('meta[name="description"]') ||
    meta('meta[property="og:description"]') ||
    meta('meta[name="twitter:description"]') ||
    undefined;

  const language = $('html').attr('lang')?.trim() || meta('meta[http-equiv="content-language"]') || undefined;
  const canonicalRaw = $('link[rel="canonical"]').attr('href');
  const canonical = resolveAbsUrl(canonicalRaw, baseUrl);
  const author = meta('meta[name="author"]') || meta('meta[property="article:author"]') || undefined;
  const publishedTime =
    meta('meta[property="article:published_time"]') ||
    meta('meta[name="date"]') ||
    $('time[datetime]').first().attr('datetime') ||
    undefined;
  const modifiedTime =
    meta('meta[property="article:modified_time"]') || meta('meta[property="og:updated_time"]') || undefined;
  const siteName = meta('meta[property="og:site_name"]') || undefined;
  const kwRaw = meta('meta[name="keywords"]');
  const keywords = kwRaw
    ? kwRaw
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)
    : undefined;

  const ogImage = resolveAbsUrl(
    meta('meta[property="og:image"]') || meta('meta[name="twitter:image"]'),
    baseUrl
  );
  const favicon = resolveAbsUrl(
    $('link[rel="icon"]').attr('href') ||
      $('link[rel="shortcut icon"]').attr('href') ||
      $('link[rel="apple-touch-icon"]').attr('href') ||
      '/favicon.ico',
    baseUrl
  );

  const jsonLd: unknown[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).text().trim();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) jsonLd.push(...parsed);
      else jsonLd.push(parsed);
    } catch {
      // ignore invalid JSON-LD
    }
  });

  return {
    title,
    description,
    language,
    canonical,
    author,
    publishedTime,
    modifiedTime,
    siteName,
    keywords,
    ogImage,
    favicon,
    jsonLd,
  };
}

export function extractBranding(html: string, baseUrl: string): BrandingData {
  const $ = cheerio.load(html);
  const meta = extractMeta(html, baseUrl);
  const themeColor =
    $('meta[name="theme-color"]').attr('content')?.trim() ||
    $('meta[name="msapplication-TileColor"]').attr('content')?.trim() ||
    undefined;

  const colors = new Set<string>();
  const fonts = new Set<string>();
  const cssVariables: Record<string, string> = {};

  if (themeColor) colors.add(themeColor);

  const styleTexts: string[] = [];
  $('style').each((_, el) => {
    styleTexts.push($(el).text());
  });
  $('[style]').each((_, el) => {
    const s = $(el).attr('style');
    if (s) styleTexts.push(s);
  });

  const combined = styleTexts.join('\n').slice(0, 120_000);
  const varMatches = combined.matchAll(/(--[a-zA-Z0-9_-]{2,40})\s*:\s*([^;}\n]{1,80})/g);
  for (const m of varMatches) {
    if (Object.keys(cssVariables).length < 40) {
      cssVariables[m[1]] = m[2].trim();
    }
    if (/^#[0-9a-fA-F]{3,8}$/.test(m[2].trim())) {
      colors.add(m[2].trim().toLowerCase());
    }
  }

  const hexMatches = combined.matchAll(/#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g);
  for (const m of hexMatches) {
    colors.add(m[0].toLowerCase());
    if (colors.size >= 16) break;
  }

  const fontMatches = combined.matchAll(/font-family\s*:\s*([^;}\n]{2,120})/gi);
  for (const m of fontMatches) {
    const first = m[1].split(',')[0]?.replace(/["']/g, '').trim();
    if (
      first &&
      !['inherit', 'initial', 'sans-serif', 'serif', 'monospace', 'system-ui'].includes(first.toLowerCase())
    ) {
      fonts.add(first);
    }
    if (fonts.size >= 8) break;
  }

  // Logo candidate
  let logo: string | undefined;
  $('img').each((_, el) => {
    if (logo) return;
    const alt = ($(el).attr('alt') || '').toLowerCase();
    const cls = ($(el).attr('class') || '').toLowerCase();
    const src = $(el).attr('src') || '';
    if (alt.includes('logo') || cls.includes('logo') || src.toLowerCase().includes('logo')) {
      logo = resolveAbsUrl(src, baseUrl);
    }
  });

  const colorSchemeAttr = $('meta[name="color-scheme"]').attr('content')?.toLowerCase() ?? '';
  let colorScheme: BrandingData['colorScheme'] = 'unknown';
  if (colorSchemeAttr.includes('dark')) colorScheme = 'dark';
  else if (colorSchemeAttr.includes('light')) colorScheme = 'light';

  return {
    colorScheme,
    logo,
    favicon: meta.favicon,
    ogImage: meta.ogImage,
    themeColor,
    colors: [...colors],
    fonts: [...fonts],
    cssVariables,
  };
}

/** Extracts text & structured JSON from SPA hydration payloads like __NEXT_DATA__ when DOM body is sparse */
export function extractHydrationData(
  html: string
): { markdown: string; data?: Record<string, unknown> } | null {
  const $ = cheerio.load(html);
  const nextRaw = $('script#__NEXT_DATA__').text().trim();
  if (nextRaw) {
    try {
      const parsed = JSON.parse(nextRaw) as Record<string, unknown>;
      const lines: string[] = [];
      collectReadableStrings(parsed.props ?? parsed, lines, 0, 80);
      if (lines.length > 0) {
        return { markdown: lines.join('\n\n'), data: parsed };
      }
    } catch {
      // ignore
    }
  }
  const nuxtMatch = html.match(/window\.__NUXT__\s*=\s*(\{[\s\S]{20,20000}?\});/);
  if (nuxtMatch) {
    try {
      const parsed = JSON.parse(nuxtMatch[1]) as Record<string, unknown>;
      const lines: string[] = [];
      collectReadableStrings(parsed, lines, 0, 60);
      if (lines.length > 0) {
        return { markdown: lines.join('\n\n'), data: parsed };
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function collectReadableStrings(node: unknown, out: string[], depth: number, limit: number): void {
  if (depth > 8 || out.length >= limit || node === null || node === undefined) return;
  if (typeof node === 'string') {
    const clean = node.replace(/\s+/g, ' ').trim();
    if (
      clean.length >= 25 &&
      clean.length <= 2000 &&
      !clean.startsWith('http') &&
      !/^[a-zA-Z0-9+/=_-]{40,}$/.test(clean)
    ) {
      if (!out.includes(clean)) out.push(clean);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectReadableStrings(item, out, depth + 1, limit);
    return;
  }
  if (typeof node === 'object') {
    const skip = new Set([
      'buildId',
      'assetPrefix',
      'scriptLoader',
      'runtimeConfig',
      'gssp',
      '__N_SSG',
      '__N_SSP',
    ]);
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (skip.has(k)) continue;
      collectReadableStrings(v, out, depth + 1, limit);
    }
  }
}

const NOISE_SELECTORS = [
  'script',
  'style',
  'noscript',
  'iframe',
  'svg',
  'canvas',
  'template',
  '[hidden]',
  '[aria-hidden="true"]',
  '.cookie-banner',
  '#cookie-banner',
  '.cookie-consent',
  '#cookie-consent',
  '.onetrust-consent-sdk',
  '.ad',
  '.ads',
  '.advertisement',
  '[role="banner"]',
  '[role="dialog"]',
];

const BOILERPLATE_SELECTORS = [
  'nav',
  'footer',
  'aside',
  'header',
  '.sidebar',
  '.nav',
  '.navbar',
  '.footer',
  '.breadcrumb',
  '.breadcrumbs',
  '.share-buttons',
  '.social-share',
  '.comments',
  '#comments',
];

function createTurndown(baseUrl: string, removeBase64Images = true): TurndownService {
  const td = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '*',
    strongDelimiter: '**',
  });
  td.use(gfm);

  // Preserve fenced code blocks with language detection
  td.addRule('fencedCodeWithLang', {
    filter: (node) => node.nodeName === 'PRE',
    replacement: (_content, node) => {
      const el = node as unknown as {
        firstChild?: {
          nodeName?: string;
          getAttribute?: (a: string) => string | null;
          textContent?: string | null;
        } | null;
        childNodes?: ArrayLike<{
          nodeName?: string;
          getAttribute?: (a: string) => string | null;
          textContent?: string | null;
        }>;
        getAttribute?: (a: string) => string | null;
        textContent?: string | null;
      };
      let codeEl: { getAttribute?: (a: string) => string | null; textContent?: string | null } | null = null;
      if (el.childNodes) {
        for (let i = 0; i < el.childNodes.length; i++) {
          const ch = el.childNodes[i];
          if (ch?.nodeName === 'CODE') {
            codeEl = ch;
            break;
          }
        }
      }
      if (!codeEl && el.firstChild?.nodeName === 'CODE') codeEl = el.firstChild;
      const directLang = el.getAttribute?.('data-language')?.trim() ?? '';
      const cls = `${codeEl?.getAttribute?.('class') ?? ''} ${el.getAttribute?.('class') ?? ''}`;
      const langMatch = cls.match(/(?:language-|lang-|highlight-source-|highlight-)([a-zA-Z0-9_+#-]+)/);
      const lang = (directLang || langMatch?.[1] || '').toLowerCase();
      const raw = (codeEl?.textContent ?? el.textContent ?? '').replace(/\n$/, '');
      return `\n\n\`\`\`${lang}\n${raw}\n\`\`\`\n\n`;
    },
  });

  // Resolve links to absolute URLs
  td.addRule('absoluteLinks', {
    filter: (node) =>
      node.nodeName === 'A' &&
      Boolean((node as unknown as { getAttribute?: (k: string) => string | null }).getAttribute?.('href')),
    replacement: (content, node) => {
      const href =
        (node as unknown as { getAttribute: (k: string) => string | null }).getAttribute('href') ?? '';
      const abs = resolveAbsUrl(href, baseUrl);
      const text = content.replace(/\s+/g, ' ').trim();
      if (!abs) return text;
      if (!text) return '';
      return `[${text}](${abs})`;
    },
  });

  // Resolve images and optionally strip base64 data URIs
  td.addRule('absoluteImages', {
    filter: 'img',
    replacement: (_content, node) => {
      const el = node as unknown as { getAttribute: (k: string) => string | null };
      const src = el.getAttribute('src') || el.getAttribute('data-src') || '';
      const alt = (el.getAttribute('alt') || '').replace(/[\r\n]+/g, ' ').trim();
      if (!src) return '';
      if (src.startsWith('data:')) {
        return removeBase64Images ? (alt ? `![${alt}]()` : '') : `![${alt}](${src})`;
      }
      const abs = resolveAbsUrl(src, baseUrl);
      return abs ? `![${alt}](${abs})` : '';
    },
  });

  return td;
}

export interface HtmlConversionResult {
  markdown: string;
  html: string;
  links: string[];
  images: string[];
  metadata: ExtractedMeta;
  summary: string;
  hydrated: boolean;
  wordCount: number;
  readingTimeMinutes: number;
}

export function extractLinksAndImages(html: string, baseUrl: string): { links: string[]; images: string[] } {
  const $ = cheerio.load(html);
  const linkSet = new Set<string>();
  const imgSet = new Set<string>();

  $('a[href]').each((_, el) => {
    const abs = resolveAbsUrl($(el).attr('href'), baseUrl);
    if (abs) linkSet.add(abs);
  });
  $('img').each((_, el) => {
    const src = $(el).attr('src') || $(el).attr('data-src');
    const abs = resolveAbsUrl(src, baseUrl);
    if (abs) imgSet.add(abs);
  });
  return { links: [...linkSet], images: [...imgSet] };
}

export function cleanupMarkdown(md: string): string {
  return md
    .replace(/\r\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/(?<=[a-zA-Z0-9])\\_(?=[a-zA-Z0-9])/g, '_')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\s*\[\s*\]\([^)]*\)\s*$/gm, '')
    .trim();
}

export function summarizeExtractive(text: string, maxSentences = 3): string {
  const clean = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/[*_`>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) return '';
  const sentences = clean
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 35 && s.length <= 360);

  if (sentences.length <= maxSentences) {
    return sentences.join(' ');
  }

  const stopwords = new Set([
    'the',
    'and',
    'for',
    'that',
    'this',
    'with',
    'are',
    'from',
    'was',
    'were',
    'have',
    'has',
    'had',
    'not',
    'but',
    'you',
    'your',
    'can',
    'will',
    'all',
    'one',
    'more',
    'when',
    'who',
    'what',
    'which',
    'their',
    'there',
    'about',
    'into',
    'than',
    'then',
    'them',
    'been',
    'also',
    'would',
    'could',
    'should',
  ]);
  const freq = new Map<string, number>();
  for (const s of sentences) {
    const words = s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
    for (const w of words) {
      if (!stopwords.has(w)) freq.set(w, (freq.get(w) ?? 0) + 1);
    }
  }

  const scored = sentences.map((sentence, idx) => {
    const words = sentence.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
    let score = 0;
    for (const w of words) score += freq.get(w) ?? 0;
    score = words.length > 0 ? score / Math.sqrt(words.length) : 0;
    // Slight bonus for leading intro sentences
    if (idx === 0) score *= 1.35;
    else if (idx === 1) score *= 1.15;
    return { sentence, idx, score };
  });

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, maxSentences)
    .sort((a, b) => a.idx - b.idx)
    .map((x) => x.sentence)
    .join(' ');
}

export function convertHtmlToDocument(
  rawHtml: string,
  baseUrl: string,
  options: {
    onlyMainContent?: boolean;
    includeTags?: string[];
    excludeTags?: string[];
    includeFrontmatter?: boolean;
    removeBase64Images?: boolean;
  } = {}
): HtmlConversionResult {
  const onlyMainContent = options.onlyMainContent ?? true;
  const metadata = extractMeta(rawHtml, baseUrl);
  const { links, images } = extractLinksAndImages(rawHtml, baseUrl);

  const $ = cheerio.load(rawHtml);

  // If includeTags specified, isolate only those matching nodes
  let workingHtml = rawHtml;
  if (options.includeTags && options.includeTags.length > 0) {
    const parts: string[] = [];
    for (const sel of options.includeTags) {
      try {
        $(sel).each((_, el) => {
          parts.push($.html(el));
        });
      } catch {
        // ignore invalid selector
      }
    }
    workingHtml = parts.length > 0 ? `<html><body>${parts.join('\n')}</body></html>` : rawHtml;
  }

  const $clean = cheerio.load(workingHtml);
  for (const sel of NOISE_SELECTORS) {
    $clean(sel).remove();
  }
  if (options.excludeTags && options.excludeTags.length > 0) {
    for (const sel of options.excludeTags) {
      try {
        $clean(sel).remove();
      } catch {
        // ignore invalid selector
      }
    }
  }

  // Record code block language hints before Readability strips class attributes
  const codeLangByContent = new Map<string, string>();
  $clean('pre').each((_, el) => {
    const code = $clean(el).find('code').first();
    const cls = `${code.attr('class') ?? ''} ${$clean(el).attr('class') ?? ''} ${$clean(el).attr('data-language') ?? ''}`;
    const langMatch = cls.match(/(?:language-|lang-|highlight-source-|highlight-)([a-zA-Z0-9_+#-]+)/);
    const key = (code.text() || $clean(el).text()).trim().slice(0, 120);
    if (langMatch && key) {
      codeLangByContent.set(key, langMatch[1].toLowerCase());
    }
  });

  let selectedHtml: string;
  if (onlyMainContent && (!options.includeTags || options.includeTags.length === 0)) {
    // Strategy 1: Readability on linkedom DOM
    let readabilityHtml = '';
    try {
      const { document } = parseHTML($clean.html());
      const reader = new Readability(document as unknown as Document, { charThreshold: 120 });
      const article = reader.parse();
      if (article?.content) {
        readabilityHtml = article.content;
        const pageH1 = $clean('h1').first().text().replace(/\s+/g, ' ').trim();
        const headingToPrepend = pageH1 || article.title?.trim();
        if (headingToPrepend && !/<h1\b/i.test(readabilityHtml)) {
          readabilityHtml = `<h1>${headingToPrepend.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</h1>\n${readabilityHtml}`;
        }
        if (!metadata.author && article.byline) metadata.author = article.byline;
        if (!metadata.siteName && article.siteName) metadata.siteName = article.siteName;
      }
    } catch {
      // fallback to cheerio extraction
    }

    // Strategy 2: Semantic main/article container via Cheerio
    const $boil = cheerio.load($clean.html());
    for (const sel of BOILERPLATE_SELECTORS) {
      $boil(sel).remove();
    }
    const candidateEl =
      $boil('main').first().length > 0
        ? $boil('main').first()
        : $boil('article').first().length > 0
          ? $boil('article').first()
          : $boil('[role="main"]').first().length > 0
            ? $boil('[role="main"]').first()
            : $boil('body');
    const cheerioHtml = candidateEl.html() ?? '';

    // Pick whichever preserves substantially richer content (prevents Readability dropping docs/tables/grids)
    const readabilityTextLen = cheerio.load(readabilityHtml).text().replace(/\s+/g, ' ').trim().length;
    const cheerioTextLen = cheerio.load(cheerioHtml).text().replace(/\s+/g, ' ').trim().length;

    if (readabilityTextLen >= 200 && readabilityTextLen >= cheerioTextLen * 0.55) {
      selectedHtml = readabilityHtml;
    } else if (cheerioTextLen > 0) {
      selectedHtml = cheerioHtml;
    } else {
      selectedHtml = $clean('body').html() ?? $clean.html();
    }
  } else {
    selectedHtml = $clean('body').html() ?? $clean.html();
  }

  // Re-attach preserved code block languages onto selectedHtml
  if (codeLangByContent.size > 0 && selectedHtml) {
    const $sel = cheerio.load(selectedHtml, null, false);
    $sel('pre').each((_, el) => {
      const code = $sel(el).find('code').first();
      const key = (code.text() || $sel(el).text()).trim().slice(0, 120);
      const lang = codeLangByContent.get(key);
      if (lang && !$sel(el).attr('data-language')) {
        $sel(el).attr('data-language', lang);
      }
    });
    selectedHtml = $sel.html();
  }

  const td = createTurndown(baseUrl, options.removeBase64Images ?? true);
  let markdown = cleanupMarkdown(td.turndown(selectedHtml));
  let hydrated = false;

  // Fallback to SPA hydration data if HTML body yielded almost nothing
  if (markdown.length < 80) {
    const hydration = extractHydrationData(rawHtml);
    if (hydration && hydration.markdown.length > markdown.length) {
      markdown = hydration.markdown;
      hydrated = true;
    }
  }

  if (options.includeFrontmatter && markdown) {
    const fmLines = ['---'];
    if (metadata.title) fmLines.push(`title: ${JSON.stringify(metadata.title)}`);
    fmLines.push(`url: ${JSON.stringify(baseUrl)}`);
    if (metadata.description) fmLines.push(`description: ${JSON.stringify(metadata.description)}`);
    if (metadata.author) fmLines.push(`author: ${JSON.stringify(metadata.author)}`);
    if (metadata.publishedTime) fmLines.push(`published: ${JSON.stringify(metadata.publishedTime)}`);
    fmLines.push('---', '');
    markdown = fmLines.join('\n') + markdown;
  }

  const words = markdown.split(/\s+/).filter(Boolean).length;
  const readingTimeMinutes = Math.max(1, Math.round((words / 220) * 10) / 10);
  const summary = summarizeExtractive(markdown, 3);

  return {
    markdown,
    html: selectedHtml,
    links,
    images,
    metadata,
    summary,
    hydrated,
    wordCount: words,
    readingTimeMinutes,
  };
}
