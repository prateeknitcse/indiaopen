import type { Request, RequestHandler } from 'express';
import { publicUser, type PublicUser, type Role } from '../db/repo.js';
import type { AppContext } from './context.js';
import { forbidden, unauthorized } from './errors.js';

/** Short-lived cache so each request does not hit the database just to load its user. */
class UserCache {
  private readonly entries = new Map<string, { user: PublicUser | null; at: number }>();
  constructor(private readonly ttlMs = 30_000) {}

  async get(id: string, load: () => Promise<PublicUser | null>): Promise<PublicUser | null> {
    const hit = this.entries.get(id);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.user;
    const user = await load();
    if (this.entries.size > 10_000) this.entries.clear();
    this.entries.set(id, { user, at: Date.now() });
    return user;
  }
}

function bearer(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const [scheme, token] = header.split(' ');
  return scheme?.toLowerCase() === 'bearer' && token ? token.trim() : null;
}

/**
 * Verifies the bearer token and loads the user. The role always comes from the database,
 * not from the token, so a demoted or deleted account loses access within the cache TTL.
 */
export function authenticate(ctx: AppContext, required: boolean): RequestHandler {
  const cache = new UserCache();
  return async (req, _res, next) => {
    const token = bearer(req);
    if (!token) {
      if (required) throw unauthorized();
      return next();
    }
    const claims = await ctx.tokens.verify(token);
    if (!claims) throw unauthorized('Invalid or expired token');
    const user = await cache.get(claims.sub, async () => {
      const u = await ctx.repo.findUserById(claims.sub);
      return u ? publicUser(u) : null;
    });
    if (!user) throw unauthorized('Account not found');
    req.user = user;
    next();
  };
}

export function requireRole(role: Role): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) throw unauthorized();
    if (req.user.role !== role) throw forbidden(`This action needs the ${role} role`);
    next();
  };
}

export function clientIp(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}
