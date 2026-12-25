// A small client for any OpenAI-compatible chat API (Groq, Gemini, OpenRouter, OpenAI, Bedrock,
// Ollama...). It never throws: when every provider is down, slow, rate limited or out of daily
// budget it returns null, and each feature falls back to its deterministic path.
import type { Config } from '../config.js';
import { log } from '../log.js';

export type Purpose = 'commentary' | 'ask' | 'moderation' | 'summary';

export interface ChatRequest {
  purpose: Purpose;
  system: string;
  user: string;
  json?: boolean;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}

export interface ChatResponse {
  text: string;
  provider: string;
  model: string;
  ms: number;
}

export interface ProviderSpec {
  name: string;
  baseUrl: string;
  apiKey: string;
  model?: string;
  rpm: number;
  extraBody: Record<string, unknown>;
  /** Used to pick a model from GET /models when none is configured or the configured one is retired. */
  prefer: RegExp[];
  defaultModel: string;
  maxTokensField: 'max_tokens' | 'max_completion_tokens';
}

/** Share of the daily budget each feature may use, so commentary cannot starve chat moderation or Ask. */
const BUDGET_SHARE: Record<Purpose, number> = { commentary: 0.55, summary: 0.7, moderation: 1, ask: 1 };

class ProviderState {
  model: string;
  modelResolved = false;
  /** Turned off if the provider rejects response_format; prompts already ask for JSON and parsing is lenient. */
  jsonMode = true;
  cooldownUntil = 0;
  dayKey = '';
  dayCount = 0;
  calls = 0;
  failures = 0;
  lastError: string | null = null;
  lastLatencyMs: number | null = null;
  private tokens: number;
  private refilledAt = Date.now();

  constructor(readonly spec: ProviderSpec) {
    this.model = spec.model ?? spec.defaultModel;
    this.modelResolved = !!spec.model;
    this.tokens = spec.rpm;
  }

  takeToken(): boolean {
    const now = Date.now();
    this.tokens = Math.min(this.spec.rpm, this.tokens + ((now - this.refilledAt) / 60_000) * this.spec.rpm);
    this.refilledAt = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  usedToday(): number {
    const key = new Date().toISOString().slice(0, 10);
    if (key !== this.dayKey) {
      this.dayKey = key;
      this.dayCount = 0;
    }
    return this.dayCount;
  }
}

export function providerSpecs(config: Config): ProviderSpec[] {
  const extra = (fallback: Record<string, unknown>) => {
    if (!config.LLM_EXTRA_BODY) return fallback;
    try {
      return JSON.parse(config.LLM_EXTRA_BODY) as Record<string, unknown>;
    } catch {
      log.warn('LLM_EXTRA_BODY is not valid JSON; ignoring it');
      return fallback;
    }
  };
  const specs: ProviderSpec[] = [];
  const presets: Record<string, Omit<ProviderSpec, 'apiKey' | 'model'>> = {
    groq: {
      name: 'groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      rpm: 25,
      extraBody: { reasoning_effort: 'low' },
      prefer: [/gpt-oss-20b/, /gpt-oss-120b/, /qwen/, /llama/],
      defaultModel: 'openai/gpt-oss-20b',
      maxTokensField: 'max_tokens',
    },
    gemini: {
      name: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      rpm: 12,
      extraBody: {},
      prefer: [/^gemini-[\d.]+-flash-lite$/, /flash-lite/, /^gemini-[\d.]+-flash$/, /flash/],
      defaultModel: 'gemini-3.1-flash-lite',
      maxTokensField: 'max_tokens',
    },
    openrouter: {
      name: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      rpm: 15,
      extraBody: {},
      prefer: [/gpt-oss.*:free$/, /llama.*:free$/, /qwen.*:free$/, /:free$/],
      defaultModel: 'openai/gpt-oss-20b:free',
      maxTokensField: 'max_tokens',
    },
    openai: {
      name: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      rpm: 200,
      extraBody: {},
      prefer: [/nano/, /mini/],
      defaultModel: 'gpt-5-nano',
      maxTokensField: 'max_completion_tokens',
    },
  };

  // An explicitly configured provider goes first.
  if (config.LLM_API_KEY) {
    const preset = presets[config.LLM_PROVIDER ?? ''];
    const baseUrl = config.LLM_BASE_URL ?? preset?.baseUrl;
    if (baseUrl) {
      specs.push({
        name: preset?.name ?? config.LLM_PROVIDER ?? 'custom',
        baseUrl,
        apiKey: config.LLM_API_KEY,
        model: config.LLM_MODEL,
        rpm: preset?.rpm ?? 30,
        extraBody: extra(preset?.extraBody ?? {}),
        prefer: preset?.prefer ?? [/mini/, /flash/, /.*/],
        defaultModel: config.LLM_MODEL ?? preset?.defaultModel ?? 'gpt-4o-mini',
        maxTokensField: preset?.maxTokensField ?? 'max_tokens',
      });
    } else {
      log.warn('LLM_API_KEY is set but LLM_PROVIDER/LLM_BASE_URL are not; ignoring it');
    }
  }
  const keyed: Array<[string, string | undefined, string | undefined]> = [
    ['groq', config.GROQ_API_KEY, config.GROQ_MODEL],
    ['gemini', config.GEMINI_API_KEY, config.GEMINI_MODEL],
    ['openrouter', config.OPENROUTER_API_KEY, config.OPENROUTER_MODEL],
    ['openai', config.OPENAI_API_KEY, config.OPENAI_MODEL],
  ];
  for (const [name, key, model] of keyed) {
    if (!key || specs.some((s) => s.name === name)) continue;
    const preset = presets[name]!;
    specs.push({ ...preset, apiKey: key, model, extraBody: extra(preset.extraBody) });
  }
  return specs;
}

function versionScore(id: string): number {
  const m = id.match(/(\d+)(?:\.(\d+))?/);
  return m ? Number(m[1]) * 100 + Number(m[2] ?? 0) : 0;
}

export function pickModel(ids: string[], prefer: RegExp[]): string | null {
  const clean = ids.map((id) => id.replace(/^models\//, '')).filter((id) => !/preview|exp|tts|image|audio|embed|vision|guard|whisper/i.test(id));
  for (const re of prefer) {
    const hits = clean.filter((id) => re.test(id)).sort((a, b) => versionScore(b) - versionScore(a));
    if (hits[0]) return hits[0];
  }
  return null;
}

export function extractJson<T = unknown>(text: string): T | null {
  const fenced = text.replace(/```(?:json)?/gi, '').trim();
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(fenced.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

export interface LlmStats {
  enabled: boolean;
  providers: Array<{
    name: string;
    model: string;
    calls: number;
    failures: number;
    usedToday: number;
    dailyLimit: number;
    coolingDown: boolean;
    lastError: string | null;
    lastLatencyMs: number | null;
  }>;
  usage: Record<Purpose, { ai: number; fallback: number }>;
}

export class LlmClient {
  private readonly providers: ProviderState[];
  private readonly usage: LlmStats['usage'] = {
    commentary: { ai: 0, fallback: 0 },
    ask: { ai: 0, fallback: 0 },
    moderation: { ai: 0, fallback: 0 },
    summary: { ai: 0, fallback: 0 },
  };

  constructor(
    specs: ProviderSpec[],
    private readonly opts: { timeoutMs: number; dailyLimit: number; fetchImpl?: typeof fetch },
  ) {
    this.providers = specs.map((s) => new ProviderState(s));
  }

  get enabled(): boolean {
    return this.providers.length > 0 && this.opts.dailyLimit > 0;
  }

  /** True when at least one provider could take a request of this purpose right now. */
  available(purpose: Purpose): boolean {
    const now = Date.now();
    return this.providers.some((p) => p.cooldownUntil <= now && p.usedToday() < this.opts.dailyLimit * BUDGET_SHARE[purpose]);
  }

  recordFallback(purpose: Purpose): void {
    this.usage[purpose].fallback += 1;
  }

  async chat(req: ChatRequest): Promise<ChatResponse | null> {
    for (const p of this.providers) {
      const now = Date.now();
      if (p.cooldownUntil > now) continue;
      if (p.usedToday() >= this.opts.dailyLimit * BUDGET_SHARE[req.purpose]) continue;
      if (!p.takeToken()) continue;
      const res = await this.call(p, req, true);
      if (res) {
        this.usage[req.purpose].ai += 1;
        return res;
      }
    }
    return null;
  }

  private async call(p: ProviderState, req: ChatRequest, allowRecovery: boolean): Promise<ChatResponse | null> {
    const started = Date.now();
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const body: Record<string, unknown> = {
      model: p.model,
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.user },
      ],
      temperature: req.temperature ?? 0.2,
      [p.spec.maxTokensField]: req.maxTokens ?? 600,
      ...p.spec.extraBody,
    };
    if (req.json && p.jsonMode) body.response_format = { type: 'json_object' };
    p.calls += 1;
    p.dayCount += 1;
    try {
      const res = await fetchImpl(`${p.spec.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${p.spec.apiKey}`,
          'Content-Type': 'application/json',
          'X-Title': 'Krikbuzz Live',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(req.timeoutMs ?? this.opts.timeoutMs),
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        return await this.handleHttpError(p, req, res.status, res.headers.get('retry-after'), detail, allowRecovery);
      }
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
      const content = data.choices?.[0]?.message?.content;
      const text = typeof content === 'string' ? content.trim() : '';
      if (!text) throw new Error('empty completion');
      p.lastLatencyMs = Date.now() - started;
      p.lastError = null;
      return { text, provider: p.spec.name, model: p.model, ms: p.lastLatencyMs };
    } catch (err) {
      p.failures += 1;
      p.lastError = err instanceof Error ? err.message : String(err);
      p.cooldownUntil = Date.now() + 5_000;
      log.warn('llm call failed', { provider: p.spec.name, purpose: req.purpose, error: p.lastError });
      return null;
    }
  }

  private async handleHttpError(
    p: ProviderState,
    req: ChatRequest,
    status: number,
    retryAfter: string | null,
    detail: string,
    allowRecovery: boolean,
  ): Promise<ChatResponse | null> {
    p.failures += 1;
    p.lastError = `HTTP ${status}: ${detail.slice(0, 160)}`;
    log.warn('llm http error', { provider: p.spec.name, purpose: req.purpose, status, detail: detail.slice(0, 200) });

    // Unknown option (e.g. reasoning_effort on a model without reasoning): drop extras and retry once.
    const extraKeys = Object.keys(p.spec.extraBody);
    if (allowRecovery && status === 400 && extraKeys.some((k) => detail.includes(k))) {
      p.spec.extraBody = {};
      return this.call(p, req, false);
    }
    // JSON mode not supported by this model: continue without it.
    if (allowRecovery && status === 400 && req.json && p.jsonMode && /response_format|json/i.test(detail)) {
      p.jsonMode = false;
      return this.call(p, req, false);
    }
    // Retired or unknown model: ask the provider which models exist and pick one.
    if (allowRecovery && (status === 404 || ((status === 400 || status === 403) && /model/i.test(detail)))) {
      if (await this.resolveModel(p)) return this.call(p, req, false);
    }
    const wait = Number(retryAfter);
    const cooldown = status === 429 ? (Number.isFinite(wait) && wait > 0 ? wait * 1000 : 20_000) : status >= 500 ? 10_000 : 60_000;
    p.cooldownUntil = Date.now() + Math.min(cooldown, 10 * 60_000);
    return null;
  }

  private async resolveModel(p: ProviderState): Promise<boolean> {
    try {
      const fetchImpl = this.opts.fetchImpl ?? fetch;
      const res = await fetchImpl(`${p.spec.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${p.spec.apiKey}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return false;
      const data = (await res.json()) as { data?: Array<{ id: string }> };
      const chosen = pickModel((data.data ?? []).map((m) => m.id), p.spec.prefer);
      if (!chosen || chosen === p.model) return false;
      log.info('llm model resolved', { provider: p.spec.name, from: p.model, to: chosen });
      p.model = chosen;
      p.modelResolved = true;
      return true;
    } catch {
      return false;
    }
  }

  stats(): LlmStats {
    return {
      enabled: this.enabled,
      providers: this.providers.map((p) => ({
        name: p.spec.name,
        model: p.model,
        calls: p.calls,
        failures: p.failures,
        usedToday: p.usedToday(),
        dailyLimit: this.opts.dailyLimit,
        coolingDown: p.cooldownUntil > Date.now(),
        lastError: p.lastError,
        lastLatencyMs: p.lastLatencyMs,
      })),
      usage: this.usage,
    };
  }
}
