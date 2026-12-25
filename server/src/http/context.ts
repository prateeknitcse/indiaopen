import type { AskService } from '../ai/ask.js';
import type { LlmClient } from '../ai/llm.js';
import type { Moderator } from '../ai/moderation.js';
import type { TokenService } from '../auth/tokens.js';
import type { Config } from '../config.js';
import type { PublicUser, Repo } from '../db/repo.js';
import type { RateLimiter } from '../infra/rateLimiter.js';
import type { Hub } from '../live/hub.js';
import type { MatchService } from '../live/matchService.js';
import type { PushService } from '../push/push.js';

export interface AppContext {
  config: Config;
  repo: Repo;
  tokens: TokenService;
  matches: Map<string, MatchService>;
  hub: Hub;
  llm: LlmClient;
  moderator: Moderator;
  ask: AskService;
  limiter: RateLimiter;
  push: PushService | null;
  instanceId: string;
  startedAt: number;
  dbKind: string;
  busKind: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: PublicUser;
    }
  }
}
