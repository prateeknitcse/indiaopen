// Minimal OpenAI-compatible LLM client for Cloudflare Workers (Groq / Gemini / OpenRouter / OpenAI).
// Matches the subset of server/src/ai/llm.ts used by AskService, Moderator, CommentaryService and SummaryService.
import type { LlmClient } from '../../server/src/ai/llm.ts';

export interface LlmEnv {
  GROQ_API_KEY?: string;
  GROQ_MODEL?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  LLM_DAILY_LIMIT?: string;
}

interface Provider {
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
}

function buildProviders(env: LlmEnv): Provider[] {
  const list: Provider[] = [];
  if (env.GROQ_API_KEY?.trim()) {
    list.push({
      name: 'groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: env.GROQ_API_KEY.trim(),
      model: env.GROQ_MODEL?.trim() || 'llama-3.3-70b-versatile',
    });
  }
  if (env.GEMINI_API_KEY?.trim()) {
    list.push({
      name: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: env.GEMINI_API_KEY.trim(),
      model: env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash',
    });
  }
  if (env.OPENROUTER_API_KEY?.trim()) {
    list.push({
      name: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: env.OPENROUTER_API_KEY.trim(),
      model: env.OPENROUTER_MODEL?.trim() || 'meta-llama/llama-3.3-70b-instruct:free',
    });
  }
  if (env.OPENAI_API_KEY?.trim()) {
    list.push({
      name: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: env.OPENAI_API_KEY.trim(),
      model: env.OPENAI_MODEL?.trim() || 'gpt-4o-mini',
    });
  }
  return list;
}

export class WorkerLlmClient {
  private readonly providers: Provider[];
  private readonly dailyLimit: number;
  private day = new Date().toISOString().slice(0, 10);
  private usedToday = 0;
  private fallbacks = 0;

  constructor(env: LlmEnv) {
    this.providers = buildProviders(env);
    this.dailyLimit = Math.max(0, Number(env.LLM_DAILY_LIMIT ?? 900) || 900);
  }

  get enabled(): boolean {
    return this.providers.length > 0;
  }

  private rollDay(): void {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.usedToday = 0;
      this.fallbacks = 0;
    }
  }

  available(_purpose?: string): boolean {
    this.rollDay();
    return this.enabled && this.usedToday < this.dailyLimit;
  }

  recordFallback(_purpose?: string): void {
    this.rollDay();
    this.fallbacks += 1;
  }

  async chat(opts: {
    purpose: string;
    system: string;
    user: string;
    maxTokens?: number;
    temperature?: number;
    json?: boolean;
  }): Promise<{ text: string; provider: string; model: string; latencyMs: number } | null> {
    if (!this.available(opts.purpose)) return null;
    const started = Date.now();
    for (const p of this.providers) {
      try {
        const body: Record<string, unknown> = {
          model: p.model,
          messages: [
            { role: 'system', content: opts.system },
            { role: 'user', content: opts.user },
          ],
          temperature: opts.temperature ?? 0.2,
          max_tokens: opts.maxTokens ?? 180,
        };
        if (opts.json) body.response_format = { type: 'json_object' };
        const res = await fetch(`${p.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${p.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) continue;
        const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const text = data.choices?.[0]?.message?.content?.trim();
        if (!text) continue;
        this.usedToday += 1;
        return { text, provider: p.name, model: p.model, latencyMs: Date.now() - started };
      } catch {
        continue;
      }
    }
    return null;
  }

  asLlmClient(): LlmClient {
    return this as unknown as LlmClient;
  }

  stats() {
    this.rollDay();
    return {
      enabled: this.enabled,
      providers: this.providers.map((p) => ({ name: p.name, model: p.model })),
      usedToday: this.usedToday,
      dailyLimit: this.dailyLimit,
      remainingToday: Math.max(0, this.dailyLimit - this.usedToday),
      fallbacks: this.fallbacks,
    };
  }
}
