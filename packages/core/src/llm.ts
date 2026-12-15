import type { BrowserUsableConfig } from './types.js';

export interface LlmStatus {
  configured: boolean;
  provider?: 'ollama' | 'openai' | 'anthropic';
  model?: string;
  note: string;
}

export function getLlmStatus(config: BrowserUsableConfig): LlmStatus {
  if (config.ollamaUrl) {
    return {
      configured: true,
      provider: 'ollama',
      model: config.ollamaModel ?? 'llama3.2',
      note: `Local Ollama configured at ${config.ollamaUrl}`,
    };
  }
  if (config.openaiApiKey) {
    return {
      configured: true,
      provider: 'openai',
      model: config.openaiModel ?? 'gpt-4o-mini',
      note: `OpenAI-compatible endpoint configured (${config.openaiBaseUrl})`,
    };
  }
  if (config.anthropicApiKey) {
    return {
      configured: true,
      provider: 'anthropic',
      model: config.anthropicModel ?? 'claude-3-5-haiku-latest',
      note: 'Anthropic API configured',
    };
  }
  return {
    configured: false,
    note: 'No LLM configured — running 100% free with deterministic heuristic extraction & extractive agent synthesis. Optional: set OLLAMA_URL, OPENAI_API_KEY, or ANTHROPIC_API_KEY to upgrade.',
  };
}

export async function completeWithLlm(
  config: BrowserUsableConfig,
  params: { systemPrompt?: string; userPrompt: string; jsonMode?: boolean; timeoutMs?: number }
): Promise<{ text: string; provider: string } | null> {
  const status = getLlmStatus(config);
  if (!status.configured || !status.provider) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 45_000);

  try {
    if (status.provider === 'ollama' && config.ollamaUrl) {
      const url = `${config.ollamaUrl.replace(/\/$/, '')}/api/chat`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: config.ollamaModel ?? 'llama3.2',
          stream: false,
          ...(params.jsonMode ? { format: 'json' } : {}),
          messages: [
            ...(params.systemPrompt ? [{ role: 'system', content: params.systemPrompt }] : []),
            { role: 'user', content: params.userPrompt },
          ],
        }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { message?: { content?: string } };
      return data.message?.content ? { text: data.message.content, provider: 'ollama' } : null;
    }

    if (status.provider === 'openai' && config.openaiApiKey) {
      const url = `${(config.openaiBaseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '')}/chat/completions`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.openaiApiKey}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: config.openaiModel ?? 'gpt-4o-mini',
          temperature: 0.1,
          ...(params.jsonMode ? { response_format: { type: 'json_object' } } : {}),
          messages: [
            ...(params.systemPrompt ? [{ role: 'system', content: params.systemPrompt }] : []),
            { role: 'user', content: params.userPrompt },
          ],
        }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const text = data.choices?.[0]?.message?.content;
      return text ? { text, provider: 'openai' } : null;
    }

    if (status.provider === 'anthropic' && config.anthropicApiKey) {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': config.anthropicApiKey,
          'anthropic-version': '2023-06-01',
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: config.anthropicModel ?? 'claude-3-5-haiku-latest',
          max_tokens: 2048,
          ...(params.systemPrompt ? { system: params.systemPrompt } : {}),
          messages: [{ role: 'user', content: params.userPrompt }],
        }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
      const text = data.content?.find((c) => c.type === 'text')?.text;
      return text ? { text, provider: 'anthropic' } : null;
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  return null;
}

export function extractJsonFromText(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Strip markdown code fences
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        // continue
      }
    }
    const firstBrace = trimmed.search(/[{[]/);
    if (firstBrace !== -1) {
      const lastBrace = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'));
      if (lastBrace > firstBrace) {
        try {
          return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
        } catch {
          // continue
        }
      }
    }
    return null;
  }
}
