// SQLite-backed Durable Object for one live match room ("demo").
// Exact HTTP + WebSocket contract parity with server/src/routes/*.ts, server/src/live/hub.ts,
// and server/src/db/repo.ts.
import { DurableObject } from 'cloudflare:workers';
import { AskService } from '../../server/src/ai/ask.ts';
import { templateCommentary } from '../../server/src/ai/commentary.ts';
import { Moderator } from '../../server/src/ai/moderation.ts';
import { summaryFacts, SummaryService, templateSummary } from '../../server/src/ai/summary.ts';
import { createRng, type Rng } from '../../server/src/cricket/rng.ts';
import {
  applyDelivery,
  createMatchState,
  currentInnings,
  inningsView,
  nextOpenOver,
  pointsFor,
  predictionWindow,
  replayGame,
} from '../../server/src/cricket/scoring.ts';
import { BallSimulator, newGameSetup } from '../../server/src/cricket/simulator.ts';
import { demoMatchConfig } from '../../server/src/cricket/teams.ts';
import type { Ball, Bucket, GameSetup, MatchConfig, MatchResult, MatchState, OverResult } from '../../server/src/cricket/types.ts';
import { hashPassword, randomSecret, signJwt, verifyJwt, verifyPassword } from './auth.ts';
import { WorkerLlmClient, type LlmEnv } from './llm.ts';

export interface Env extends LlmEnv {
  MATCH_ROOM: DurableObjectNamespace<MatchRoom>;
  JWT_SECRET?: string;
  ADMIN_EMAIL?: string;
  ADMIN_PASSWORD?: string;
  ADMIN_NAME?: string;
  BALL_INTERVAL_MS?: string;
  OVERS_PER_INNINGS?: string;
  AI_COMMENTARY?: string;
  AI_MODERATION?: string;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  role: 'fan' | 'admin';
  created_at: string;
}

interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: 'fan' | 'admin';
}

interface PredictionRow {
  id: number;
  match_id: string;
  game: number;
  innings: number;
  over_no: number;
  user_id: string;
  bucket: Bucket;
  status: 'pending' | 'scored' | 'void';
  points: number | null;
  actual_runs: number | null;
  created_at: string;
  scored_at: string | null;
}

interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  predictions: number;
  scored: number;
  exact: number;
}

const BUCKETS: readonly Bucket[] = ['0-5', '6-10', '11+'];
const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Expose-Headers': 'Retry-After',
};

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function apiError(status: number, code: string, error: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response {
  return json({ error, code, ...extra }, status, headers);
}

function publicUser(u: UserRow): PublicUser {
  return { id: u.id, email: u.email, name: u.name, role: u.role };
}

function mapPrediction(p: PredictionRow) {
  return {
    id: Number(p.id),
    matchId: p.match_id,
    game: Number(p.game),
    innings: Number(p.innings),
    over: Number(p.over_no),
    bucket: p.bucket,
    status: p.status,
    points: p.points === null ? null : Number(p.points),
    actualRuns: p.actual_runs === null ? null : Number(p.actual_runs),
    createdAt: p.created_at,
  };
}

function parseStrictInt(value: unknown): number | null {
  if (typeof value === 'number') return Number.isInteger(value) ? value : null;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isInteger(n) ? n : null;
  }
  return null;
}

export class MatchRoom extends DurableObject<Env> {
  private readonly match: MatchConfig;
  private readonly llm: WorkerLlmClient;
  private readonly moderator: Moderator;
  private readonly ask: AskService;
  private readonly summaries: SummaryService;
  private readonly rng: Rng;
  private readonly simulator: BallSimulator;
  private readonly startedAt = Date.now();
  private state!: MatchState;
  private lastSeq = 0;
  private previousGame: { game: number; visibleUntil: number; result: MatchResult | null } | null = null;
  private intervalMs: number;
  private pausedUntil = 0;
  private jwtSecret = '';
  private ready = false;
  private ballsDelivered = 0;
  private dummyHashPromise: Promise<string> | null = null;
  // Simple per-isolate rate limiter buckets: key -> timestamps[]
  private rateBuckets = new Map<string, number[]>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const overs = Math.min(50, Math.max(1, Number(env.OVERS_PER_INNINGS ?? 20) || 20));
    this.match = demoMatchConfig(overs);
    this.intervalMs = Math.min(3000, Math.max(200, Number(env.BALL_INTERVAL_MS ?? 2500) || 2500));
    this.llm = new WorkerLlmClient(env);
    this.moderator = new Moderator(this.llm.asLlmClient(), env.AI_MODERATION !== 'false');
    this.ask = new AskService(this.llm.asLlmClient());
    this.summaries = new SummaryService(this.llm.asLlmClient());
    this.rng = createRng(Date.now() ^ Math.floor(Math.random() * 1e9));
    this.simulator = new BallSimulator(this.match, this.rng);

    ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
      this.jwtSecret = env.JWT_SECRET?.trim() || this.getOrCreateSetting('jwt_secret', () => randomSecret(36));
      if (env.ADMIN_EMAIL?.trim() && env.ADMIN_PASSWORD) {
        await this.ensureAdmin(env.ADMIN_EMAIL.trim().toLowerCase(), env.ADMIN_PASSWORD, env.ADMIN_NAME?.trim() || 'Match Admin');
      }
      this.loadState();
      this.ready = true;
      const existingAlarm = await ctx.storage.getAlarm();
      if (existingAlarm === null) {
        await ctx.storage.setAlarm(Date.now() + 500);
      }
    });
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  private tableHasColumn(table: string, col: string): boolean {
    const rows = this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray();
    return rows.some((r) => r.name === col);
  }

  private tableColumnType(table: string, col: string): string | null {
    const rows = this.sql.exec<{ name: string; type: string }>(`PRAGMA table_info(${table})`).toArray();
    const match = rows.find((r) => r.name === col);
    return match ? match.type.toUpperCase() : null;
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'fan',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS games (
        game INTEGER PRIMARY KEY,
        setup_json TEXT NOT NULL,
        result_json TEXT,
        completed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS balls (
        seq INTEGER PRIMARY KEY,
        game INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_balls_game_seq ON balls (game, seq);
      CREATE TABLE IF NOT EXISTS summaries (
        game INTEGER NOT NULL,
        innings INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (game, innings)
      );
    `);

    // Migrate v1 predictions table (TEXT id / over_num / outcome) -> v2 (INTEGER id / over_no / status) matching server/ contract.
    if (this.tableHasColumn('predictions', 'outcome') || this.tableHasColumn('predictions', 'over_num')) {
      this.sql.exec(`
        CREATE TABLE predictions_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          match_id TEXT NOT NULL,
          game INTEGER NOT NULL,
          innings INTEGER NOT NULL,
          over_no INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          bucket TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          points INTEGER,
          actual_runs INTEGER,
          created_at TEXT NOT NULL,
          scored_at TEXT,
          UNIQUE(match_id, game, innings, over_no, user_id)
        );
        INSERT INTO predictions_v2 (match_id, game, innings, over_no, user_id, bucket, status, points, actual_runs, created_at, scored_at)
        SELECT match_id, game, innings, over_num, user_id, bucket,
               CASE WHEN outcome = 'void' THEN 'void' WHEN outcome = 'pending' THEN 'pending' ELSE 'scored' END,
               points, actual_runs, created_at, scored_at
        FROM predictions;
        DROP TABLE predictions;
        ALTER TABLE predictions_v2 RENAME TO predictions;
      `);
    } else {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS predictions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          match_id TEXT NOT NULL,
          game INTEGER NOT NULL,
          innings INTEGER NOT NULL,
          over_no INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          bucket TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          points INTEGER,
          actual_runs INTEGER,
          created_at TEXT NOT NULL,
          scored_at TEXT,
          UNIQUE(match_id, game, innings, over_no, user_id)
        );
      `);
    }

    // Migrate v1 chat_messages table (TEXT UUID id) -> v2 (INTEGER AUTOINCREMENT id) matching server/ and web/ contract.
    const chatIdType = this.tableColumnType('chat_messages', 'id');
    if (chatIdType !== null && chatIdType !== 'INTEGER') {
      this.sql.exec(`
        CREATE TABLE chat_messages_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          match_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          user_name TEXT NOT NULL,
          text TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'visible',
          created_at TEXT NOT NULL
        );
        INSERT INTO chat_messages_v2 (match_id, user_id, user_name, text, status, created_at)
        SELECT match_id, user_id, user_name, text, status, created_at
        FROM chat_messages
        ORDER BY created_at ASC;
        DROP TABLE chat_messages;
        ALTER TABLE chat_messages_v2 RENAME TO chat_messages;
      `);
    } else {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS chat_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          match_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          user_name TEXT NOT NULL,
          text TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'visible',
          created_at TEXT NOT NULL
        );
      `);
    }
  }

  private getSetting(key: string): string | null {
    const row = this.sql.exec<{ value: string }>('SELECT value FROM settings WHERE key = ?', key).toArray()[0];
    return row ? row.value : null;
  }

  private setSetting(key: string, value: string): void {
    this.sql.exec('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }

  private getOrCreateSetting(key: string, create: () => string): string {
    const existing = this.getSetting(key);
    if (existing) return existing;
    const val = create();
    this.setSetting(key, val);
    return val;
  }

  private dummyHash(): Promise<string> {
    this.dummyHashPromise ??= hashPassword('not-a-real-password-placeholder');
    return this.dummyHashPromise;
  }

  private async ensureAdmin(email: string, password: string, name: string): Promise<void> {
    const hash = await hashPassword(password);
    const existing = this.sql.exec<UserRow>('SELECT * FROM users WHERE email = ?', email).toArray()[0];
    if (existing) {
      this.sql.exec("UPDATE users SET role = 'admin', password_hash = ? WHERE id = ?", hash, existing.id);
      return;
    }
    const id = `admin-${crypto.randomUUID().slice(0, 8)}`;
    this.sql.exec(
      'INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      email,
      name,
      hash,
      'admin',
      new Date().toISOString(),
    );
  }

  private loadState(): void {
    const savedInterval = Number(this.getSetting('interval_ms'));
    if (Number.isFinite(savedInterval) && savedInterval >= 200 && savedInterval <= 3000) this.intervalMs = savedInterval;
    const savedPaused = Number(this.getSetting('paused_until'));
    if (Number.isFinite(savedPaused)) this.pausedUntil = savedPaused;

    const maxSeqRow = this.sql.exec<{ s: number | null }>('SELECT MAX(seq) AS s FROM balls').toArray()[0];
    this.lastSeq = Number(maxSeqRow?.s ?? 0);

    let currentGame = Number(this.getSetting('current_game') ?? 0);
    if (currentGame < 1) {
      currentGame = 1;
      const setup = newGameSetup(this.match, 1, this.rng);
      this.sql.exec('INSERT OR IGNORE INTO games (game, setup_json) VALUES (?, ?)', 1, JSON.stringify(setup));
      this.setSetting('current_game', '1');
    }

    const gameRow = this.sql.exec<{ setup_json: string }>('SELECT setup_json FROM games WHERE game = ?', currentGame).toArray()[0];
    const setup: GameSetup = gameRow ? JSON.parse(gameRow.setup_json) : newGameSetup(this.match, currentGame, this.rng);
    if (!gameRow) this.sql.exec('INSERT INTO games (game, setup_json) VALUES (?, ?)', currentGame, JSON.stringify(setup));

    const ballRows = this.sql
      .exec<{ payload_json: string }>('SELECT payload_json FROM balls WHERE game = ? ORDER BY seq ASC', currentGame)
      .toArray();
    const balls: Ball[] = ballRows.map((r) => JSON.parse(r.payload_json) as Ball);
    try {
      this.state = replayGame(this.match, setup, balls);
    } catch {
      currentGame += 1;
      const fresh = newGameSetup(this.match, currentGame, this.rng);
      this.sql.exec('INSERT INTO games (game, setup_json) VALUES (?, ?)', currentGame, JSON.stringify(fresh));
      this.setSetting('current_game', String(currentGame));
      this.state = createMatchState(this.match, fresh, this.lastSeq);
    }
    this.state.lastSeq = this.lastSeq;

    if (currentGame > 1) {
      const prev = this.sql
        .exec<{ result_json: string | null; completed_at: number | null }>('SELECT result_json, completed_at FROM games WHERE game = ?', currentGame - 1)
        .toArray()[0];
      if (prev?.completed_at) {
        this.previousGame = {
          game: currentGame - 1,
          visibleUntil: Number(prev.completed_at) + 120_000,
          result: prev.result_json ? (JSON.parse(prev.result_json) as MatchResult) : null,
        };
      }
    }
  }

  // ---------------------------------------------------------------- rate limiting

  private reserveRate(key: string, max: number, windowMs: number): { ok: true; release: () => void } | { ok: false; retryAfterSec: number } {
    const now = Date.now();
    const cutoff = now - windowMs;
    const list = (this.rateBuckets.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length >= max) {
      this.rateBuckets.set(key, list);
      const retryMs = Math.max(1000, list[0]! + windowMs - now);
      return { ok: false, retryAfterSec: Math.ceil(retryMs / 1000) };
    }
    list.push(now);
    this.rateBuckets.set(key, list);
    return {
      ok: true,
      release: () => {
        const cur = this.rateBuckets.get(key);
        if (!cur) return;
        const idx = cur.indexOf(now);
        if (idx >= 0) cur.splice(idx, 1);
      },
    };
  }

  // ---------------------------------------------------------------- WebSocket fan-out

  private viewers(): number {
    return this.ctx.getWebSockets().length;
  }

  private broadcast(payload: unknown, isBall = false): void {
    const raw = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(raw);
        if (isBall) this.ballsDelivered += 1;
      } catch {
        try {
          ws.close(1011, 'send failed');
        } catch {
          /* ignore */
        }
      }
    }
  }

  private broadcastPresence(): void {
    this.broadcast({ type: 'presence', watching: this.viewers() });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    if (message.includes('"ping"')) {
      ws.send('{"type":"pong"}');
    }
  }

  async webSocketClose(): Promise<void> {
    this.broadcastPresence();
  }

  async webSocketError(): Promise<void> {
    this.broadcastPresence();
  }

  // ---------------------------------------------------------------- Alarm simulator

  async alarm(): Promise<void> {
    try {
      if (Date.now() >= this.pausedUntil) {
        await this.produceBall();
      }
    } catch (err) {
      console.error('alarm ball error', err);
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + this.intervalMs);
    }
  }

  private async produceBall(): Promise<Ball> {
    if (this.state.status === 'complete') {
      await this.startNewGame(null);
    }
    const draft = structuredClone(this.state);
    const delivery = this.simulator.next(draft);
    const d = applyDelivery(this.match, draft, delivery);
    const seq = this.lastSeq + 1;
    draft.lastSeq = seq;

    const ball: Ball = {
      ...delivery,
      type: 'ball',
      matchId: this.match.id,
      seq,
      game: d.game,
      innings: d.innings,
      over: d.over,
      ball: d.ball,
      label: d.label,
      isLegal: d.isLegal,
      isWicket: d.isWicket,
      runs: d.runs,
      event: d.event,
      battingTeam: d.battingTeam,
      bowlingTeam: d.bowlingTeam,
      score: d.score,
      overComplete: d.overComplete,
      inningsComplete: d.inningsComplete,
      matchComplete: d.matchComplete,
      symbol: d.symbol,
      next: nextOpenOver(this.match, draft),
      commentary: '',
      commentarySource: 'template',
      ts: Date.now(),
    };
    ball.commentary = templateCommentary(ball);

    this.sql.exec('INSERT INTO balls (seq, game, payload_json, ts) VALUES (?, ?, ?, ?)', seq, ball.game, JSON.stringify(ball), ball.ts);
    this.state = draft;
    this.lastSeq = seq;
    this.broadcast(ball, true);

    if (d.result.overEnded) this.scoreOver(d.result.overEnded);
    if (d.result.inningsEnded) {
      this.voidPending(ball.game, d.result.inningsEnded);
      const snapshotAfter = structuredClone(draft);
      this.ctx.waitUntil(this.saveInningsSummary(ball.game, d.result.inningsEnded, snapshotAfter));
    }
    if (d.matchComplete) {
      await this.startNewGame(draft);
    }
    return ball;
  }

  private scoreOver(o: OverResult): void {
    const pending = this.sql
      .exec<PredictionRow>(
        "SELECT * FROM predictions WHERE match_id = ? AND game = ? AND innings = ? AND over_no = ? AND status = 'pending'",
        this.match.id,
        o.game,
        o.innings,
        o.over,
      )
      .toArray();
    const now = new Date().toISOString();
    for (const p of pending) {
      const points = pointsFor(p.bucket, o.bucket);
      this.sql.exec(
        "UPDATE predictions SET status = 'scored', points = ?, actual_runs = ?, scored_at = ? WHERE id = ?",
        points,
        o.runs,
        now,
        p.id,
      );
    }
    this.broadcast({
      type: 'over',
      game: o.game,
      innings: o.innings,
      over: o.over,
      runs: o.runs,
      bucket: o.bucket,
      complete: o.complete,
      predictionsScored: pending.length,
    });
    if (pending.length > 0) {
      this.broadcast({ type: 'leaderboard', top: this.getLeaderboard(10) });
    }
  }

  private voidPending(game: number, innings?: number): void {
    const now = new Date().toISOString();
    if (innings !== undefined) {
      this.sql.exec(
        "UPDATE predictions SET status = 'void', points = 0, scored_at = ? WHERE match_id = ? AND game = ? AND innings = ? AND status = 'pending'",
        now,
        this.match.id,
        game,
        innings,
      );
    } else {
      this.sql.exec(
        "UPDATE predictions SET status = 'void', points = 0, scored_at = ? WHERE match_id = ? AND game <= ? AND status = 'pending'",
        now,
        this.match.id,
        game,
      );
    }
  }

  private async saveInningsSummary(game: number, innings: 1 | 2, state: MatchState): Promise<void> {
    try {
      const watched = this.viewers() > 0 || this.env.AI_COMMENTARY === 'always';
      const summary = watched
        ? await this.summaries.summarize(this.match, state, innings)
        : templateSummary(summaryFacts(this.match, state, innings));
      const createdAt = new Date().toISOString();
      const payload = { matchId: this.match.id, game, innings, ...summary, createdAt };
      this.sql.exec(
        'INSERT OR REPLACE INTO summaries (game, innings, payload_json, created_at) VALUES (?, ?, ?, ?)',
        game,
        innings,
        JSON.stringify(payload),
        createdAt,
      );
      this.broadcast({ type: 'summary', ...payload });
    } catch {
      /* ignore summary failure */
    }
  }

  private async startNewGame(finished: MatchState | null): Promise<void> {
    const prev = finished ?? this.state;
    const result = prev.result ?? { winner: null, text: 'Game restarted by the match admin' };
    const now = Date.now();
    this.sql.exec('UPDATE games SET result_json = ?, completed_at = ? WHERE game = ?', JSON.stringify(result), now, prev.game);
    this.voidPending(prev.game);

    const nextGame = prev.game + 1;
    const setup = newGameSetup(this.match, nextGame, this.rng);
    this.sql.exec('INSERT OR REPLACE INTO games (game, setup_json) VALUES (?, ?)', nextGame, JSON.stringify(setup));
    this.setSetting('current_game', String(nextGame));

    this.previousGame = { game: prev.game, visibleUntil: now + 120_000, result };
    this.state = createMatchState(this.match, setup, this.lastSeq);
    this.broadcast({ type: 'game', game: nextGame, toss: setup.toss, battingFirst: setup.battingFirst, previousResult: result });

    // Keep storage bounded (latest 3 games and 1000 chat messages).
    const minGame = nextGame - 2;
    if (minGame > 1) {
      this.sql.exec('DELETE FROM balls WHERE game < ?', minGame);
      this.sql.exec('DELETE FROM games WHERE game < ?', minGame);
      this.sql.exec('DELETE FROM summaries WHERE game < ?', minGame);
    }
    this.sql.exec('DELETE FROM chat_messages WHERE id NOT IN (SELECT id FROM chat_messages ORDER BY id DESC LIMIT 1000)');
  }

  // ---------------------------------------------------------------- read helpers

  private ballsSince(since: number, limit?: number): Ball[] {
    const minGame = this.previousGame && this.previousGame.visibleUntil > Date.now() ? this.previousGame.game : this.state.game;
    const rows =
      limit !== undefined && Number.isInteger(limit) && limit > 0
        ? this.sql.exec<{ payload_json: string }>('SELECT payload_json FROM balls WHERE game >= ? AND seq > ? ORDER BY seq ASC LIMIT ?', minGame, since, limit).toArray()
        : this.sql.exec<{ payload_json: string }>('SELECT payload_json FROM balls WHERE game >= ? AND seq > ? ORDER BY seq ASC', minGame, since).toArray();
    return rows.map((r) => JSON.parse(r.payload_json) as Ball);
  }

  private lastBallTs(): number | null {
    const row = this.sql.exec<{ ts: number }>('SELECT ts FROM balls ORDER BY seq DESC LIMIT 1').toArray()[0];
    return row ? Number(row.ts) : null;
  }

  private summaryCard() {
    const inn = currentInnings(this.state);
    return {
      id: this.match.id,
      title: this.match.title,
      venue: this.match.venue,
      format: this.match.format,
      status: 'live' as const,
      simulated: this.match.simulated,
      game: this.state.game,
      teams: this.match.teams.map((t) => ({ code: t.code, name: t.name, color: t.color })),
      score: {
        battingTeam: inn.battingTeam,
        runs: inn.runs,
        wickets: inn.wickets,
        overs: inningsView(this.match, inn).overs,
        target: inn.target,
      },
      lastSeq: this.lastSeq,
      lastBallAt: this.lastBallTs(),
      viewers: this.viewers(),
    };
  }

  private snapshot() {
    return {
      match: {
        ...this.summaryCard(),
        oversPerInnings: this.match.oversPerInnings,
        teams: this.match.teams.map((t) => ({ code: t.code, name: t.name, color: t.color, players: t.players.map((p) => p.name) })),
      },
      game: this.state.game,
      status: this.state.status,
      toss: this.state.setup.toss,
      result: this.state.result,
      innings: this.state.innings.map((i) => inningsView(this.match, i)),
      next: nextOpenOver(this.match, this.state),
      lastSeq: this.lastSeq,
      previousGame: this.previousGame ? { game: this.previousGame.game, result: this.previousGame.result } : null,
      intervalMs: this.intervalMs,
    };
  }

  private getLeaderboard(limit = 100): LeaderboardEntry[] {
    const rows = this.sql
      .exec<{
        user_id: string;
        name: string;
        points: number;
        predictions: number;
        scored: number;
        exact: number;
        first_at: string;
      }>(
        `SELECT p.user_id, u.name,
                COALESCE(SUM(p.points), 0) AS points,
                COUNT(*) AS predictions,
                COUNT(CASE WHEN p.status = 'scored' THEN 1 END) AS scored,
                COUNT(CASE WHEN p.points = 10 THEN 1 END) AS exact,
                MIN(p.created_at) AS first_at
         FROM predictions p
         JOIN users u ON u.id = p.user_id
         WHERE p.match_id = ?
         GROUP BY p.user_id, u.name
         ORDER BY points DESC, exact DESC, first_at ASC
         LIMIT ?`,
        this.match.id,
        limit,
      )
      .toArray();
    let rank = 0;
    let prevPts: number | null = null;
    return rows.map((r, i) => {
      const pts = Number(r.points);
      if (prevPts === null || pts < prevPts) {
        rank = i + 1;
        prevPts = pts;
      }
      return {
        rank,
        userId: r.user_id,
        name: r.name,
        points: pts,
        predictions: Number(r.predictions),
        scored: Number(r.scored),
        exact: Number(r.exact),
      };
    });
  }

  private getStanding(userId: string): LeaderboardEntry | null {
    const all = this.getLeaderboard(10000);
    return all.find((r) => r.userId === userId) ?? null;
  }

  private async authenticate(req: Request): Promise<PublicUser | null> {
    const header = req.headers.get('authorization');
    if (!header?.startsWith('Bearer ')) return null;
    const token = header.slice(7).trim();
    const payload = await verifyJwt(token, this.jwtSecret);
    if (!payload) return null;
    const row = this.sql.exec<UserRow>('SELECT * FROM users WHERE id = ?', payload.sub).toArray()[0];
    return row ? publicUser(row) : null;
  }

  private async readJson(req: Request): Promise<Record<string, unknown> | null> {
    try {
      const body = await req.json();
      return body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  private clientIp(req: Request): string {
    return req.headers.get('cf-connecting-ip') || 'unknown';
  }

  private simulatorStatus() {
    return {
      running: true,
      intervalMs: this.intervalMs,
      pausedUntil: this.pausedUntil > Date.now() ? new Date(this.pausedUntil).toISOString() : null,
      game: this.state.game,
      lastSeq: this.lastSeq,
    };
  }

  // ---------------------------------------------------------------- HTTP router inside DO

  async fetch(req: Request): Promise<Response> {
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(req.url);
    const path = url.pathname;

    // WebSocket upgrade: /ws?matchId=demo&since=<seq>
    if (path === '/ws' && req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      const matchId = url.searchParams.get('matchId') ?? '';
      if (matchId !== this.match.id) {
        server.accept();
        this.ctx.waitUntil(
          new Promise<void>((resolve) => {
            setTimeout(() => {
              try {
                server.close(4404, 'Unknown matchId');
              } catch {
                /* ignore */
              }
              resolve();
            }, 0);
          }),
        );
        return new Response(null, { status: 101, webSocket: client });
      }
      const sinceRaw = url.searchParams.get('since');
      let parsedSince: number | null = null;
      if (sinceRaw !== null && sinceRaw !== '') {
        const since = /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : -1;
        if (!Number.isInteger(since) || since < 0) {
          server.accept();
          this.ctx.waitUntil(
            new Promise<void>((resolve) => {
              setTimeout(() => {
                try {
                  server.close(4400, 'since must be a non-negative integer');
                } catch {
                  /* ignore */
                }
                resolve();
              }, 0);
            }),
          );
          return new Response(null, { status: 101, webSocket: client });
        }
        parsedSince = since;
      }
      this.ctx.acceptWebSocket(server);
      if (parsedSince !== null) {
        if (parsedSince > this.lastSeq) {
          server.send(JSON.stringify({ type: 'reset', latestSeq: this.lastSeq, game: this.state.game }));
        } else {
          for (const b of this.ballsSince(parsedSince)) {
            server.send(JSON.stringify(b));
            this.ballsDelivered += 1;
          }
        }
      }
      this.broadcastPresence();
      return new Response(null, { status: 101, webSocket: client });
    }

    if (path === '/api/health' && req.method === 'GET') {
      return json({ status: 'ok' });
    }

    if (path === '/api/status' && req.method === 'GET') {
      const viewers = this.viewers();
      return json({
        status: 'ok',
        instance: 'cloudflare-durable-object',
        uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
        storage: 'durable-object-sqlite',
        bus: 'durable-object-single-writer',
        realtime: { connections: viewers, rooms: { [this.match.id]: viewers }, ballsDelivered: this.ballsDelivered },
        simulator: { [this.match.id]: this.simulatorStatus() },
        ai: this.llm.stats(),
        push: null,
        ready: this.ready,
      });
    }

    // ---- Auth ----
    if (path === '/api/auth/signup' && req.method === 'POST') {
      const slot = this.reserveRate(`signup:${this.clientIp(req)}`, 200, 10 * 60_000);
      if (!slot.ok) return apiError(429, 'RATE_LIMITED', 'Too many sign-ups from this network, try again later', {}, { 'Retry-After': String(slot.retryAfterSec) });
      const body = await this.readJson(req);
      const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
      const password = typeof body?.password === 'string' ? body.password : '';
      const name = typeof body?.name === 'string' ? body.name.trim() : '';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return apiError(400, 'VALIDATION_ERROR', 'Enter a valid email address');
      if (password.length < 8 || password.length > 128) return apiError(400, 'VALIDATION_ERROR', 'Password must be at least 8 characters');
      if (!name || name.length > 40 || !/^[^\p{Cc}<>]+$/u.test(name)) return apiError(400, 'VALIDATION_ERROR', 'Name contains characters that are not allowed');
      const existing = this.sql.exec<{ id: string }>('SELECT id FROM users WHERE email = ?', email).toArray()[0];
      if (existing) return apiError(409, 'EMAIL_TAKEN', 'An account with that email already exists');
      const id = crypto.randomUUID();
      const hash = await hashPassword(password);
      this.sql.exec(
        'INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        id,
        email,
        name,
        hash,
        'fan', // roles are never taken from the request
        new Date().toISOString(),
      );
      const user: PublicUser = { id, email, name, role: 'fan' };
      const token = await signJwt({ sub: id, role: 'fan', name }, this.jwtSecret);
      return json({ token, user }, 201);
    }

    if (path === '/api/auth/login' && req.method === 'POST') {
      const body = await this.readJson(req);
      const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
      const password = typeof body?.password === 'string' ? body.password : '';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 1 || password.length > 128) {
        return apiError(400, 'VALIDATION_ERROR', 'Enter a valid email address and password');
      }
      const slot = this.reserveRate(`login:${email}:${this.clientIp(req)}`, 10, 15 * 60_000);
      if (!slot.ok) return apiError(429, 'RATE_LIMITED', 'Too many failed attempts, try again later', {}, { 'Retry-After': String(slot.retryAfterSec) });
      const row = this.sql.exec<UserRow>('SELECT * FROM users WHERE email = ?', email).toArray()[0];
      const ok = await verifyPassword(password, row?.password_hash ?? (await this.dummyHash()));
      if (!row || !ok) return apiError(401, 'UNAUTHORIZED', 'Invalid email or password');
      slot.release();
      const user = publicUser(row);
      const token = await signJwt({ sub: user.id, role: user.role, name: user.name }, this.jwtSecret);
      return json({ token, user });
    }

    if (path === '/api/auth/me' && req.method === 'GET') {
      const user = await this.authenticate(req);
      if (!user) return apiError(401, 'UNAUTHORIZED', 'Authentication required');
      return json({ user });
    }

    // ---- Push (not configured on Worker deployment) ----
    if (path === '/api/push/public-key' || path === '/api/push/subscribe' || path === '/api/push/unsubscribe') {
      return apiError(404, 'NOT_FOUND', 'Push notifications are not configured');
    }

    // ---- Matches ----
    if (path === '/api/matches' && req.method === 'GET') {
      return json({ matches: [this.summaryCard()] });
    }

    const matchPrefix = `/api/matches/${this.match.id}`;
    if (path.startsWith('/api/matches/') && !path.startsWith(matchPrefix)) {
      return apiError(404, 'NOT_FOUND', 'Match not found');
    }

    if (path === matchPrefix && req.method === 'GET') {
      return json(this.snapshot());
    }

    if (path === `${matchPrefix}/balls` && req.method === 'GET') {
      const sinceRaw = url.searchParams.get('since');
      let since = 0;
      if (sinceRaw !== null && sinceRaw !== '') {
        if (!/^\d+$/.test(sinceRaw)) return apiError(400, 'VALIDATION_ERROR', 'since must be a non-negative integer');
        since = Number(sinceRaw);
      }
      const limitRaw = url.searchParams.get('limit');
      const limit = limitRaw === null ? undefined : Number(limitRaw);
      return json({ balls: this.ballsSince(since, limit), latestSeq: this.lastSeq, game: this.state.game });
    }

    if (path === `${matchPrefix}/predictions` && req.method === 'POST') {
      const user = await this.authenticate(req);
      if (!user) return apiError(401, 'UNAUTHORIZED', 'Authentication required');
      const body = await this.readJson(req);
      const innings = parseStrictInt(body?.innings);
      const over = parseStrictInt(body?.over);
      const bucket = typeof body?.bucket === 'string' ? (body.bucket.trim() as Bucket) : ('' as Bucket);
      if (innings === null || over === null || !BUCKETS.includes(bucket)) {
        return apiError(400, 'VALIDATION_ERROR', 'bucket must be "0-5", "6-10" or "11+"');
      }
      const win = predictionWindow(this.match, this.state, innings, over);
      if (win === 'invalid') {
        return apiError(400, 'VALIDATION_ERROR', `Over must be 0-${this.match.oversPerInnings - 1} (0-based) and innings 1 or 2`, { next: nextOpenOver(this.match, this.state) });
      }
      if (win === 'locked') {
        return apiError(409, 'PREDICTION_LOCKED', 'Predictions for that over are locked: it has already started or will not be bowled', {
          next: nextOpenOver(this.match, this.state),
        });
      }
      const dup = this.sql
        .exec<PredictionRow>(
          'SELECT * FROM predictions WHERE match_id = ? AND game = ? AND innings = ? AND over_no = ? AND user_id = ?',
          this.match.id,
          this.state.game,
          innings,
          over,
          user.id,
        )
        .toArray()[0];
      if (dup) return apiError(409, 'ALREADY_PREDICTED', 'You have already predicted this over', { prediction: mapPrediction(dup) });
      const now = new Date().toISOString();
      const inserted = this.sql
        .exec<PredictionRow>(
          `INSERT INTO predictions (match_id, game, innings, over_no, user_id, bucket, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
           RETURNING *`,
          this.match.id,
          this.state.game,
          innings,
          over,
          user.id,
          bucket,
          now,
        )
        .toArray()[0]!;
      return json({ prediction: mapPrediction(inserted) }, 201);
    }

    if (path === `${matchPrefix}/predictions` && req.method === 'GET') {
      const user = await this.authenticate(req);
      if (!user) return apiError(401, 'UNAUTHORIZED', 'Authentication required');
      const rows = this.sql
        .exec<PredictionRow>(
          'SELECT * FROM predictions WHERE match_id = ? AND user_id = ? AND game = ? ORDER BY innings DESC, over_no DESC LIMIT 60',
          this.match.id,
          user.id,
          this.state.game,
        )
        .toArray();
      return json({
        predictions: rows.map(mapPrediction),
        standing: this.getStanding(user.id),
        next: nextOpenOver(this.match, this.state),
        game: this.state.game,
      });
    }

    if (path === `${matchPrefix}/leaderboard` && req.method === 'GET') {
      const user = await this.authenticate(req);
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
      return json({ leaderboard: this.getLeaderboard(limit), me: user ? this.getStanding(user.id) : null });
    }

    if (path === `${matchPrefix}/chat` && req.method === 'GET') {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      const rows = this.sql
        .exec<{ id: number; match_id: string; user_id: string; user_name: string; text: string; created_at: string }>(
          "SELECT id, match_id, user_id, user_name, text, created_at FROM chat_messages WHERE match_id = ? AND status = 'visible' ORDER BY id DESC LIMIT ?",
          this.match.id,
          limit,
        )
        .toArray()
        .reverse();
      return json({
        messages: rows.map((r) => ({
          id: Number(r.id),
          matchId: r.match_id,
          text: r.text,
          createdAt: r.created_at,
          user: { id: r.user_id, name: r.user_name },
        })),
      });
    }

    if (path === `${matchPrefix}/chat` && req.method === 'POST') {
      const user = await this.authenticate(req);
      if (!user) return apiError(401, 'UNAUTHORIZED', 'Authentication required');
      const body = await this.readJson(req);
      const text = typeof body?.text === 'string' ? body.text.replace(/\p{Cc}/gu, ' ').trim() : '';
      if (!text) return apiError(400, 'VALIDATION_ERROR', 'Message is empty');
      if (text.length > 280) return apiError(400, 'VALIDATION_ERROR', 'Messages are limited to 280 characters');

      const flood = this.reserveRate(`chat-flood:${user.id}`, 20, 10_000);
      if (!flood.ok) return apiError(429, 'RATE_LIMITED', 'You are sending messages too fast', {}, { 'Retry-After': String(flood.retryAfterSec) });

      const quick = this.moderator.quick(text);
      if (quick) {
        return apiError(422, 'MODERATION_BLOCKED', 'Message blocked: please keep the chat respectful', {
          category: quick.category,
          reason: quick.reason,
        });
      }

      const slot = this.reserveRate(`chat:${this.match.id}:${user.id}`, 5, 10_000);
      if (!slot.ok) {
        return apiError(429, 'RATE_LIMITED', `Slow down: 5 messages per 10 seconds. Try again in ${slot.retryAfterSec}s`, {}, { 'Retry-After': String(slot.retryAfterSec) });
      }

      const verdict = await this.moderator.check(text);
      if (!verdict.allowed) {
        slot.release();
        return apiError(422, 'MODERATION_BLOCKED', 'Message blocked: please keep the chat respectful', {
          category: verdict.category,
          reason: verdict.reason,
        });
      }

      const createdAt = new Date().toISOString();
      const inserted = this.sql
        .exec<{ id: number }>(
          "INSERT INTO chat_messages (match_id, user_id, user_name, text, status, created_at) VALUES (?, ?, ?, ?, 'visible', ?) RETURNING id",
          this.match.id,
          user.id,
          user.name,
          text,
          createdAt,
        )
        .toArray()[0]!;
      const message = { id: Number(inserted.id), matchId: this.match.id, text, createdAt, user: { id: user.id, name: user.name } };
      this.broadcast({ type: 'chat', message });
      return json({ message, moderation: { layer: verdict.layer } }, 201);
    }

    if (path === `${matchPrefix}/ask` && req.method === 'POST') {
      const user = await this.authenticate(req);
      const body = await this.readJson(req);
      const question = typeof body?.question === 'string' ? body.question.trim() : '';
      if (question.length < 2 || question.length > 300) {
        return apiError(400, 'VALIDATION_ERROR', 'Ask a question');
      }
      const who = user ? `user:${user.id}` : `ip:${this.clientIp(req)}`;
      const slot = this.reserveRate(`ask:${who}`, 30, 60_000);
      if (!slot.ok) return apiError(429, 'RATE_LIMITED', 'Too many questions, try again shortly', {}, { 'Retry-After': String(slot.retryAfterSec) });
      const result = await this.ask.answer(this.match, this.state, question);
      return json({ ...result, question, game: this.state.game, asOfSeq: this.lastSeq });
    }

    if (path === `${matchPrefix}/summaries` && req.method === 'GET') {
      const minGame = Math.max(1, this.state.game - 1);
      const rows = this.sql
        .exec<{ payload_json: string; created_at: string }>('SELECT payload_json, created_at FROM summaries WHERE game >= ? ORDER BY game DESC, innings DESC', minGame)
        .toArray();
      return json({
        summaries: rows.map((r) => {
          const parsed = JSON.parse(r.payload_json) as Record<string, unknown>;
          return { matchId: this.match.id, createdAt: r.created_at, ...parsed };
        }),
      });
    }

    if (path === `${matchPrefix}/simulate` && req.method === 'POST') {
      const user = await this.authenticate(req);
      if (!user) return apiError(401, 'UNAUTHORIZED', 'Authentication required');
      if (user.role !== 'admin') return apiError(403, 'FORBIDDEN', 'Admin role required');
      const body = await this.readJson(req);
      const action = typeof body?.action === 'string' ? body.action : 'step';
      if (action === 'status') {
        return json({ ok: true, executed: true, status: this.simulatorStatus() });
      }
      if (action === 'step') {
        const count = Math.min(60, Math.max(1, parseStrictInt(body?.balls) ?? 1));
        const balls: Ball[] = [];
        for (let i = 0; i < count; i++) balls.push(await this.produceBall());
        await this.ctx.storage.setAlarm(Date.now() + this.intervalMs);
        return json({ ok: true, action, executed: true, balls, status: this.simulatorStatus() });
      }
      if (action === 'speed') {
        const ms = parseStrictInt(body?.intervalMs);
        if (ms === null || ms < 200 || ms > 3000) return apiError(400, 'VALIDATION_ERROR', 'intervalMs (200-3000) is required for action "speed"');
        this.intervalMs = ms;
        this.setSetting('interval_ms', String(ms));
        await this.ctx.storage.setAlarm(Date.now() + ms);
        return json({ ok: true, action, executed: true, status: this.simulatorStatus() });
      }
      if (action === 'pause' || action === 'stop') {
        const seconds = Math.min(60, Math.max(1, parseStrictInt(body?.seconds) ?? 30));
        this.pausedUntil = Date.now() + seconds * 1000;
        this.setSetting('paused_until', String(this.pausedUntil));
        return json({ ok: true, action: 'pause', executed: true, status: this.simulatorStatus() });
      }
      if (action === 'resume' || action === 'start') {
        this.pausedUntil = 0;
        this.setSetting('paused_until', '0');
        await this.ctx.storage.setAlarm(Date.now() + 200);
        return json({ ok: true, action: 'resume', executed: true, status: this.simulatorStatus() });
      }
      if (action === 'new-game') {
        if (this.state.status !== 'complete') this.state.result = { winner: null, text: 'Game restarted by the match admin' };
        await this.startNewGame(this.state);
        return json({ ok: true, action, executed: true, status: this.simulatorStatus() });
      }
      return apiError(400, 'VALIDATION_ERROR', `Unknown action "${action}"`);
    }

    return apiError(404, 'NOT_FOUND', 'Route not found');
  }
}
