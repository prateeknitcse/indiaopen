// All SQL lives here. Every query is parameterised; nothing user-supplied is ever concatenated.
import { BUCKETS, pointsFor } from '../cricket/scoring.js';
import type { Ball, Bucket, GameSetup, MatchConfig, MatchResult } from '../cricket/types.js';
import type { Db } from './db.js';

export type Role = 'fan' | 'admin';

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  role: Role;
  createdAt: Date;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

export interface ChatMessage {
  id: number;
  matchId: string;
  text: string;
  createdAt: string;
  user: { id: string; name: string };
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  predictions: number;
  scored: number;
  exact: number;
}

export interface PredictionRecord {
  id: number;
  matchId: string;
  game: number;
  innings: number;
  over: number;
  bucket: Bucket;
  status: 'pending' | 'scored' | 'void';
  points: number | null;
  actualRuns: number | null;
  createdAt: string;
}

export interface InningsSummary {
  matchId: string;
  game: number;
  innings: number;
  summary: string;
  highlights: string[];
  source: 'ai' | 'template';
  createdAt: string;
}

export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

type UserRow = { id: string; email: string; name: string; password_hash: string; role: Role; created_at: Date };

const toUser = (r: UserRow): UserRecord => ({
  id: r.id,
  email: r.email,
  name: r.name,
  passwordHash: r.password_hash,
  role: r.role,
  createdAt: r.created_at,
});

export function publicUser(u: UserRecord): PublicUser {
  return { id: u.id, email: u.email, name: u.name, role: u.role };
}

const iso = (d: Date | string) => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());

export class Repo {
  constructor(readonly db: Db) {}

  // ---------- users ----------
  async createUser(u: { id: string; email: string; name: string; passwordHash: string; role: Role }): Promise<UserRecord | null> {
    const { rows } = await this.db.query<UserRow>(
      `INSERT INTO users (id, email, name, password_hash, role) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email) DO NOTHING RETURNING *`,
      [u.id, u.email, u.name, u.passwordHash, u.role],
    );
    return rows[0] ? toUser(rows[0]) : null;
  }

  async upsertAdmin(u: { id: string; email: string; name: string; passwordHash: string }): Promise<UserRecord> {
    const { rows } = await this.db.query<UserRow>(
      `INSERT INTO users (id, email, name, password_hash, role) VALUES ($1, $2, $3, $4, 'admin')
       ON CONFLICT (email) DO UPDATE SET role = 'admin', password_hash = EXCLUDED.password_hash
       RETURNING *`,
      [u.id, u.email, u.name, u.passwordHash],
    );
    return toUser(rows[0]!);
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const { rows } = await this.db.query<UserRow>('SELECT * FROM users WHERE email = $1', [email]);
    return rows[0] ? toUser(rows[0]) : null;
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    const { rows } = await this.db.query<UserRow>('SELECT * FROM users WHERE id = $1', [id]);
    return rows[0] ? toUser(rows[0]) : null;
  }

  async updatePasswordHash(id: string, hash: string): Promise<void> {
    await this.db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [id, hash]);
  }

  // ---------- matches and games ----------
  async upsertMatch(config: MatchConfig): Promise<number> {
    const { rows } = await this.db.query<{ current_game: number }>(
      `INSERT INTO matches (id, config) VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config RETURNING current_game`,
      [config.id, JSON.stringify(config)],
    );
    return Number(rows[0]!.current_game);
  }

  async getGame(matchId: string, game: number): Promise<{ setup: GameSetup; result: MatchResult | null; completedAt: Date | null } | null> {
    const { rows } = await this.db.query<{ setup: GameSetup; result: MatchResult | null; completed_at: Date | null }>(
      'SELECT setup, result, completed_at FROM games WHERE match_id = $1 AND game = $2',
      [matchId, game],
    );
    const r = rows[0];
    return r ? { setup: r.setup, result: r.result, completedAt: r.completed_at } : null;
  }

  async startGame(matchId: string, setup: GameSetup): Promise<void> {
    await this.db.tx(async (q) => {
      await q.query(
        `INSERT INTO games (match_id, game, setup) VALUES ($1, $2, $3) ON CONFLICT (match_id, game) DO NOTHING`,
        [matchId, setup.game, JSON.stringify(setup)],
      );
      await q.query('UPDATE matches SET current_game = $2 WHERE id = $1', [matchId, setup.game]);
    });
  }

  async completeGame(matchId: string, game: number, result: MatchResult | null): Promise<void> {
    await this.db.query('UPDATE games SET result = $3, completed_at = now() WHERE match_id = $1 AND game = $2', [
      matchId,
      game,
      JSON.stringify(result),
    ]);
  }

  async recentResults(matchId: string, limit: number): Promise<Array<{ game: number; result: MatchResult | null; completedAt: string }>> {
    const { rows } = await this.db.query<{ game: number; result: MatchResult | null; completed_at: Date }>(
      `SELECT game, result, completed_at FROM games WHERE match_id = $1 AND completed_at IS NOT NULL
       ORDER BY game DESC LIMIT $2`,
      [matchId, limit],
    );
    return rows.map((r) => ({ game: Number(r.game), result: r.result, completedAt: iso(r.completed_at) }));
  }

  /** Deletes balls, games and summaries older than keepFromGame to keep storage bounded. */
  async pruneGames(matchId: string, keepFromGame: number): Promise<void> {
    await this.db.query('DELETE FROM balls WHERE match_id = $1 AND game < $2', [matchId, keepFromGame]);
    await this.db.query('DELETE FROM innings_summaries WHERE match_id = $1 AND game < $2', [matchId, keepFromGame]);
    await this.db.query('DELETE FROM games WHERE match_id = $1 AND game < $2', [matchId, keepFromGame]);
  }

  // ---------- balls ----------
  async insertBall(ball: Ball): Promise<void> {
    await this.db.query(
      `INSERT INTO balls (match_id, seq, game, innings, over_no, ball_no, is_legal, is_wicket, runs, data, commentary, commentary_source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        ball.matchId,
        ball.seq,
        ball.game,
        ball.innings,
        ball.over,
        ball.ball,
        ball.isLegal,
        ball.isWicket,
        ball.runs,
        JSON.stringify(ball),
        ball.commentary,
        ball.commentarySource,
      ],
    );
  }

  async ballsSince(matchId: string, since: number, minGame: number, limit = 5000): Promise<Ball[]> {
    const { rows } = await this.db.query<{ data: Ball; commentary: string; commentary_source: Ball['commentarySource'] }>(
      `SELECT data, commentary, commentary_source FROM balls
       WHERE match_id = $1 AND seq > $2 AND game >= $3 ORDER BY seq ASC LIMIT $4`,
      [matchId, since, minGame, limit],
    );
    return rows.map((r) => ({ ...r.data, commentary: r.commentary, commentarySource: r.commentary_source }));
  }

  async gameBalls(matchId: string, game: number): Promise<Ball[]> {
    const { rows } = await this.db.query<{ data: Ball; commentary: string; commentary_source: Ball['commentarySource'] }>(
      `SELECT data, commentary, commentary_source FROM balls WHERE match_id = $1 AND game = $2 ORDER BY seq ASC`,
      [matchId, game],
    );
    return rows.map((r) => ({ ...r.data, commentary: r.commentary, commentarySource: r.commentary_source }));
  }

  async maxSeq(matchId: string): Promise<number> {
    const { rows } = await this.db.query<{ max: number }>('SELECT COALESCE(MAX(seq), 0)::int AS max FROM balls WHERE match_id = $1', [matchId]);
    return Number(rows[0]?.max ?? 0);
  }

  async updateCommentary(matchId: string, seq: number, text: string, source: Ball['commentarySource']): Promise<void> {
    await this.db.query('UPDATE balls SET commentary = $3, commentary_source = $4 WHERE match_id = $1 AND seq = $2', [
      matchId,
      seq,
      text,
      source,
    ]);
  }

  // ---------- predictions ----------
  /**
   * Inserts a prediction only if no ball of that over exists yet and the fan has not predicted it.
   * Both rules are enforced by the database, so concurrent requests cannot break them.
   */
  async insertPrediction(p: { matchId: string; game: number; innings: number; over: number; userId: string; bucket: Bucket }): Promise<
    { ok: true; prediction: PredictionRecord } | { ok: false; reason: 'duplicate' | 'locked'; existing?: PredictionRecord }
  > {
    const { rows } = await this.db.query<PredictionRow>(
      `INSERT INTO predictions (match_id, game, innings, over_no, user_id, bucket)
       SELECT $1, $2, $3, $4, $5, $6
       WHERE NOT EXISTS (
         SELECT 1 FROM balls WHERE match_id = $1 AND game = $2 AND innings = $3 AND over_no = $4
       )
       ON CONFLICT (match_id, game, innings, over_no, user_id) DO NOTHING
       RETURNING *`,
      [p.matchId, p.game, p.innings, p.over, p.userId, p.bucket],
    );
    if (rows[0]) return { ok: true, prediction: toPrediction(rows[0]) };
    const existing = await this.db.query<PredictionRow>(
      `SELECT * FROM predictions WHERE match_id = $1 AND game = $2 AND innings = $3 AND over_no = $4 AND user_id = $5`,
      [p.matchId, p.game, p.innings, p.over, p.userId],
    );
    if (existing.rows[0]) return { ok: false, reason: 'duplicate', existing: toPrediction(existing.rows[0]) };
    return { ok: false, reason: 'locked' };
  }

  /** Scores every pending prediction for an over in one statement. Safe to call twice. */
  async scoreOver(matchId: string, game: number, innings: number, over: number, runs: number, actual: Bucket): Promise<Array<{ userId: string; points: number }>> {
    const points = BUCKETS.map((b) => pointsFor(b, actual));
    const { rows } = await this.db.query<{ user_id: string; points: number }>(
      `UPDATE predictions p
         SET status = 'scored', points = m.points, actual_runs = $5, scored_at = now()
       FROM (VALUES ('0-5', $6::int), ('6-10', $7::int), ('11+', $8::int)) AS m(bucket, points)
       WHERE p.bucket = m.bucket AND p.match_id = $1 AND p.game = $2 AND p.innings = $3
         AND p.over_no = $4 AND p.status = 'pending'
       RETURNING p.user_id, p.points`,
      [matchId, game, innings, over, runs, ...points],
    );
    return rows.map((r) => ({ userId: r.user_id, points: Number(r.points) }));
  }

  /** Voids predictions for overs that were never bowled (innings or game ended early). */
  async voidPending(matchId: string, game: number, innings?: number): Promise<number> {
    const res = await this.db.query(
      `UPDATE predictions SET status = 'void', points = 0, scored_at = now()
       WHERE match_id = $1 AND game <= $2 AND status = 'pending' AND ($3::int IS NULL OR (game = $2 AND innings = $3))`,
      [matchId, game, innings ?? null],
    );
    return res.rowCount;
  }

  async userPredictions(matchId: string, userId: string, game: number): Promise<PredictionRecord[]> {
    const { rows } = await this.db.query<PredictionRow>(
      `SELECT * FROM predictions WHERE match_id = $1 AND user_id = $2 AND game = $3 ORDER BY innings DESC, over_no DESC LIMIT 60`,
      [matchId, userId, game],
    );
    return rows.map(toPrediction);
  }

  async leaderboard(matchId: string, limit: number): Promise<LeaderboardEntry[]> {
    const { rows } = await this.db.query<LeaderboardRow>(
      `WITH totals AS (
         SELECT user_id,
                COALESCE(SUM(points), 0)::int AS points,
                COUNT(*)::int AS predictions,
                (COUNT(*) FILTER (WHERE status = 'scored'))::int AS scored,
                (COUNT(*) FILTER (WHERE points = 10))::int AS exact,
                MIN(created_at) AS first_at
         FROM predictions WHERE match_id = $1 GROUP BY user_id
       )
       SELECT t.user_id, u.name, t.points, t.predictions, t.scored, t.exact,
              (RANK() OVER (ORDER BY t.points DESC))::int AS rank
       FROM totals t JOIN users u ON u.id = t.user_id
       ORDER BY t.points DESC, t.exact DESC, t.first_at ASC
       LIMIT $2`,
      [matchId, limit],
    );
    return rows.map(toLeaderboard);
  }

  async standing(matchId: string, userId: string): Promise<LeaderboardEntry | null> {
    const { rows } = await this.db.query<LeaderboardRow>(
      `WITH totals AS (
         SELECT user_id,
                COALESCE(SUM(points), 0)::int AS points,
                COUNT(*)::int AS predictions,
                (COUNT(*) FILTER (WHERE status = 'scored'))::int AS scored,
                (COUNT(*) FILTER (WHERE points = 10))::int AS exact
         FROM predictions WHERE match_id = $1 GROUP BY user_id
       ), ranked AS (
         SELECT *, (RANK() OVER (ORDER BY points DESC))::int AS rank FROM totals
       )
       SELECT r.user_id, u.name, r.points, r.predictions, r.scored, r.exact, r.rank
       FROM ranked r JOIN users u ON u.id = r.user_id WHERE r.user_id = $2`,
      [matchId, userId],
    );
    return rows[0] ? toLeaderboard(rows[0]) : null;
  }

  // ---------- chat ----------
  async insertChat(m: { matchId: string; userId: string; text: string; status: 'visible' | 'blocked'; moderation: unknown }): Promise<{ id: number; createdAt: string }> {
    const { rows } = await this.db.query<{ id: number; created_at: Date }>(
      `INSERT INTO chat_messages (match_id, user_id, text, status, moderation) VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at`,
      [m.matchId, m.userId, m.text, m.status, JSON.stringify(m.moderation ?? null)],
    );
    return { id: Number(rows[0]!.id), createdAt: iso(rows[0]!.created_at) };
  }

  async recentChat(matchId: string, limit: number): Promise<ChatMessage[]> {
    const { rows } = await this.db.query<{ id: number; text: string; created_at: Date; user_id: string; name: string }>(
      `SELECT c.id, c.text, c.created_at, u.id AS user_id, u.name
       FROM chat_messages c JOIN users u ON u.id = c.user_id
       WHERE c.match_id = $1 AND c.status = 'visible' ORDER BY c.id DESC LIMIT $2`,
      [matchId, limit],
    );
    return rows
      .map((r) => ({ id: Number(r.id), matchId, text: r.text, createdAt: iso(r.created_at), user: { id: r.user_id, name: r.name } }))
      .reverse();
  }

  async pruneChat(matchId: string, keep: number): Promise<void> {
    await this.db.query(
      `DELETE FROM chat_messages WHERE match_id = $1 AND id < (
         SELECT id FROM chat_messages WHERE match_id = $1 ORDER BY id DESC OFFSET $2 LIMIT 1
       )`,
      [matchId, keep],
    );
  }

  // ---------- innings summaries ----------
  async saveSummary(s: Omit<InningsSummary, 'createdAt'>): Promise<void> {
    await this.db.query(
      `INSERT INTO innings_summaries (match_id, game, innings, summary, highlights, source) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (match_id, game, innings) DO UPDATE SET summary = EXCLUDED.summary, highlights = EXCLUDED.highlights, source = EXCLUDED.source`,
      [s.matchId, s.game, s.innings, s.summary, JSON.stringify(s.highlights), s.source],
    );
  }

  async summaries(matchId: string, fromGame: number): Promise<InningsSummary[]> {
    const { rows } = await this.db.query<{ game: number; innings: number; summary: string; highlights: string[]; source: 'ai' | 'template'; created_at: Date }>(
      `SELECT game, innings, summary, highlights, source, created_at FROM innings_summaries
       WHERE match_id = $1 AND game >= $2 ORDER BY game DESC, innings DESC`,
      [matchId, fromGame],
    );
    return rows.map((r) => ({
      matchId,
      game: Number(r.game),
      innings: Number(r.innings),
      summary: r.summary,
      highlights: r.highlights,
      source: r.source,
      createdAt: iso(r.created_at),
    }));
  }

  // ---------- push subscriptions ----------
  async savePushSubscription(s: { endpoint: string; matchId: string; userId: string | null; keys: { p256dh: string; auth: string } }): Promise<void> {
    await this.db.query(
      `INSERT INTO push_subscriptions (endpoint, match_id, user_id, keys) VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint) DO UPDATE SET match_id = EXCLUDED.match_id, user_id = EXCLUDED.user_id, keys = EXCLUDED.keys`,
      [s.endpoint, s.matchId, s.userId, JSON.stringify(s.keys)],
    );
  }

  async deletePushSubscription(endpoint: string): Promise<void> {
    await this.db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
  }

  async pushSubscriptions(matchId: string): Promise<PushSubscriptionRecord[]> {
    const { rows } = await this.db.query<{ endpoint: string; keys: { p256dh: string; auth: string } }>(
      'SELECT endpoint, keys FROM push_subscriptions WHERE match_id = $1 LIMIT 5000',
      [matchId],
    );
    return rows;
  }

  // ---------- settings ----------
  async getSetting<T>(key: string): Promise<T | null> {
    const { rows } = await this.db.query<{ value: T }>('SELECT value FROM settings WHERE key = $1', [key]);
    return rows[0]?.value ?? null;
  }

  /** Stores a value only if the key is new, then returns whatever is stored (first writer wins). */
  async getOrCreateSetting<T>(key: string, create: () => T): Promise<T> {
    await this.db.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [key, JSON.stringify(create())]);
    return (await this.getSetting<T>(key))!;
  }
}

type PredictionRow = {
  id: number;
  match_id: string;
  game: number;
  innings: number;
  over_no: number;
  bucket: Bucket;
  status: 'pending' | 'scored' | 'void';
  points: number | null;
  actual_runs: number | null;
  created_at: Date;
};

const toPrediction = (r: PredictionRow): PredictionRecord => ({
  id: Number(r.id),
  matchId: r.match_id,
  game: Number(r.game),
  innings: Number(r.innings),
  over: Number(r.over_no),
  bucket: r.bucket,
  status: r.status,
  points: r.points === null ? null : Number(r.points),
  actualRuns: r.actual_runs === null ? null : Number(r.actual_runs),
  createdAt: iso(r.created_at),
});

type LeaderboardRow = { user_id: string; name: string; points: number; predictions: number; scored: number; exact: number; rank: number };

const toLeaderboard = (r: LeaderboardRow): LeaderboardEntry => ({
  rank: Number(r.rank),
  userId: r.user_id,
  name: r.name,
  points: Number(r.points),
  predictions: Number(r.predictions),
  scored: Number(r.scored),
  exact: Number(r.exact),
});
