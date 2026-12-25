import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import compression from 'compression';
import express from 'express';
import helmet from 'helmet';
import { AskService } from './ai/ask.js';
import { LlmClient, providerSpecs } from './ai/llm.js';
import { Moderator } from './ai/moderation.js';
import { SummaryService } from './ai/summary.js';
import { hashPassword } from './auth/password.js';
import { TokenService } from './auth/tokens.js';
import type { Config } from './config.js';
import { demoMatchConfig } from './cricket/teams.js';
import { openDb } from './db/db.js';
import { Repo } from './db/repo.js';
import type { AppContext } from './http/context.js';
import { errorHandler, notFoundHandler } from './http/errors.js';
import { createRedis, LocalBus, RedisBus, type Bus } from './infra/bus.js';
import { AlwaysLeader, RedisLeader } from './infra/leader.js';
import { MemoryRateLimiter, RedisRateLimiter } from './infra/rateLimiter.js';
import { Hub } from './live/hub.js';
import { MatchService } from './live/matchService.js';
import { log } from './log.js';
import { PushService } from './push/push.js';
import { authRoutes } from './routes/auth.js';
import { matchRoutes } from './routes/matches.js';
import { systemRoutes } from './routes/system.js';

export interface App {
  server: http.Server;
  ctx: AppContext;
  close(): Promise<void>;
}

export async function createApp(config: Config): Promise<App> {
  const startedAt = Date.now();
  const db = await openDb(config);
  const repo = new Repo(db);

  let jwtSecret = config.JWT_SECRET;
  if (!jwtSecret) {
    // Generated once and kept in the database so tokens survive restarts and are shared by all instances.
    jwtSecret = await repo.getOrCreateSetting('jwt_secret', () => randomBytes(48).toString('base64url'));
    if (config.NODE_ENV === 'production') log.warn('JWT_SECRET is not set; using a generated secret stored in the database');
  }
  const tokens = new TokenService(jwtSecret, config.TOKEN_TTL_HOURS);

  if (config.ADMIN_EMAIL && config.ADMIN_PASSWORD) {
    await repo.upsertAdmin({
      id: `admin-${randomBytes(6).toString('hex')}`,
      email: config.ADMIN_EMAIL.trim().toLowerCase(),
      name: config.ADMIN_NAME,
      passwordHash: await hashPassword(config.ADMIN_PASSWORD),
    });
    log.info('admin account ready', { email: config.ADMIN_EMAIL });
  }

  const instanceId = config.INSTANCE_ID ?? `${os.hostname()}-${process.pid}-${randomBytes(2).toString('hex')}`;
  const redis = config.REDIS_URL ? createRedis(config.REDIS_URL) : null;
  let bus: Bus;
  if (redis) {
    const redisBus = new RedisBus(redis);
    await redisBus.connect();
    bus = redisBus;
  } else {
    bus = new LocalBus();
  }
  const limiter = redis ? new RedisRateLimiter(redis) : new MemoryRateLimiter();

  const llm = new LlmClient(providerSpecs(config), { timeoutMs: config.LLM_TIMEOUT_MS, dailyLimit: config.LLM_DAILY_LIMIT });
  log.info('ai providers', { providers: llm.stats().providers.map((p) => `${p.name}:${p.model}`), enabled: llm.enabled });

  const hub = new Hub({ redis, instanceId, trustProxy: !!config.TRUST_PROXY, maxConnectionsPerIp: config.WS_MAX_PER_IP });
  const push = await PushService.create(repo, config).catch((err) => {
    log.warn('push notifications disabled', { error: (err as Error).message });
    return null;
  });

  const matchConfig = demoMatchConfig(config.OVERS_PER_INNINGS);
  const demo = new MatchService({
    config,
    match: matchConfig,
    repo,
    bus,
    leader: redis ? new RedisLeader(redis, `leader:match:${matchConfig.id}`, instanceId) : new AlwaysLeader(),
    llm,
    summaries: new SummaryService(llm),
    push,
    fanOut: hub,
  });
  const matches = new Map([[demo.id, demo]]);
  hub.setResolver((id) => matches.get(id));
  await demo.init();

  const ctx: AppContext = {
    config,
    repo,
    tokens,
    matches,
    hub,
    llm,
    moderator: new Moderator(llm, config.AI_MODERATION),
    ask: new AskService(llm),
    limiter,
    push,
    instanceId,
    startedAt,
    dbKind: db.kind,
    busKind: bus.kind,
  };

  const app = express();
  app.disable('x-powered-by');
  if (config.TRUST_PROXY) app.set('trust proxy', /^\d+$/.test(config.TRUST_PROXY) ? Number(config.TRUST_PROXY) : config.TRUST_PROXY);
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          'default-src': ["'self'"],
          'script-src': ["'self'"],
          'style-src': ["'self'", "'unsafe-inline'"],
          'img-src': ["'self'", 'data:', 'blob:'],
          'connect-src': ["'self'", 'ws:', 'wss:'],
          'manifest-src': ["'self'"],
          'worker-src': ["'self'"],
          'upgrade-insecure-requests': null,
        },
      },
      crossOriginEmbedderPolicy: false,
    }),
  );
  app.use(compression());

  // Bearer-token API with no cookies, so allowing any origin does not expose credentials.
  app.use('/api', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });
  app.use('/api', express.json({ limit: '16kb' }));

  app.use('/api', systemRoutes(ctx));
  app.use('/api/auth', authRoutes(ctx));
  app.use('/api/matches', matchRoutes(ctx));
  app.use('/api', notFoundHandler);

  // The built web client (single deploy: same origin for the API and the WebSocket).
  const dist = path.resolve(config.WEB_DIST);
  if (existsSync(path.join(dist, 'index.html'))) {
    app.use(
      express.static(dist, {
        index: false,
        setHeaders: (res, file) => {
          if (file.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          else res.setHeader('Cache-Control', 'no-cache');
        },
      }),
    );
    app.get(/^\/(?!api\/|ws).*/, (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(dist, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res.type('text').send('Krikbuzz Live API is running. Build the web client with `npm run build` to serve the UI here.');
    });
  }
  app.use(errorHandler);

  const server = http.createServer(app);
  server.keepAliveTimeout = 65_000; // longer than common load balancer idle timeouts
  hub.attach(server);

  return {
    server,
    ctx,
    async close() {
      await demo.stop();
      await hub.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await bus.close();
      if (limiter instanceof MemoryRateLimiter) limiter.close();
      if (redis) await redis.quit().catch(() => undefined);
      await db.close();
    },
  };
}
