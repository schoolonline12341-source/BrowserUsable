import fs from 'node:fs';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import mammoth from 'mammoth';
import { extractText, getDocumentProxy } from 'unpdf';
import { SmartFetcher } from './fetcher.js';
import { convertHtmlToDocument, estimateTokens } from './markdown.js';
import { assertSafeLocalFilePath, normalizeUrl } from './security.js';
import type { BrowserUsableStore } from './store.js';
import type { BrowserUsableConfig, ParseOptions, ParseResult } from './types.js';

function guessMimeType(filename: string | undefined, headerCt: string | undefined, buf: Buffer): string {
  if (headerCt && headerCt !== 'application/octet-stream') {
    return headerCt.split(';')[0].trim().toLowerCase();
  }
  const ext = filename ? path.extname(filename).toLowerCase() : '';
  const map: Record<string, string> = {
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.md': 'text/markdown',
    '.markdown': 'text/markdown',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.tsv': 'text/tab-separated-values',
    '.json': 'application/json',
    '.xml': 'application/xml',
    '.rss': 'application/rss+xml',
    '.atom': 'application/atom+xml',
  };
  if (ext && map[ext]) return map[ext];
  // Magic byte sniff
  if (buf.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  if (buf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  return 'text/plain';
}

function parseCsvRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === delimiter) {
        row.push(field.trim());
        field = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(field.trim());
        if (row.some((c) => c.length > 0)) rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
  }
  row.push(field.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

function rowsToMarkdownTable(rows: string[][]): string {
  if (rows.length === 0) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r: string[]) =>
    '| ' +
    Array.from({ length: width }, (_, i) => (r[i] ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')).join(
      ' | '
    ) +
    ' |';
  const header = pad(rows[0]);
  const sep = '| ' + Array.from({ length: width }, () => '---').join(' | ') + ' |';
  const body = rows.slice(1).map(pad);
  return [header, sep, ...body].join('\n');
}

export class DocumentParserService {
  constructor(
    private readonly config: BrowserUsableConfig,
    private readonly fetcher: SmartFetcher,
    private readonly store: BrowserUsableStore
  ) {}

  async parse(options: ParseOptions): Promise<ParseResult> {
    const start = Date.now();
    let buf: Buffer;
    let source: string;
    let filename = options.filename;
    let headerCt = options.mimeType;

    try {
      if (options.url) {
        const url = normalizeUrl(options.url);
        source = url;
        if (!filename) {
          const p = new URL(url).pathname;
          const base = path.basename(p);
          if (base) filename = base;
        }
        const fetched = await this.fetcher.fetch(url, { timeoutMs: 30_000 });
        if (fetched.statusCode >= 400) {
          return this.fail(source, `HTTP ${fetched.statusCode} fetching ${url}`, start);
        }
        buf = fetched.body;
        headerCt = headerCt ?? fetched.contentType;
      } else if (options.contentBase64) {
        const cleaned = options.contentBase64.replace(/^data:[^;]+;base64,/, '');
        buf = Buffer.from(cleaned, 'base64');
        source = filename ? `upload:${filename}` : 'upload:inline';
      } else if (options.filePath) {
        if (!this.config.allowLocalFileParse) {
          return this.fail(options.filePath, 'Local file parsing is disabled by configuration', start);
        }
        const safePath = assertSafeLocalFilePath(options.filePath, this.config.allowedFileRoot);
        buf = fs.readFileSync(safePath);
        filename = filename ?? path.basename(safePath);
        source = safePath;
      } else {
        return this.fail('none', 'Provide one of: url, filePath, or contentBase64', start);
      }
    } catch (err) {
      return this.fail(options.url ?? options.filePath ?? 'upload', (err as Error).message, start);
    }

    const mimeType = guessMimeType(filename, headerCt, buf);
    const warnings: string[] = [];
    let markdown: string;
    let text: string;
    let html: string | undefined;
    let tables: string[][][] | undefined;
    let structured: unknown;
    let pages: number | undefined;
    let title: string | undefined;
    let author: string | undefined;
    let headers: string[] | undefined;
    let rowCount: number | undefined;
    let format: string;

    try {
      if (mimeType === 'application/pdf') {
        format = 'pdf';
        const pdf = await getDocumentProxy(new Uint8Array(buf));
        pages = pdf.numPages;
        const extracted = await extractText(pdf, { mergePages: false });
        const pageTexts = Array.isArray(extracted.text) ? extracted.text : [String(extracted.text ?? '')];
        const limited = options.maxPages ? pageTexts.slice(0, options.maxPages) : pageTexts;
        markdown = limited
          .map((p, idx) => (limited.length > 1 ? `## Page ${idx + 1}\n\n${p.trim()}` : p.trim()))
          .join('\n\n');
        text = limited.join('\n\n').trim();
        try {
          const meta = await pdf.getMetadata();
          const info = meta?.info as Record<string, unknown> | undefined;
          if (info?.Title) title = String(info.Title);
          if (info?.Author) author = String(info.Author);
        } catch {
          // optional metadata
        }
      } else if (mimeType.includes('wordprocessingml')) {
        format = 'docx';
        const htmlRes = await mammoth.convertToHtml({ buffer: buf });
        html = htmlRes.value;
        const conv = convertHtmlToDocument(`<html><body>${html}</body></html>`, 'https://local.document/', {
          onlyMainContent: false,
        });
        markdown = conv.markdown;
        text = (await mammoth.extractRawText({ buffer: buf })).value.trim();
        if (htmlRes.messages.length > 0) {
          warnings.push(...htmlRes.messages.slice(0, 5).map((m) => m.message));
        }
      } else if (mimeType === 'text/html' || mimeType === 'application/xhtml+xml') {
        format = 'html';
        const raw = buf.toString('utf8');
        const conv = convertHtmlToDocument(raw, options.url ?? 'https://local.document/', {
          onlyMainContent: true,
        });
        markdown = conv.markdown;
        html = conv.html;
        text = markdown.replace(/[#*_`[\]()]/g, '');
        title = conv.metadata.title;
        author = conv.metadata.author;
      } else if (mimeType === 'text/csv' || mimeType === 'text/tab-separated-values') {
        format = mimeType === 'text/csv' ? 'csv' : 'tsv';
        const raw = buf.toString('utf8');
        const delimiter = format === 'tsv' ? '\t' : ',';
        const rows = parseCsvRows(raw, delimiter);
        tables = [rows];
        headers = rows[0] ?? [];
        rowCount = Math.max(0, rows.length - 1);
        markdown = rowsToMarkdownTable(rows.slice(0, 500));
        if (rows.length > 500) {
          warnings.push(`Markdown table truncated to first 500 of ${rows.length} rows.`);
        }
        text = raw;
        if (headers.length > 0) {
          structured = rows.slice(1).map((r) => {
            const obj: Record<string, string> = {};
            headers!.forEach((h, i) => {
              obj[h || `col_${i}`] = r[i] ?? '';
            });
            return obj;
          });
        }
      } else if (mimeType === 'application/json') {
        format = 'json';
        const raw = buf.toString('utf8');
        try {
          structured = JSON.parse(raw);
          const pretty = JSON.stringify(structured, null, 2);
          markdown = `\`\`\`json\n${pretty}\n\`\`\``;
          text = pretty;
        } catch {
          markdown = raw;
          text = raw;
          warnings.push('Invalid JSON; returned raw text.');
        }
      } else if (mimeType.includes('xml') || mimeType.includes('rss') || mimeType.includes('atom')) {
        format = 'xml';
        const raw = buf.toString('utf8');
        const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
        const parsed = parser.parse(raw) as Record<string, unknown>;
        structured = parsed;
        // Nice feed formatting for RSS/Atom
        const rssItems = ((parsed.rss as Record<string, unknown>)?.channel as Record<string, unknown>)?.item;
        const atomEntries = (parsed.feed as Record<string, unknown>)?.entry;
        if (rssItems || atomEntries) {
          format = rssItems ? 'rss' : 'atom';
          const list = Array.isArray(rssItems ?? atomEntries)
            ? ((rssItems ?? atomEntries) as Array<Record<string, unknown>>)
            : [(rssItems ?? atomEntries) as Record<string, unknown>];
          const channelTitle =
            ((parsed.rss as Record<string, unknown>)?.channel as Record<string, unknown>)?.title ??
            (parsed.feed as Record<string, unknown>)?.title;
          if (channelTitle) title = String(channelTitle);
          const lines: string[] = title ? [`# ${title}`] : [];
          for (const item of list.slice(0, 100)) {
            const itTitle =
              item.title && typeof item.title === 'object'
                ? (item.title as Record<string, unknown>)['#text']
                : item.title;
            const linkObj = item.link;
            const itLink =
              typeof linkObj === 'string'
                ? linkObj
                : linkObj && typeof linkObj === 'object'
                  ? ((linkObj as Record<string, unknown>)['@_href'] ?? '')
                  : '';
            const desc = item.description ?? item.summary ?? '';
            lines.push(
              `## ${itLink ? `[${itTitle}](${itLink})` : itTitle}\n${String(desc)
                .replace(/<[^>]+>/g, '')
                .trim()}`
            );
          }
          markdown = lines.join('\n\n');
          text = markdown;
        } else {
          markdown = `\`\`\`xml\n${raw.slice(0, 50_000)}\n\`\`\``;
          text = raw;
        }
      } else {
        format = mimeType === 'text/markdown' ? 'markdown' : 'text';
        text = buf.toString('utf8').trim();
        markdown = text;
      }
    } catch (err) {
      return this.fail(source, `Failed to parse ${mimeType}: ${(err as Error).message}`, start);
    }

    const durationMs = Date.now() - start;
    const wordCount = markdown.split(/\s+/).filter(Boolean).length;
    const estimatedTokens = estimateTokens(markdown);

    this.store.recordUsage({
      operation: 'parse',
      target: source,
      status: 'success',
      durationMs,
      rawBytes: buf.byteLength,
      markdownBytes: Buffer.byteLength(markdown, 'utf8'),
      estimatedRawTokens: Math.round(buf.byteLength / 4),
      estimatedMarkdownTokens: estimatedTokens,
      cacheHit: false,
      engine: 'parser',
      createdAt: new Date().toISOString(),
    });

    return {
      success: true,
      filename,
      source,
      mimeType,
      format,
      markdown,
      text,
      html,
      tables,
      structured,
      metadata: {
        pages,
        wordCount,
        charCount: markdown.length,
        estimatedTokens,
        title,
        author,
        headers,
        rowCount,
        durationMs,
      },
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  private fail(source: string, error: string, start: number): ParseResult {
    this.store.recordUsage({
      operation: 'parse',
      target: source,
      status: 'error',
      durationMs: Date.now() - start,
      rawBytes: 0,
      markdownBytes: 0,
      estimatedRawTokens: 0,
      estimatedMarkdownTokens: 0,
      cacheHit: false,
      engine: 'parser',
      createdAt: new Date().toISOString(),
    });
    return {
      success: false,
      source,
      mimeType: 'unknown',
      format: 'unknown',
      markdown: '',
      text: '',
      metadata: {
        wordCount: 0,
        charCount: 0,
        estimatedTokens: 0,
        durationMs: Date.now() - start,
      },
      error,
    };
  }
}
