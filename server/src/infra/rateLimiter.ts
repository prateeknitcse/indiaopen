// Sliding-window rate limiter. reserve() atomically checks and takes a slot; release()
// gives it back (used when a chat message is rejected by moderation, so it does not count).
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

export type Reservation = { ok: true; release: () => Promise<void> } | { ok: false; retryAfterMs: number };

export interface RateLimiter {
  reserve(key: string, limit: number, windowMs: number): Promise<Reservation>;
}

export class MemoryRateLimiter implements RateLimiter {
  private readonly hits = new Map<string, Array<{ at: number; id: string }>>();
  private readonly sweeper: NodeJS.Timeout;

  constructor(private readonly now: () => number = Date.now) {
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  async reserve(key: string, limit: number, windowMs: number): Promise<Reservation> {
    const now = this.now();
    const list = (this.hits.get(key) ?? []).filter((h) => h.at > now - windowMs);
    if (list.length >= limit) {
      this.hits.set(key, list);
      return { ok: false, retryAfterMs: Math.max(1, list[0]!.at + windowMs - now) };
    }
    const id = randomUUID();
    list.push({ at: now, id });
    this.hits.set(key, list);
    return {
      ok: true,
      release: async () => {
        const current = this.hits.get(key);
        if (current) this.hits.set(key, current.filter((h) => h.id !== id));
      },
    };
  }

  private sweep(): void {
    const now = this.now();
    for (const [key, list] of this.hits) {
      if (list.every((h) => h.at < now - 3_600_000)) this.hits.delete(key);
    }
  }

  close(): void {
    clearInterval(this.sweeper);
  }
}

const RESERVE_SCRIPT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, tonumber(ARGV[1]) - tonumber(ARGV[2]))
local count = redis.call('ZCARD', KEYS[1])
if count >= tonumber(ARGV[3]) then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return {0, oldest[2]}
end
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return {1, 0}
`;

/** Same semantics as MemoryRateLimiter, shared by every instance through Redis. */
export class RedisRateLimiter implements RateLimiter {
  constructor(private readonly redis: Redis) {}

  async reserve(key: string, limit: number, windowMs: number): Promise<Reservation> {
    const now = Date.now();
    const member = `${now}:${randomUUID()}`;
    const redisKey = `rl:${key}`;
    const [ok, oldest] = (await this.redis.eval(RESERVE_SCRIPT, 1, redisKey, now, windowMs, limit, member)) as [number, string | number];
    if (ok === 1) {
      return {
        ok: true,
        release: async () => {
          await this.redis.zrem(redisKey, member);
        },
      };
    }
    return { ok: false, retryAfterMs: Math.max(1, Number(oldest) + windowMs - now) };
  }
}
