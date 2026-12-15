import crypto from 'node:crypto';
import { isUrlAllowedByPolicy } from './domains.js';
import { completeWithLlm, extractJsonFromText, getLlmStatus } from './llm.js';
import type { ScraperService } from './scrape.js';
import type { SearchService } from './search.js';
import type { BrowserUsableStore } from './store.js';
import type { AgentJob, AgentOptions, AgentStep, BrowserUsableConfig } from './types.js';

function tokenize(text: string): string[] {
  const stop = new Set([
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
    'what',
    'which',
    'when',
    'where',
    'who',
    'how',
    'find',
    'list',
    'give',
    'tell',
    'about',
    'all',
    'into',
    'your',
    'their',
    'have',
    'has',
    'been',
    'show',
    'compare',
    'explain',
    'please',
    'get',
  ]);
  return (text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((w) => !stop.has(w));
}

function scorePassage(passage: string, terms: string[]): number {
  const lower = passage.toLowerCase();
  let score = 0;
  for (const t of terms) {
    if (lower.includes(t)) score += 2;
  }
  return score;
}

export class AgentService {
  constructor(
    private readonly config: BrowserUsableConfig,
    private readonly searchService: SearchService,
    private readonly scraper: ScraperService,
    private readonly store: BrowserUsableStore
  ) {}

  async startAgent(options: AgentOptions): Promise<AgentJob> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const job: AgentJob = {
      id,
      type: 'agent',
      status: 'scraping',
      prompt: options.prompt,
      steps: [],
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveJob(job);
    void this.run(job, options);
    return job;
  }

  async runAndWait(options: AgentOptions, timeoutMs = 90_000): Promise<AgentJob> {
    const job = await this.startAgent(options);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const latest = this.getJob(job.id);
      if (!latest) return job;
      if (['completed', 'failed', 'cancelled'].includes(latest.status)) return latest;
      await new Promise((r) => setTimeout(r, 150));
    }
    return this.getJob(job.id) ?? job;
  }

  getJob(id: string): AgentJob | null {
    return this.store.getJob<AgentJob>(id, 'agent');
  }

  private pushStep(job: AgentJob, step: Omit<AgentStep, 'step' | 'timestamp'>): void {
    job.steps.push({
      step: job.steps.length + 1,
      timestamp: new Date().toISOString(),
      ...step,
    });
    job.updatedAt = new Date().toISOString();
    this.store.saveJob(job);
  }

  private async run(job: AgentJob, options: AgentOptions): Promise<void> {
    const effort = options.effort ?? 'medium';
    const maxPages = Math.min(options.maxPages ?? (effort === 'low' ? 3 : effort === 'high' ? 8 : 5), 12);
    const queryTerms = tokenize(options.prompt);

    try {
      // Step 1: Plan queries
      const tPlan = Date.now();
      const queries: string[] = [];
      if (!options.urls || options.urls.length === 0) {
        queries.push(options.prompt.trim());
        if (queryTerms.length >= 3 && effort !== 'low') {
          queries.push(queryTerms.slice(0, 5).join(' '));
        }
      }
      this.pushStep(job, {
        type: 'plan',
        description: options.urls?.length
          ? `Starting directly from ${options.urls.length} provided URL(s), budget: ${maxPages} page(s).`
          : `Planned ${queries.length} search query(ies) with effort="${effort}", budget: ${maxPages} page(s).`,
        details: { queries, urls: options.urls ?? [] },
        durationMs: Date.now() - tPlan,
      });

      // Step 2: Gather candidate URLs
      const candidates = new Map<string, { url: string; title?: string; snippet?: string; score: number }>();
      for (const u of options.urls ?? []) {
        candidates.set(u, { url: u, score: 100 });
      }

      if (queries.length > 0) {
        const tSearch = Date.now();
        for (const q of queries) {
          const sr = await this.searchService.search({
            query: q,
            limit: maxPages * 2,
            categories: options.categories,
          });
          for (const item of sr.data.web) {
            if (!candidates.has(item.url)) {
              candidates.set(item.url, {
                url: item.url,
                title: item.title,
                snippet: item.description,
                score: item.rankScore * 100 + scorePassage(`${item.title} ${item.description}`, queryTerms),
              });
            }
          }
        }
        this.pushStep(job, {
          type: 'search',
          description: `Discovered ${candidates.size} candidate URL(s) across free search providers.`,
          details: { count: candidates.size, top: [...candidates.values()].slice(0, 5).map((c) => c.url) },
          durationMs: Date.now() - tSearch,
        });
      }

      const domainPolicy = {
        allowedDomains: options.allowedDomains,
        prohibitedDomains: options.prohibitedDomains,
      };
      const targets = [...candidates.values()]
        .filter((c) => isUrlAllowedByPolicy(c.url, domainPolicy))
        .sort((a, b) => b.score - a.score)
        .slice(0, maxPages);

      // Step 3: Scrape top pages concurrently
      const tScrape = Date.now();
      const corpus: Array<{ url: string; title?: string; markdown: string; score: number }> = [];
      await Promise.all(
        targets.map(async (t) => {
          const res = await this.scraper.scrape({
            url: t.url,
            formats: ['markdown'],
            onlyMainContent: true,
            timeout: 15_000,
            allowedDomains: options.allowedDomains,
            prohibitedDomains: options.prohibitedDomains,
          });
          if (res.success && res.markdown && res.markdown.length > 40) {
            corpus.push({
              url: res.metadata.url,
              title: res.metadata.title ?? t.title,
              markdown: res.markdown.slice(0, 12_000),
              score: t.score,
            });
          }
        })
      );
      this.pushStep(job, {
        type: 'scrape',
        description: `Successfully scraped ${corpus.length}/${targets.length} target page(s).`,
        details: { scraped: corpus.map((c) => ({ url: c.url, title: c.title, chars: c.markdown.length })) },
        durationMs: Date.now() - tScrape,
      });

      // Step 4: Synthesize answer (LLM if configured, free extractive synthesis otherwise!)
      const tSynth = Date.now();
      const llmStatus = getLlmStatus(this.config);
      let resultText = '';
      let structured: unknown = undefined;
      let mode: 'llm' | 'extractive' = 'extractive';
      let llmProvider: string | undefined;

      const evidenceSnippets: Array<{ url: string; title?: string; snippet: string; relevance: number }> = [];
      for (const doc of corpus) {
        const paragraphs = doc.markdown
          .split(/\n{2,}/)
          .map((p) => p.replace(/\s+/g, ' ').trim())
          .filter((p) => p.length >= 40 && !p.startsWith('```'));
        for (const p of paragraphs) {
          const rel = scorePassage(p, queryTerms);
          if (rel > 0 || evidenceSnippets.length < 6) {
            evidenceSnippets.push({
              url: doc.url,
              title: doc.title,
              snippet: p.slice(0, 420),
              relevance: rel,
            });
          }
        }
      }
      evidenceSnippets.sort((a, b) => b.relevance - a.relevance);
      const topEvidence = evidenceSnippets.slice(0, 10);

      if (llmStatus.configured && corpus.length > 0) {
        const context = corpus
          .map(
            (c, i) => `### Source ${i + 1}: ${c.title ?? c.url}\nURL: ${c.url}\n${c.markdown.slice(0, 4500)}`
          )
          .join('\n\n');
        const schemaInstruction = options.schema
          ? `\nAlso return a JSON object matching this schema:\n${JSON.stringify(options.schema, null, 2)}\nRespond as JSON with keys "answer" (string) and "structured" (object matching schema).`
          : '';
        const llmResp = await completeWithLlm(this.config, {
          systemPrompt:
            'You are a precise research agent. Answer strictly from the provided web sources and cite URLs inline.',
          userPrompt: `Task: ${options.prompt}${schemaInstruction}\n\nSources:\n${context}`,
          jsonMode: Boolean(options.schema),
        });
        if (llmResp) {
          mode = 'llm';
          llmProvider = llmResp.provider;
          if (options.schema) {
            const parsed = extractJsonFromText(llmResp.text) as Record<string, unknown> | null;
            if (parsed) {
              resultText = String(parsed.answer ?? JSON.stringify(parsed, null, 2));
              structured = parsed.structured ?? parsed;
            } else {
              resultText = llmResp.text;
            }
          } else {
            resultText = llmResp.text;
          }
        }
      }

      if (!resultText) {
        if (corpus.length === 0) {
          resultText = `No accessible sources returned content for "${options.prompt}". Try supplying starting URLs or refining the query.`;
        } else {
          const lines = [
            `Research summary for: **${options.prompt}**`,
            '',
            ...topEvidence.slice(0, 6).map((e, i) => `${i + 1}. ${e.snippet} ([source](${e.url}))`),
          ];
          resultText = lines.join('\n');
        }
        if (options.schema && options.schema.type === 'object' && options.schema.properties) {
          const built: Record<string, unknown> = {};
          for (const key of Object.keys(options.schema.properties as Record<string, unknown>)) {
            if (key.toLowerCase().includes('source')) {
              built[key] = corpus.map((c) => c.url);
            } else if (key.toLowerCase().includes('summary') || key.toLowerCase().includes('answer')) {
              built[key] = topEvidence
                .slice(0, 3)
                .map((e) => e.snippet)
                .join(' ');
            } else {
              built[key] =
                topEvidence.find((e) => e.snippet.toLowerCase().includes(key.toLowerCase()))?.snippet ?? null;
            }
          }
          structured = built;
        }
      }

      this.pushStep(job, {
        type: 'synthesize',
        description: `Synthesized answer using ${mode === 'llm' ? `LLM (${llmProvider})` : 'free extractive synthesis'} from ${corpus.length} source(s).`,
        durationMs: Date.now() - tSynth,
      });

      job.data = {
        result: resultText,
        structured,
        sources: corpus.map((c) => ({
          url: c.url,
          title: c.title,
          snippet: topEvidence.find((e) => e.url === c.url)?.snippet,
          relevance: topEvidence.find((e) => e.url === c.url)?.relevance,
        })),
        mode,
        llmProvider,
      };
      job.status = 'completed';
      job.finishedAt = new Date().toISOString();
      job.updatedAt = job.finishedAt;
      this.store.saveJob(job);

      this.store.recordUsage({
        operation: 'agent',
        target: options.prompt,
        status: 'success',
        durationMs: Date.now() - Date.parse(job.createdAt),
        rawBytes: 0,
        markdownBytes: resultText.length,
        estimatedRawTokens: 0,
        estimatedMarkdownTokens: Math.round(resultText.length / 4),
        cacheHit: false,
        engine: mode,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      job.status = 'failed';
      job.error = (err as Error).message;
      job.finishedAt = new Date().toISOString();
      job.updatedAt = job.finishedAt;
      this.store.saveJob(job);
    }
  }
}
