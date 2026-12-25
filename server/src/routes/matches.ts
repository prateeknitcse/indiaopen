import { type Request, Router } from 'express';
import { z } from 'zod';
import type { Bucket } from '../cricket/types.js';
import { authenticate, clientIp, requireRole } from '../http/auth.js';
import type { AppContext } from '../http/context.js';
import { badRequest, HttpError, notFound, parseBody, tooManyRequests } from '../http/errors.js';
import type { SimulateCommand } from '../infra/bus.js';
import type { MatchService } from '../live/matchService.js';

const PredictionBody = z.object({
  innings: z.coerce.number().int(),
  over: z.coerce.number().int(),
  bucket: z.string().trim().pipe(z.enum(['0-5', '6-10', '11+'], { message: 'bucket must be "0-5", "6-10" or "11+"' })),
});

const ChatBody = z.object({
  text: z
    .string()
    .transform((s) => s.replace(/\p{Cc}/gu, ' ').trim())
    .pipe(z.string().min(1, 'Message is empty').max(280, 'Messages are limited to 280 characters')),
});

const AskBody = z.object({
  question: z.string().trim().min(2, 'Ask a question').max(300, 'Questions are limited to 300 characters'),
});

const SimulateBody = z.object({
  action: z.enum(['step', 'speed', 'pause', 'resume', 'start', 'stop', 'new-game', 'status']).default('step'),
  balls: z.coerce.number().int().min(1).max(60).default(1),
  intervalMs: z.coerce.number().int().min(200).max(3000).optional(),
  seconds: z.coerce.number().int().min(1).max(60).default(30),
});

const sinceQuery = z.coerce.number().int().min(0, 'since must be a non-negative integer');

export function matchRoutes(ctx: AppContext): Router {
  const r = Router();
  const auth = authenticate(ctx, true);
  const optionalAuth = authenticate(ctx, false);

  const matchOf = (req: Request): MatchService => {
    const svc = ctx.matches.get(String(req.params.id));
    if (!svc) throw notFound(`Match "${req.params.id}" not found`);
    return svc;
  };

  r.get('/', (_req, res) => {
    res.json({ matches: [...ctx.matches.values()].map((m) => m.summaryCard()) });
  });

  r.get('/:id', (req, res) => {
    res.json(matchOf(req).snapshot());
  });

  r.get('/:id/balls', (req, res) => {
    const svc = matchOf(req);
    const since = req.query.since === undefined || req.query.since === '' ? 0 : sinceQuery.safeParse(req.query.since);
    if (typeof since !== 'number' && !since.success) throw badRequest('since must be a non-negative integer');
    const value = typeof since === 'number' ? since : since.data;
    const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
    let balls = svc.ballsSince(value);
    if (limit !== undefined && Number.isInteger(limit) && limit > 0) balls = balls.slice(0, limit);
    res.json({ balls, latestSeq: svc.latestSeq(), game: svc.currentGame() });
  });

  // ---------------- predictions ----------------
  r.post('/:id/predictions', auth, async (req, res) => {
    const svc = matchOf(req);
    const body = parseBody(PredictionBody, req.body);
    const prediction = await svc.predict(req.user!.id, body.innings, body.over, body.bucket as Bucket);
    res.status(201).json({ prediction });
  });

  r.get('/:id/predictions', auth, async (req, res) => {
    const svc = matchOf(req);
    const [predictions, standing] = await Promise.all([
      ctx.repo.userPredictions(svc.id, req.user!.id, svc.currentGame()),
      ctx.repo.standing(svc.id, req.user!.id),
    ]);
    res.json({ predictions, standing, next: svc.nextOver(), game: svc.currentGame() });
  });

  r.get('/:id/leaderboard', optionalAuth, async (req, res) => {
    const svc = matchOf(req);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const [leaderboard, me] = await Promise.all([
      ctx.repo.leaderboard(svc.id, limit),
      req.user ? ctx.repo.standing(svc.id, req.user.id) : Promise.resolve(null),
    ]);
    res.json({ leaderboard, me });
  });

  // ---------------- chat ----------------
  r.get('/:id/chat', async (req, res) => {
    const svc = matchOf(req);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    res.json({ messages: await ctx.repo.recentChat(svc.id, limit) });
  });

  r.post('/:id/chat', auth, async (req, res) => {
    const svc = matchOf(req);
    const { text } = parseBody(ChatBody, req.body);
    const user = req.user!;

    // Flood guard first: caps how often any one account can make us run moderation at all.
    const flood = await ctx.limiter.reserve(`chat-flood:${user.id}`, 20, 10_000);
    if (!flood.ok) throw tooManyRequests('You are sending messages too fast', Math.ceil(flood.retryAfterMs / 1000));

    // 1) Clear abuse is rejected immediately (422), whatever the rate.
    const quick = ctx.moderator.quick(text);
    if (quick) {
      await ctx.repo.insertChat({ matchId: svc.id, userId: user.id, text, status: 'blocked', moderation: quick });
      throw new HttpError(422, 'MODERATION_BLOCKED', 'Message blocked: please keep the chat respectful', { category: quick.category, reason: quick.reason });
    }

    // 2) Rate limit: 5 messages per 10 seconds per fan per match. The slot is returned if moderation blocks.
    const slot = await ctx.limiter.reserve(`chat:${svc.id}:${user.id}`, 5, 10_000);
    if (!slot.ok) {
      const retryAfter = Math.ceil(slot.retryAfterMs / 1000);
      throw tooManyRequests(`Slow down: 5 messages per 10 seconds. Try again in ${retryAfter}s`, retryAfter);
    }

    // 3) AI moderation for everything the word list cannot judge.
    const verdict = await ctx.moderator.check(text);
    if (!verdict.allowed) {
      await slot.release();
      await ctx.repo.insertChat({ matchId: svc.id, userId: user.id, text, status: 'blocked', moderation: verdict });
      throw new HttpError(422, 'MODERATION_BLOCKED', 'Message blocked: please keep the chat respectful', { category: verdict.category, reason: verdict.reason });
    }

    const saved = await ctx.repo.insertChat({ matchId: svc.id, userId: user.id, text, status: 'visible', moderation: verdict });
    const message = { id: saved.id, matchId: svc.id, text, createdAt: saved.createdAt, user: { id: user.id, name: user.name } };
    await svc.publishEvent({ type: 'chat', message });
    res.status(201).json({ message, moderation: { layer: verdict.layer } });
  });

  // ---------------- ask the match ----------------
  r.post('/:id/ask', optionalAuth, async (req, res) => {
    const svc = matchOf(req);
    const { question } = parseBody(AskBody, req.body);
    const who = req.user ? `user:${req.user.id}` : `ip:${clientIp(req)}`;
    const slot = await ctx.limiter.reserve(`ask:${who}`, 30, 60_000);
    if (!slot.ok) throw tooManyRequests('Too many questions, try again shortly', Math.ceil(slot.retryAfterMs / 1000));
    const result = await ctx.ask.answer(svc.match, svc.getState(), question);
    res.json({ ...result, question, game: svc.currentGame(), asOfSeq: svc.latestSeq() });
  });

  r.get('/:id/summaries', async (req, res) => {
    const svc = matchOf(req);
    res.json({ summaries: await ctx.repo.summaries(svc.id, Math.max(1, svc.currentGame() - 1)) });
  });

  // ---------------- admin ----------------
  r.post('/:id/simulate', auth, requireRole('admin'), async (req, res) => {
    const svc = matchOf(req);
    const body = parseBody(SimulateBody, req.body);
    if (body.action === 'status') {
      res.json({ ok: true, executed: true, status: svc.simulatorStatus() });
      return;
    }
    let command: SimulateCommand;
    switch (body.action) {
      case 'step':
        command = { action: 'step', balls: body.balls };
        break;
      case 'speed':
        if (body.intervalMs === undefined) throw badRequest('intervalMs (200-3000) is required for action "speed"');
        command = { action: 'speed', intervalMs: body.intervalMs };
        break;
      case 'pause':
      case 'stop':
        command = { action: 'pause', seconds: body.seconds };
        break;
      case 'resume':
      case 'start':
        command = { action: 'resume' };
        break;
      default:
        command = { action: 'new-game' };
    }
    const result = await svc.simulate(command);
    res.status(result.executed ? 200 : 202).json({ ok: true, action: command.action, ...result });
  });

  return r;
}
