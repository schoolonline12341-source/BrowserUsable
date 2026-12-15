import { XMLParser } from 'fast-xml-parser';
import type { BrowserUsableStore } from './store.js';
import type {
  BrowserUsableConfig,
  DeveloperSearchResult,
  GovSearchResult,
  ProteinInfo,
  ResearchPaper,
} from './types.js';

export class SpecializedSourcesService {
  private xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });

  constructor(
    private readonly config: BrowserUsableConfig,
    private readonly store: BrowserUsableStore
  ) {}

  async developerSearch(query: string, limit = 12): Promise<DeveloperSearchResult> {
    const start = Date.now();
    const perSource = Math.min(Math.max(Math.ceil(limit / 2), 4), 10);
    const warnings: string[] = [];
    const providersUsed: string[] = [];
    const results: DeveloperSearchResult['results'] = [];

    const tasks: Array<{ name: string; run: () => Promise<DeveloperSearchResult['results']> }> = [
      {
        name: 'github-repos',
        run: async () => {
          const r = await fetch(
            `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=${perSource}`,
            {
              headers: { Accept: 'application/vnd.github+json', 'User-Agent': this.config.defaultUserAgent },
              signal: AbortSignal.timeout(10_000),
            }
          );
          if (!r.ok) return [];
          const d = (await r.json()) as {
            items?: Array<{
              full_name: string;
              html_url: string;
              description?: string;
              stargazers_count: number;
              language?: string;
              updated_at?: string;
              topics?: string[];
            }>;
          };
          return (d.items ?? []).map((x, i) => ({
            title: x.full_name,
            url: x.html_url,
            source: 'github-repo' as const,
            snippet: x.description || 'No description',
            score: Math.round((100 - i * 4 + Math.log10(x.stargazers_count + 1) * 8) * 10) / 10,
            stars: x.stargazers_count,
            language: x.language,
            updatedAt: x.updated_at,
            extra: { topics: x.topics ?? [] },
          }));
        },
      },
      {
        name: 'github-issues',
        run: async () => {
          const r = await fetch(
            `https://api.github.com/search/issues?q=${encodeURIComponent(query)}&per_page=${Math.min(perSource, 6)}`,
            {
              headers: { Accept: 'application/vnd.github+json', 'User-Agent': this.config.defaultUserAgent },
              signal: AbortSignal.timeout(10_000),
            }
          );
          if (!r.ok) return [];
          const d = (await r.json()) as {
            items?: Array<{
              title: string;
              html_url: string;
              body?: string;
              state: string;
              comments: number;
              updated_at?: string;
              pull_request?: unknown;
            }>;
          };
          return (d.items ?? []).map((x, i) => ({
            title: `${x.pull_request ? '[PR]' : '[Issue]'} ${x.title}`,
            url: x.html_url,
            source: 'github-issue' as const,
            snippet:
              (x.body ?? '').replace(/\s+/g, ' ').slice(0, 240) ||
              `State: ${x.state}, ${x.comments} comments`,
            score: Math.round((85 - i * 5 + Math.min(x.comments, 30) * 0.5) * 10) / 10,
            updatedAt: x.updated_at,
            extra: { state: x.state, comments: x.comments },
          }));
        },
      },
      {
        name: 'npm',
        run: async () => {
          const r = await fetch(
            `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query)}&size=${Math.min(perSource, 6)}`,
            { signal: AbortSignal.timeout(10_000) }
          );
          if (!r.ok) return [];
          const d = (await r.json()) as {
            objects?: Array<{
              package: {
                name: string;
                version: string;
                description?: string;
                links?: { npm?: string; repository?: string };
                date?: string;
              };
              score?: { final?: number };
            }>;
          };
          return (d.objects ?? []).map((o) => ({
            title: `npm: ${o.package.name}@${o.package.version}`,
            url:
              o.package.links?.repository ||
              o.package.links?.npm ||
              `https://www.npmjs.com/package/${o.package.name}`,
            source: 'npm' as const,
            snippet: o.package.description || 'npm package',
            score: Math.round((o.score?.final ?? 0.5) * 900) / 10,
            updatedAt: o.package.date,
          }));
        },
      },
      {
        name: 'stackexchange',
        run: async () => {
          const r = await fetch(
            `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(query)}&site=stackoverflow&pagesize=${Math.min(perSource, 6)}`,
            { signal: AbortSignal.timeout(10_000) }
          );
          if (!r.ok) return [];
          const d = (await r.json()) as {
            items?: Array<{
              title: string;
              link: string;
              score: number;
              answer_count: number;
              is_answered: boolean;
              tags?: string[];
            }>;
          };
          return (d.items ?? []).map((x, i) => ({
            title: x.title
              .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
              .replace(/&quot;/g, '"')
              .replace(/&amp;/g, '&'),
            url: x.link,
            source: 'stackexchange' as const,
            snippet: `${x.is_answered ? 'Answered' : 'Open'} · ${x.answer_count} answers · score ${x.score} · tags: ${(x.tags ?? []).join(', ')}`,
            score: Math.round((80 - i * 4 + Math.min(x.score, 200) * 0.1) * 10) / 10,
          }));
        },
      },
      {
        name: 'hackernews',
        run: async () => {
          const r = await fetch(
            `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=${Math.min(perSource, 5)}`,
            { signal: AbortSignal.timeout(8_000) }
          );
          if (!r.ok) return [];
          const d = (await r.json()) as {
            hits?: Array<{
              title?: string;
              url?: string;
              objectID: string;
              points?: number;
              num_comments?: number;
              created_at?: string;
            }>;
          };
          return (d.hits ?? [])
            .filter((h) => h.title)
            .map((h, i) => ({
              title: h.title!,
              url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
              source: 'hackernews' as const,
              snippet: `HN discussion · ${h.points ?? 0} points · ${h.num_comments ?? 0} comments`,
              score: Math.round((70 - i * 4) * 10) / 10,
              updatedAt: h.created_at,
            }));
        },
      },
    ];

    const settled = await Promise.allSettled(tasks.map((t) => t.run()));
    settled.forEach((s, i) => {
      if (s.status === 'fulfilled' && s.value.length > 0) {
        providersUsed.push(tasks[i].name);
        results.push(...s.value);
      } else if (s.status === 'rejected') {
        warnings.push(`${tasks[i].name} unavailable: ${(s.reason as Error)?.message ?? 'error'}`);
      }
    });

    results.sort((a, b) => b.score - a.score);
    const sliced = results.slice(0, limit);
    const durationMs = Date.now() - start;

    this.store.recordUsage({
      operation: 'developer_search',
      target: query,
      status: 'success',
      durationMs,
      rawBytes: 0,
      markdownBytes: JSON.stringify(sliced).length,
      estimatedRawTokens: 0,
      estimatedMarkdownTokens: Math.round(JSON.stringify(sliced).length / 4),
      cacheHit: false,
      engine: 'http',
      createdAt: new Date().toISOString(),
    });

    return {
      success: true,
      query,
      results: sliced,
      providersUsed,
      durationMs,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  async govSearch(query: string, limit = 10): Promise<GovSearchResult> {
    const start = Date.now();
    const warnings: string[] = [];
    const results: GovSearchResult['results'] = [];

    try {
      const url = `https://www.federalregister.gov/api/v1/documents.json?conditions[term]=${encodeURIComponent(query)}&per_page=${Math.min(limit, 20)}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': this.config.defaultUserAgent, Accept: 'application/json' },
        signal: AbortSignal.timeout(12_000),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          results?: Array<{
            title: string;
            html_url: string;
            abstract?: string;
            document_number?: string;
            publication_date?: string;
            type?: string;
            agencies?: Array<{ name: string }>;
          }>;
        };
        for (const doc of data.results ?? []) {
          results.push({
            title: doc.title,
            url: doc.html_url,
            source: 'federalregister.gov',
            agency: doc.agencies?.map((a) => a.name).join(', '),
            documentNumber: doc.document_number,
            publicationDate: doc.publication_date,
            type: doc.type,
            snippet: doc.abstract || 'Federal Register document',
          });
        }
      }
    } catch (err) {
      warnings.push(`Federal Register API unavailable: ${(err as Error).message}`);
    }

    const durationMs = Date.now() - start;
    this.store.recordUsage({
      operation: 'gov_search',
      target: query,
      status: 'success',
      durationMs,
      rawBytes: 0,
      markdownBytes: JSON.stringify(results).length,
      estimatedRawTokens: 0,
      estimatedMarkdownTokens: Math.round(JSON.stringify(results).length / 4),
      cacheHit: false,
      engine: 'http',
      createdAt: new Date().toISOString(),
    });

    return {
      success: true,
      query,
      results: results.slice(0, limit),
      durationMs,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  async researchSearchPapers(
    query: string,
    limit = 10
  ): Promise<{
    success: boolean;
    query: string;
    papers: ResearchPaper[];
    providersUsed: string[];
    durationMs: number;
    warnings?: string[];
  }> {
    const start = Date.now();
    const papers: ResearchPaper[] = [];
    const providersUsed: string[] = [];
    const warnings: string[] = [];

    const openAlex = async (): Promise<ResearchPaper[]> => {
      const url = `https://api.openalex.org/works?search=${encodeURIComponent(query)}&per-page=${Math.min(limit, 15)}&mailto=browserusable@example.org`;
      const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        results?: Array<{
          id: string;
          title: string;
          doi?: string;
          publication_year?: number;
          publication_date?: string;
          cited_by_count?: number;
          abstract_inverted_index?: Record<string, number[]>;
          primary_location?: {
            source?: { display_name?: string };
            landing_page_url?: string;
            pdf_url?: string;
          };
          open_access?: { is_oa?: boolean; oa_url?: string };
          authorships?: Array<{ author?: { display_name?: string } }>;
          topics?: Array<{ display_name?: string }>;
        }>;
      };
      return (data.results ?? []).map((w) => {
        let abstract: string | undefined;
        if (w.abstract_inverted_index) {
          const words: string[] = [];
          for (const [word, positions] of Object.entries(w.abstract_inverted_index)) {
            for (const pos of positions) words[pos] = word;
          }
          abstract = words.filter(Boolean).join(' ');
        }
        const doi = w.doi?.replace(/^https?:\/\/doi\.org\//, '');
        return {
          id: w.id.split('/').pop() ?? w.id,
          title: w.title,
          authors: (w.authorships ?? [])
            .map((a) => a.author?.display_name ?? '')
            .filter(Boolean)
            .slice(0, 10),
          abstract,
          year: w.publication_year,
          publishedDate: w.publication_date,
          venue: w.primary_location?.source?.display_name,
          doi,
          url: w.primary_location?.landing_page_url || w.doi || w.id,
          pdfUrl: w.primary_location?.pdf_url || w.open_access?.oa_url,
          citedByCount: w.cited_by_count,
          source: 'openalex' as const,
          openAccess: w.open_access?.is_oa,
          topics: (w.topics ?? [])
            .map((t) => t.display_name ?? '')
            .filter(Boolean)
            .slice(0, 5),
        };
      });
    };

    const arxiv = async (): Promise<ResearchPaper[]> => {
      const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&start=0&max_results=${Math.min(limit, 10)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (!res.ok) return [];
      const xmlText = await res.text();
      const parsed = this.xml.parse(xmlText) as { feed?: { entry?: unknown } };
      const entriesRaw = parsed.feed?.entry;
      if (!entriesRaw) return [];
      const entries = (Array.isArray(entriesRaw) ? entriesRaw : [entriesRaw]) as Array<
        Record<string, unknown>
      >;
      return entries.map((e) => {
        const idUrl = String(e.id ?? '');
        const arxivId = idUrl.split('/abs/').pop() ?? idUrl;
        const authRaw = e.author;
        const authors = (Array.isArray(authRaw) ? authRaw : authRaw ? [authRaw] : [])
          .map((a) => String((a as Record<string, unknown>)?.name ?? ''))
          .filter(Boolean);
        return {
          id: `arxiv:${arxivId}`,
          arxivId,
          title: String(e.title ?? '')
            .replace(/\s+/g, ' ')
            .trim(),
          authors,
          abstract: String(e.summary ?? '')
            .replace(/\s+/g, ' ')
            .trim(),
          publishedDate: e.published ? String(e.published).slice(0, 10) : undefined,
          year: e.published ? Number.parseInt(String(e.published).slice(0, 4), 10) : undefined,
          url: idUrl,
          pdfUrl: idUrl.replace('/abs/', '/pdf/'),
          source: 'arxiv' as const,
          openAccess: true,
        };
      });
    };

    const settled = await Promise.allSettled([openAlex(), arxiv()]);
    if (settled[0].status === 'fulfilled' && settled[0].value.length > 0) {
      providersUsed.push('openalex');
      papers.push(...settled[0].value);
    } else if (settled[0].status === 'rejected') {
      warnings.push(`OpenAlex unavailable: ${(settled[0].reason as Error)?.message}`);
    }
    if (settled[1].status === 'fulfilled' && settled[1].value.length > 0) {
      providersUsed.push('arxiv');
      papers.push(...settled[1].value);
    } else if (settled[1].status === 'rejected') {
      warnings.push(`arXiv unavailable: ${(settled[1].reason as Error)?.message}`);
    }

    const durationMs = Date.now() - start;
    this.store.recordUsage({
      operation: 'research_search',
      target: query,
      status: 'success',
      durationMs,
      rawBytes: 0,
      markdownBytes: JSON.stringify(papers).length,
      estimatedRawTokens: 0,
      estimatedMarkdownTokens: Math.round(JSON.stringify(papers).length / 4),
      cacheHit: false,
      engine: 'http',
      createdAt: new Date().toISOString(),
    });

    return {
      success: true,
      query,
      papers: papers.slice(0, limit),
      providersUsed,
      durationMs,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  async researchInspectPaper(
    identifier: string
  ): Promise<{ success: boolean; paper?: ResearchPaper; error?: string }> {
    const clean = identifier.trim();
    try {
      let url: string;
      if (clean.startsWith('10.') || clean.includes('doi.org/')) {
        const doi = clean.replace(/^https?:\/\/doi\.org\//, '');
        url = `https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`;
      } else if (/^W\d+$/.test(clean)) {
        url = `https://api.openalex.org/works/${clean}`;
      } else if (clean.startsWith('arxiv:') || /^\d{4}\.\d{4,5}/.test(clean)) {
        const aid = clean.replace(/^arxiv:/i, '');
        const res = await fetch(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(aid)}`, {
          signal: AbortSignal.timeout(12_000),
        });
        if (!res.ok) return { success: false, error: `arXiv HTTP ${res.status}` };
        const parsed = this.xml.parse(await res.text()) as { feed?: { entry?: Record<string, unknown> } };
        const e = parsed.feed?.entry;
        if (!e) return { success: false, error: 'Paper not found on arXiv' };
        const idUrl = String(e.id ?? '');
        const authRaw = e.author;
        const authors = (Array.isArray(authRaw) ? authRaw : authRaw ? [authRaw] : [])
          .map((a) => String((a as Record<string, unknown>)?.name ?? ''))
          .filter(Boolean);
        return {
          success: true,
          paper: {
            id: `arxiv:${aid}`,
            arxivId: aid,
            title: String(e.title ?? '')
              .replace(/\s+/g, ' ')
              .trim(),
            authors,
            abstract: String(e.summary ?? '')
              .replace(/\s+/g, ' ')
              .trim(),
            publishedDate: e.published ? String(e.published).slice(0, 10) : undefined,
            year: e.published ? Number.parseInt(String(e.published).slice(0, 4), 10) : undefined,
            url: idUrl,
            pdfUrl: idUrl.replace('/abs/', '/pdf/'),
            source: 'arxiv',
            openAccess: true,
          },
        };
      } else {
        const search = await this.researchSearchPapers(clean, 1);
        return search.papers[0]
          ? { success: true, paper: search.papers[0] }
          : { success: false, error: 'Paper not found' };
      }

      const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (!res.ok) return { success: false, error: `OpenAlex HTTP ${res.status}` };
      const w = (await res.json()) as Record<string, unknown>;
      const inv = w.abstract_inverted_index as Record<string, number[]> | undefined;
      let abstract: string | undefined;
      if (inv) {
        const words: string[] = [];
        for (const [word, posList] of Object.entries(inv)) {
          for (const pos of posList) words[pos] = word;
        }
        abstract = words.filter(Boolean).join(' ');
      }
      const primary = w.primary_location as
        { source?: { display_name?: string }; landing_page_url?: string; pdf_url?: string } | undefined;
      const oa = w.open_access as { is_oa?: boolean; oa_url?: string } | undefined;
      const authorships = (w.authorships as Array<{ author?: { display_name?: string } }>) ?? [];
      return {
        success: true,
        paper: {
          id:
            String(w.id ?? '')
              .split('/')
              .pop() ?? clean,
          title: String(w.title ?? ''),
          authors: authorships.map((a) => a.author?.display_name ?? '').filter(Boolean),
          abstract,
          year: w.publication_year ? Number(w.publication_year) : undefined,
          publishedDate: w.publication_date ? String(w.publication_date) : undefined,
          venue: primary?.source?.display_name,
          doi: w.doi ? String(w.doi).replace(/^https?:\/\/doi\.org\//, '') : undefined,
          url: primary?.landing_page_url || String(w.doi ?? w.id ?? ''),
          pdfUrl: primary?.pdf_url || oa?.oa_url,
          citedByCount: w.cited_by_count ? Number(w.cited_by_count) : undefined,
          source: 'openalex',
          openAccess: oa?.is_oa,
        },
      };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  async researchRelatedPapers(
    identifier: string,
    limit = 8
  ): Promise<{ success: boolean; related: ResearchPaper[]; error?: string }> {
    const inspected = await this.researchInspectPaper(identifier);
    if (!inspected.success || !inspected.paper) {
      return { success: false, related: [], error: inspected.error ?? 'Paper not found' };
    }
    const q = inspected.paper.title.split(/\s+/).slice(0, 8).join(' ');
    const found = await this.researchSearchPapers(q, limit + 1);
    const filtered = found.papers
      .filter((p) => p.title.toLowerCase() !== inspected.paper!.title.toLowerCase())
      .slice(0, limit);
    return { success: true, related: filtered };
  }

  async researchLookupProtein(
    query: string
  ): Promise<{ success: boolean; protein?: ProteinInfo; error?: string }> {
    try {
      const url = `https://rest.uniprot.org/uniprotkb/search?query=${encodeURIComponent(query)}&format=json&size=1`;
      const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (!res.ok) return { success: false, error: `UniProt HTTP ${res.status}` };
      const data = (await res.json()) as {
        results?: Array<{
          primaryAccession: string;
          proteinDescription?: { recommendedName?: { fullName?: { value?: string } } };
          genes?: Array<{ geneName?: { value?: string } }>;
          organism?: { scientificName?: string };
          sequence?: { length?: number };
          comments?: Array<{
            commentType?: string;
            texts?: Array<{ value?: string }>;
            subcellularLocations?: Array<{
              location?: { value?: string; evidences?: Array<{ evidenceCode?: string }> };
              note?: { texts?: Array<{ value?: string }> };
            }>;
          }>;
          uniProtKBCrossReferences?: Array<{
            database?: string;
            id?: string;
            properties?: Array<{ key?: string; value?: string }>;
          }>;
          references?: Array<{
            citation?: {
              title?: string;
              publicationDate?: string;
              citationCrossReferences?: Array<{ database?: string; id?: string }>;
            };
          }>;
        }>;
      };
      const entry = data.results?.[0];
      if (!entry) return { success: false, error: `No UniProt entry found for "${query}"` };

      const fnComment = entry.comments?.find((c) => c.commentType === 'FUNCTION');
      const subLocations: ProteinInfo['subcellularLocations'] = [];
      for (const c of entry.comments ?? []) {
        if (c.commentType === 'SUBCELLULAR LOCATION') {
          for (const sl of c.subcellularLocations ?? []) {
            if (sl.location?.value) {
              subLocations.push({
                location: sl.location.value,
                note: sl.note?.texts?.[0]?.value,
                evidenceCodes: (sl.location.evidences ?? []).map((e) => e.evidenceCode ?? '').filter(Boolean),
              });
            }
          }
        }
      }

      const goTerms: ProteinInfo['goTerms'] = (entry.uniProtKBCrossReferences ?? [])
        .filter((r) => r.database === 'GO' && r.id)
        .slice(0, 15)
        .map((r) => {
          const termProp = r.properties?.find((p) => p.key === 'GoTerm')?.value ?? '';
          const [aspect, ...rest] = termProp.split(':');
          return { id: r.id!, aspect: aspect || 'GO', term: rest.join(':') || termProp };
        });

      const references: ProteinInfo['references'] = (entry.references ?? []).slice(0, 10).map((r) => ({
        title: r.citation?.title,
        year: r.citation?.publicationDate,
        pmid: r.citation?.citationCrossReferences?.find((x) => x.database === 'PubMed')?.id,
        doi: r.citation?.citationCrossReferences?.find((x) => x.database === 'DOI')?.id,
      }));

      return {
        success: true,
        protein: {
          accession: entry.primaryAccession,
          name: entry.proteinDescription?.recommendedName?.fullName?.value ?? entry.primaryAccession,
          geneNames: (entry.genes ?? []).map((g) => g.geneName?.value ?? '').filter(Boolean),
          organism: entry.organism?.scientificName ?? 'Unknown',
          length: entry.sequence?.length ?? 0,
          function: fnComment?.texts?.[0]?.value,
          subcellularLocations: subLocations,
          goTerms,
          references,
          url: `https://www.uniprot.org/uniprotkb/${entry.primaryAccession}/entry`,
        },
      };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }
}
