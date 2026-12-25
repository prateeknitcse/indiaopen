import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../http/auth.js';
import type { AppContext } from '../http/context.js';
import { badRequest, notFound, parseBody } from '../http/errors.js';

const SubscribeBody = z.object({
  matchId: z.string().min(1).max(64).default('demo'),
  subscription: z.object({
    endpoint: z.url().max(1000),
    keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(4).max(100) }),
  }),
});

export function systemRoutes(ctx: AppContext): Router {
  const r = Router();

  // Exact contract shape: { "status": "ok" }.
  r.get('/health', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ status: 'ok' });
  });

  r.get('/status', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({
      status: 'ok',
      instance: ctx.instanceId,
      uptimeSeconds: Math.round((Date.now() - ctx.startedAt) / 1000),
      storage: ctx.dbKind,
      bus: ctx.busKind,
      realtime: ctx.hub.stats(),
      simulator: Object.fromEntries([...ctx.matches].map(([id, m]) => [id, m.simulatorStatus()])),
      ai: ctx.llm.stats(),
      push: ctx.push?.stats() ?? null,
      memoryMb: Math.round(process.memoryUsage().rss / 1048576),
    });
  });

  r.get('/push/public-key', (_req, res) => {
    if (!ctx.push) throw notFound('Push notifications are not configured');
    res.json({ publicKey: ctx.push.publicKey() });
  });

  r.post('/push/subscribe', authenticate(ctx, false), async (req, res) => {
    if (!ctx.push) throw notFound('Push notifications are not configured');
    const body = parseBody(SubscribeBody, req.body);
    if (!ctx.matches.has(body.matchId)) throw badRequest('Unknown matchId');
    await ctx.push.subscribe(body.matchId, req.user?.id ?? null, body.subscription);
    res.status(201).json({ ok: true });
  });

  r.post('/push/unsubscribe', async (req, res) => {
    if (!ctx.push) throw notFound('Push notifications are not configured');
    const { endpoint } = parseBody(z.object({ endpoint: z.url().max(1000) }), req.body);
    await ctx.push.unsubscribe(endpoint);
    res.json({ ok: true });
  });

  return r;
}
