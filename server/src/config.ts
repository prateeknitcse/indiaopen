import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));

const bool = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? fallback : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

const int = (fallback: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? fallback : Number(v)))
    .pipe(z.number().int().min(min).max(max));

const optional = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== '' ? v.trim() : undefined));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: int(3000, 0, 65535),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: optional,
  DATABASE_SSL: z.enum(['auto', 'true', 'false']).default('auto'),
  DATABASE_CA_CERT: optional,
  DATA_DIR: z.string().default(path.resolve(here, '../../.data/pglite')),
  JWT_SECRET: optional,
  TOKEN_TTL_HOURS: int(24 * 7, 1, 24 * 90),
  ADMIN_EMAIL: optional,
  ADMIN_PASSWORD: optional,
  ADMIN_NAME: z.string().default('Match Admin'),
  SIMULATOR: bool(true),
  BALL_INTERVAL_MS: int(2500, 50, 3000),
  OVERS_PER_INNINGS: int(20, 1, 50),
  SIM_SEED: optional,
  PREVIOUS_GAME_GRACE_MS: int(120_000, 0, 3_600_000),
  KEEP_GAMES: int(3, 2, 1000),
  REDIS_URL: optional,
  INSTANCE_ID: optional,
  WS_MAX_PER_IP: int(500, 1, 1_000_000),
  LLM_PROVIDER: optional,
  LLM_API_KEY: optional,
  LLM_MODEL: optional,
  LLM_BASE_URL: optional,
  LLM_EXTRA_BODY: optional,
  GROQ_API_KEY: optional,
  GROQ_MODEL: optional,
  GEMINI_API_KEY: optional,
  GEMINI_MODEL: optional,
  OPENROUTER_API_KEY: optional,
  OPENROUTER_MODEL: optional,
  OPENAI_API_KEY: optional,
  OPENAI_MODEL: optional,
  LLM_TIMEOUT_MS: int(8000, 500, 60_000),
  LLM_DAILY_LIMIT: int(900, 0, 1_000_000),
  AI_COMMENTARY: z.enum(['auto', 'always', 'off']).default('auto'),
  COMMENTARY_MIN_INTERVAL_MS: int(6000, 0, 120_000),
  AI_MODERATION: bool(true),
  VAPID_PUBLIC_KEY: optional,
  VAPID_PRIVATE_KEY: optional,
  VAPID_SUBJECT: z.string().default('mailto:admin@krikbuzz.live'),
  TRUST_PROXY: optional,
  KEEPALIVE_URL: optional,
  WEB_DIST: z.string().default(path.resolve(here, '../../web/dist')),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env, overrides: Partial<Config> = {}): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const config = { ...parsed.data, ...overrides };
  if (config.NODE_ENV === 'production' && config.JWT_SECRET && config.JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters');
  }
  return config;
}
