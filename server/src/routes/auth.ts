import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { dummyPasswordHash, hashPassword, needsRehash, verifyPassword } from '../auth/password.js';
import { publicUser, type UserRecord } from '../db/repo.js';
import { authenticate, clientIp } from '../http/auth.js';
import type { AppContext } from '../http/context.js';
import { conflict, HttpError, parseBody, tooManyRequests, unauthorized } from '../http/errors.js';

const email = z.string().trim().toLowerCase().max(254).pipe(z.email('Enter a valid email address'));
const SignupBody = z.object({
  email,
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  name: z
    .string()
    .trim()
    .min(1, 'Name is required')
    .max(40, 'Name must be at most 40 characters')
    .regex(/^[^\p{Cc}<>]+$/u, 'Name contains characters that are not allowed'),
});
const LoginBody = z.object({ email, password: z.string().min(1).max(128) });

export function authRoutes(ctx: AppContext): Router {
  const r = Router();

  const issue = async (u: UserRecord) => ({
    token: await ctx.tokens.sign({ sub: u.id, role: u.role, name: u.name }),
    user: publicUser(u),
  });

  r.post('/signup', async (req, res) => {
    const body = parseBody(SignupBody, req.body);
    // Generous per-IP cap: stops scripted mass sign-ups without getting in the way of a test run.
    const slot = await ctx.limiter.reserve(`signup:${clientIp(req)}`, 200, 10 * 60_000);
    if (!slot.ok) throw tooManyRequests('Too many sign-ups from this network, try again later', Math.ceil(slot.retryAfterMs / 1000));
    const user = await ctx.repo.createUser({
      id: randomUUID(),
      email: body.email,
      name: body.name,
      passwordHash: await hashPassword(body.password),
      role: 'fan', // roles are never taken from the request
    });
    if (!user) throw conflict('EMAIL_TAKEN', 'An account with that email already exists');
    res.status(201).json(await issue(user));
  });

  r.post('/login', async (req, res) => {
    const body = parseBody(LoginBody, req.body);
    // Every attempt takes a slot; a successful login gives it back, so only failures count.
    const slot = await ctx.limiter.reserve(`login:${body.email}:${clientIp(req)}`, 10, 15 * 60_000);
    if (!slot.ok) throw tooManyRequests('Too many failed attempts, try again later', Math.ceil(slot.retryAfterMs / 1000));
    const user = await ctx.repo.findUserByEmail(body.email);
    // Same work and same message whether or not the email exists: no account enumeration.
    const ok = await verifyPassword(body.password, user?.passwordHash ?? (await dummyPasswordHash()));
    if (!user || !ok) throw unauthorized('Invalid email or password');
    await slot.release();
    if (needsRehash(user.passwordHash)) await ctx.repo.updatePasswordHash(user.id, await hashPassword(body.password));
    res.json(await issue(user));
  });

  r.get('/me', authenticate(ctx, true), (req, res) => {
    res.json({ user: req.user });
  });

  r.use((_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'Unknown auth route')));
  return r;
}
