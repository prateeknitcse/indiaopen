// Owns one match: the ball loop (on the leader instance), the in-memory replay cache, the
// prediction window and every side effect of a ball (scoring, summaries, push, commentary).
//
// Ball lifecycle on the leader:
//   simulate -> apply to a copy of the state -> INSERT into Postgres (seq is the primary key)
//   -> commit the state -> publish on the bus -> every instance caches it and fans it out.
// Side effects run afterwards and never delay the next ball.
import { CommentaryService, templateCommentary } from '../ai/commentary.js';
import type { LlmClient } from '../ai/llm.js';
import { summaryFacts, templateSummary, type SummaryService } from '../ai/summary.js';
import type { Config } from '../config.js';
import { createRng, type Rng } from '../cricket/rng.js';
import {
  applyDelivery,
  createMatchState,
  currentInnings,
  inningsView,
  nextOpenOver,
  predictionWindow,
  replayGame,
} from '../cricket/scoring.js';
import { BallSimulator, newGameSetup } from '../cricket/simulator.js';
import type { ApplyResult, Ball, Bucket, GameSetup, MatchConfig, MatchResult, MatchState, OverResult } from '../cricket/types.js';
import type { PredictionRecord, Repo } from '../db/repo.js';
import { badRequest, conflict } from '../http/errors.js';
import type { Bus, BusMessage, FanEvent, SimulateCommand } from '../infra/bus.js';
import type { LeaderElector } from '../infra/leader.js';
import { errorFields, log } from '../log.js';
import type { PushService } from '../push/push.js';

export interface FanOut {
  broadcastBall(ball: Ball): void;
  broadcast(matchId: string, event: FanEvent): void;
  viewers(matchId: string): number;
}

export interface MatchServiceDeps {
  config: Config;
  match: MatchConfig;
  repo: Repo;
  bus: Bus;
  leader: LeaderElector;
  llm: LlmClient;
  summaries: SummaryService;
  push: PushService | null;
  fanOut: FanOut;
}

export class MatchService {
  readonly id: string;
  readonly match: MatchConfig;
  private state!: MatchState;
  /** Balls fans can still replay: the current game, plus the previous one for a short grace period. */
  private cache: Ball[] = [];
  private cachedSeq = 0;
  private lastSeq = 0;
  private previousGame: { game: number; visibleUntil: number; result: MatchResult | null } | null = null;
  private producing = false;
  private timer: NodeJS.Timeout | null = null;
  private nextTickAt = 0;
  private intervalMs: number;
  private pausedUntil = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private resyncing: Promise<void> | null = null;
  private readonly rng: Rng;
  private readonly simulator: BallSimulator;
  private readonly commentary: CommentaryService;
  private snapshotCache: { key: string; value: unknown } | null = null;

  constructor(private readonly deps: MatchServiceDeps) {
    this.id = deps.match.id;
    this.match = deps.match;
    this.intervalMs = deps.config.BALL_INTERVAL_MS;
    const seed = deps.config.SIM_SEED ? Number(deps.config.SIM_SEED) : Date.now() ^ (Math.random() * 1e9);
    this.rng = createRng(seed);
    this.simulator = new BallSimulator(deps.match, this.rng);
    this.commentary = new CommentaryService(
      deps.llm,
      (u) => void this.saveAiCommentary(u.seq, u.text),
      { minIntervalMs: deps.config.COMMENTARY_MIN_INTERVAL_MS },
    );
  }

  // ---------------------------------------------------------------- lifecycle

  async init(): Promise<void> {
    await this.load();
    this.deps.bus.subscribe((msg) => this.onBus(msg));
    if (this.deps.config.SIMULATOR) {
      this.deps.leader.start((isLeader) => (isLeader ? void this.startProducing() : this.stopProducing()));
    }
  }

  async stop(): Promise<void> {
    this.stopProducing();
    await this.deps.leader.stop();
    await this.chain.catch(() => undefined);
  }

  /**
   * Creates the game row if needed and returns the setup that is actually stored. If two instances
   * (or a retry) race, the database row wins, so memory and storage always agree on the toss.
   */
  private async ensureGame(game: number): Promise<GameSetup> {
    const existing = await this.deps.repo.getGame(this.id, game);
    if (existing) return existing.setup;
    await this.deps.repo.startGame(this.id, newGameSetup(this.match, game, this.rng));
    const stored = await this.deps.repo.getGame(this.id, game);
    if (!stored) throw new Error(`game ${game} could not be created`);
    return stored.setup;
  }

  /** (Re)builds state and cache from the database: used at boot and after any inconsistency. */
  private async load(): Promise<void> {
    const { repo, config } = this.deps;
    let currentGame = await repo.upsertMatch(this.match);
    const setup = await this.ensureGame(currentGame);
    this.lastSeq = await repo.maxSeq(this.id);
    let balls = await repo.gameBalls(this.id, currentGame);
    try {
      this.state = replayGame(this.match, setup, balls);
    } catch (err) {
      // A log that cannot be replayed must not crash-loop the server: abandon that game and start fresh.
      log.error('could not replay the current game; starting a new one', { game: currentGame, ...errorFields(err) });
      await repo.completeGame(this.id, currentGame, { winner: null, text: 'Game abandoned' });
      currentGame += 1;
      const fresh = await this.ensureGame(currentGame);
      await repo.startGame(this.id, fresh); // point current_game at it
      this.state = createMatchState(this.match, fresh, this.lastSeq);
      balls = [];
    }
    this.state.lastSeq = this.lastSeq;

    this.cache = balls;
    this.previousGame = null;
    const prev = currentGame > 1 ? await repo.getGame(this.id, currentGame - 1) : null;
    if (prev?.completedAt) {
      const visibleUntil = prev.completedAt.getTime() + config.PREVIOUS_GAME_GRACE_MS;
      this.previousGame = { game: currentGame - 1, visibleUntil, result: prev.result };
      if (visibleUntil > Date.now()) this.cache = [...(await repo.gameBalls(this.id, currentGame - 1)), ...balls];
    }
    this.cachedSeq = this.cache[this.cache.length - 1]?.seq ?? this.lastSeq;
    this.snapshotCache = null;
    log.info('match loaded', { match: this.id, game: currentGame, balls: balls.length, lastSeq: this.lastSeq });
  }

  private resync(reason: string): Promise<void> {
    this.resyncing ??= (async () => {
      log.warn('resyncing match from database', { match: this.id, reason });
      const deliveredUpTo = this.cachedSeq;
      try {
        await this.serial(() => this.load());
        // Fans on this instance may have missed balls while it was out of sync. Send them now, in order;
        // the hub skips any ball a socket already has, so nobody gets a duplicate.
        for (const ball of this.cache) if (ball.seq > deliveredUpTo) this.deps.fanOut.broadcastBall(ball);
      } catch (err) {
        log.error('resync failed', errorFields(err));
      } finally {
        this.resyncing = null;
      }
    })();
    return this.resyncing;
  }

  private async startProducing(): Promise<void> {
    if (this.producing) return;
    // A new leader must start from what is in the database, not from its own view.
    await this.serial(() => this.load());
    this.producing = true;
    this.nextTickAt = Date.now() + Math.min(this.intervalMs, 500);
    this.scheduleTick();
    log.info('simulator running', { match: this.id, intervalMs: this.intervalMs });
  }

  private stopProducing(): void {
    this.producing = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private scheduleTick(): void {
    if (!this.producing) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), Math.max(0, this.nextTickAt - Date.now()));
  }

  private async tick(): Promise<void> {
    this.nextTickAt = Date.now() + this.intervalMs;
    try {
      if (Date.now() >= this.pausedUntil) await this.produceBall();
    } catch (err) {
      log.error('ball production failed', errorFields(err));
      // Retry soon instead of waiting a full interval, so the feed keeps its cadence.
      this.nextTickAt = Math.min(this.nextTickAt, Date.now() + 1000);
    } finally {
      this.scheduleTick();
    }
  }

  /** Runs fn after every previously queued production step (single writer). */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  // ---------------------------------------------------------------- producing balls

  produceBall(): Promise<Ball> {
    return this.serial(() => this.produceBallNow());
  }

  private async produceBallNow(): Promise<Ball> {
    if (this.state.status === 'complete') await this.startNewGame(null);
    const draft = structuredClone(this.state);
    const delivery = this.simulator.next(draft);
    const d = applyDelivery(this.match, draft, delivery);
    const seq = this.lastSeq + 1;
    draft.lastSeq = seq;
    const ball: Ball = {
      ...delivery,
      type: 'ball',
      matchId: this.id,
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

    try {
      await this.deps.repo.insertBall(ball); // durable before any fan sees it
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        // Another instance already wrote this seq: we are not the only writer. Reload and continue.
        await this.load();
      }
      throw err;
    }
    this.state = draft;
    this.lastSeq = seq;
    try {
      await this.deps.bus.publish({ kind: 'ball', ball }); // fans have the ball from here on
    } catch (err) {
      // The ball is stored, so it is not lost: deliver it to this instance's fans now; other
      // instances see a sequence gap on the next ball, reload from Postgres and send it then.
      log.error('bus publish failed; delivering locally', errorFields(err));
      this.onBall(ball);
    }

    // Prediction accounting stays in order (score the over, then void what can no longer happen,
    // then roll the game) but runs after the broadcast, so it never delays the ball itself.
    try {
      await this.settlePredictions(ball, d.result);
    } catch (err) {
      log.error('prediction settlement failed', errorFields(err));
    }
    this.sideEffects(ball, d.result, d.result.inningsEnded ? structuredClone(draft) : null);
    if (d.matchComplete) await this.startNewGame(draft);
    return ball;
  }

  private async settlePredictions(ball: Ball, result: ApplyResult): Promise<void> {
    if (result.overEnded) await this.scoreOver(result.overEnded);
    // Predictions for overs that will never be bowled in this innings are void.
    if (result.inningsEnded) await this.deps.repo.voidPending(this.id, ball.game, result.inningsEnded);
  }

  /** Commentary, push and summaries: fire-and-forget, never awaited by the ball loop. */
  private sideEffects(ball: Ball, result: ApplyResult, stateAfterInnings: MatchState | null): void {
    const { config, push } = this.deps;
    if (config.AI_COMMENTARY === 'always' || (config.AI_COMMENTARY === 'auto' && this.deps.fanOut.viewers(this.id) > 0)) {
      this.commentary.enqueue(ball);
    }
    if (ball.isWicket && push) void push.notifyWicket(ball, this.match.title).catch(() => undefined);
    if (result.inningsEnded && stateAfterInnings) {
      void this.summarizeInnings(ball.game, result.inningsEnded, stateAfterInnings).catch((err) =>
        log.error('innings summary failed', errorFields(err)),
      );
    }
  }

  private async scoreOver(o: OverResult): Promise<void> {
    const scored = await this.deps.repo.scoreOver(this.id, o.game, o.innings, o.over, o.runs, o.bucket);
    void this.publishEvent({
      type: 'over',
      game: o.game,
      innings: o.innings,
      over: o.over,
      runs: o.runs,
      bucket: o.bucket,
      complete: o.complete,
      predictionsScored: scored.length,
    });
    if (scored.length > 0) void this.publishLeaderboard().catch((err) => log.warn('leaderboard publish failed', errorFields(err)));
  }

  async publishLeaderboard(): Promise<void> {
    const top = await this.deps.repo.leaderboard(this.id, 10);
    await this.publishEvent({ type: 'leaderboard', top });
  }

  private async summarizeInnings(game: number, innings: 1 | 2, state: MatchState): Promise<void> {
    // With nobody watching there is no reason to spend model quota; the template is free.
    const watched = this.deps.fanOut.viewers(this.id) > 0 || this.deps.config.AI_COMMENTARY === 'always';
    const summary = watched
      ? await this.deps.summaries.summarize(this.match, state, innings)
      : templateSummary(summaryFacts(this.match, state, innings));
    await this.deps.repo.saveSummary({ matchId: this.id, game, innings, ...summary });
    await this.publishEvent({ type: 'summary', game, innings, ...summary });
  }

  private async startNewGame(finished: MatchState | null): Promise<void> {
    const { repo, config } = this.deps;
    const previous = finished ?? this.state;
    const result = previous.result ?? { winner: null, text: 'Game restarted by the match admin' };
    await repo.completeGame(this.id, previous.game, result);
    await repo.voidPending(this.id, previous.game);
    const setup = await this.ensureGame(previous.game + 1);
    await repo.startGame(this.id, setup); // idempotent; makes sure current_game points at it
    this.state = createMatchState(this.match, setup, this.lastSeq);
    await this.deps.bus.publish({ kind: 'game', matchId: this.id, setup, previousResult: result });
    // Keep storage bounded for a demo that runs for weeks.
    await repo.pruneGames(this.id, setup.game - config.KEEP_GAMES + 1).catch(() => undefined);
    await repo.pruneChat(this.id, 1000).catch(() => undefined);
  }

  private async saveAiCommentary(seq: number, text: string): Promise<void> {
    try {
      await this.deps.repo.updateCommentary(this.id, seq, text, 'ai');
      await this.deps.bus.publish({ kind: 'commentary', matchId: this.id, seq, text, source: 'ai' });
    } catch (err) {
      log.warn('could not save AI commentary', errorFields(err));
    }
  }

  publishEvent(event: FanEvent): Promise<void> {
    return this.deps.bus.publish({ kind: 'fan-event', matchId: this.id, event });
  }

  // ---------------------------------------------------------------- bus (all instances)

  private onBus(msg: BusMessage): void {
    if ('matchId' in msg && msg.matchId !== this.id) return;
    switch (msg.kind) {
      case 'ball':
        if (msg.ball.matchId === this.id) this.onBall(msg.ball);
        break;
      case 'commentary': {
        const ball = this.cache.find((b) => b.seq === msg.seq);
        if (ball) {
          ball.commentary = msg.text;
          ball.commentarySource = msg.source;
        }
        this.deps.fanOut.broadcast(this.id, { type: 'commentary', ballSeq: msg.seq, text: msg.text, source: msg.source });
        break;
      }
      case 'game':
        this.onGame(msg.setup, msg.previousResult);
        break;
      case 'fan-event':
        this.deps.fanOut.broadcast(this.id, msg.event);
        break;
      case 'command':
        if (this.producing) void this.runCommand(msg.command).catch((err) => log.warn('command failed', errorFields(err)));
        break;
    }
  }

  private onBall(ball: Ball): void {
    if (ball.seq <= this.cachedSeq) return; // duplicate delivery
    if (this.cachedSeq > 0 && ball.seq !== this.cachedSeq + 1) {
      void this.resync(`gap: have ${this.cachedSeq}, got ${ball.seq}`);
      return;
    }
    if (!this.producing && ball.seq > this.lastSeq) {
      // Followers apply the same delivery to their own state so predictions and Ask stay correct.
      try {
        if (ball.game !== this.state.game) throw new Error('ball from an unknown game');
        applyDelivery(this.match, this.state, ball);
        this.state.lastSeq = ball.seq;
        this.lastSeq = ball.seq;
      } catch (err) {
        void this.resync(`follower apply failed: ${(err as Error).message}`);
        return;
      }
    }
    this.cache.push(ball);
    this.cachedSeq = ball.seq;
    this.snapshotCache = null;
    this.deps.fanOut.broadcastBall(ball);
  }

  private onGame(setup: GameSetup, previousResult: MatchResult | null): void {
    const finishedGame = setup.game - 1;
    this.previousGame = { game: finishedGame, visibleUntil: Date.now() + this.deps.config.PREVIOUS_GAME_GRACE_MS, result: previousResult };
    if (this.state.game < setup.game) this.state = createMatchState(this.match, setup, this.lastSeq);
    this.trimCache();
    this.snapshotCache = null;
    this.deps.fanOut.broadcast(this.id, { type: 'game', game: setup.game, toss: setup.toss, battingFirst: setup.battingFirst, previousResult });
  }

  private minVisibleGame(): number {
    if (this.previousGame && this.previousGame.visibleUntil > Date.now()) return this.previousGame.game;
    return this.state.game;
  }

  private trimCache(): void {
    const min = this.minVisibleGame();
    if (this.cache.length && this.cache[0]!.game < min) this.cache = this.cache.filter((b) => b.game >= min);
  }

  // ---------------------------------------------------------------- reads

  latestSeq(): number {
    return this.cachedSeq;
  }

  currentGame(): number {
    return this.state.game;
  }

  /** Every replayable ball after `since`, in order. Served from memory, so reconnect storms never hit the database. */
  ballsSince(since: number): Ball[] {
    this.trimCache();
    const out: Ball[] = [];
    for (const b of this.cache) if (b.seq > since) out.push(b);
    return out;
  }

  getState(): MatchState {
    return this.state;
  }

  nextOver() {
    return nextOpenOver(this.match, this.state);
  }

  summaryCard() {
    const inn = currentInnings(this.state);
    const last = this.cache[this.cache.length - 1];
    return {
      id: this.id,
      title: this.match.title,
      venue: this.match.venue,
      format: this.match.format,
      status: 'live' as const,
      simulated: this.match.simulated,
      game: this.state.game,
      teams: this.match.teams.map((t) => ({ code: t.code, name: t.name, color: t.color })),
      score: { battingTeam: inn.battingTeam, runs: inn.runs, wickets: inn.wickets, overs: inningsView(this.match, inn).overs, target: inn.target },
      lastSeq: this.cachedSeq,
      lastBallAt: last?.ts ?? null,
      viewers: this.deps.fanOut.viewers(this.id),
    };
  }

  /** Full match-centre view. Memoised per ball so thousands of page loads cost one computation. */
  snapshot(): unknown {
    const key = `${this.state.game}:${this.cachedSeq}:${this.lastSeq}`;
    if (this.snapshotCache?.key === key) return this.snapshotCache.value;
    const value = {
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
      lastSeq: this.cachedSeq,
      previousGame: this.previousGame ? { game: this.previousGame.game, result: this.previousGame.result } : null,
      intervalMs: this.intervalMs,
    };
    this.snapshotCache = { key, value };
    return value;
  }

  // ---------------------------------------------------------------- predictions

  async predict(userId: string, innings: number, over: number, bucket: Bucket): Promise<PredictionRecord> {
    const window = predictionWindow(this.match, this.state, innings, over);
    if (window === 'invalid') {
      throw badRequest(`Over must be 0-${this.match.oversPerInnings - 1} (0-based) and innings 1 or 2`, { next: nextOpenOver(this.match, this.state) });
    }
    if (window === 'locked') {
      throw conflict('PREDICTION_LOCKED', 'Predictions for that over are locked: it has already started or will not be bowled', {
        next: nextOpenOver(this.match, this.state),
      });
    }
    const res = await this.deps.repo.insertPrediction({ matchId: this.id, game: this.state.game, innings, over, userId, bucket });
    if (!res.ok) {
      if (res.reason === 'duplicate') throw conflict('ALREADY_PREDICTED', 'You have already predicted this over', { prediction: res.existing });
      throw conflict('PREDICTION_LOCKED', 'Predictions for that over are locked: it has already started', { next: nextOpenOver(this.match, this.state) });
    }
    return res.prediction;
  }

  // ---------------------------------------------------------------- admin

  async simulate(command: SimulateCommand): Promise<{ executed: boolean; balls?: Ball[]; status: ReturnType<MatchService['simulatorStatus']> }> {
    if (!this.producing) {
      // Another instance runs the simulator: hand the command over through the bus.
      await this.deps.bus.publish({ kind: 'command', matchId: this.id, command });
      return { executed: false, status: this.simulatorStatus() };
    }
    const balls = await this.runCommand(command);
    return { executed: true, balls, status: this.simulatorStatus() };
  }

  private async runCommand(command: SimulateCommand): Promise<Ball[] | undefined> {
    switch (command.action) {
      case 'step': {
        const out: Ball[] = [];
        for (let i = 0; i < command.balls; i++) out.push(await this.produceBall());
        this.nextTickAt = Date.now() + this.intervalMs;
        this.scheduleTick();
        return out;
      }
      case 'speed':
        this.intervalMs = command.intervalMs;
        this.nextTickAt = Math.min(this.nextTickAt, Date.now() + this.intervalMs);
        this.scheduleTick();
        return undefined;
      case 'pause':
        // The demo must stay live, so pauses are short and end by themselves.
        this.pausedUntil = Date.now() + command.seconds * 1000;
        return undefined;
      case 'resume':
        this.pausedUntil = 0;
        return undefined;
      case 'new-game':
        await this.serial(async () => {
          if (this.state.status !== 'complete') this.state.result = { winner: null, text: 'Game restarted by the match admin' };
          await this.startNewGame(this.state);
        });
        return undefined;
    }
  }

  simulatorStatus() {
    return {
      running: this.producing,
      intervalMs: this.intervalMs,
      pausedUntil: this.pausedUntil > Date.now() ? new Date(this.pausedUntil).toISOString() : null,
      game: this.state.game,
      lastSeq: this.lastSeq,
      commentary: this.commentary.status(),
    };
  }
}
