// One line of commentary per ball. The template line is produced instantly from the ball
// data and ships with the ball; the AI line is generated afterwards from the same data,
// checked against it, and sent as an update. The live feed never waits for the model.
import type { Ball } from '../cricket/types.js';
import { log } from '../log.js';
import { cleanLine, mentionsFour, mentionsSix, mentionsWicket, numbersIn, ungroundedNumbers } from './grounding.js';
import { extractJson, type LlmClient } from './llm.js';

const surname = (name: string) => name.split(' ').slice(-1)[0] ?? name;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Deterministic commentary built only from fields of the ball. */
export function templateCommentary(b: Pick<Ball, 'batter' | 'bowler' | 'batterRuns' | 'extraType' | 'extras' | 'wicket' | 'detail' | 'freeHit' | 'seq'>): string {
  const bat = surname(b.batter);
  const bowl = surname(b.bowler);
  const d = b.detail;
  const dir = d.direction ? ` towards ${d.direction}` : '';
  const pre = `${bowl} to ${bat}`;
  const variant = b.seq % 3;
  if (b.wicket) {
    const w = b.wicket;
    switch (w.kind) {
      case 'bowled':
        return `${pre}, OUT! Bowled! ${cap(d.length)} delivery and ${bat} ${d.shot}. The stumps are shattered.`;
      case 'lbw':
        return `${pre}, OUT! LBW! ${cap(d.length)} ${d.line}, ${bat} ${d.shot}. The finger goes up.`;
      case 'caught':
        return w.fielder === b.bowler
          ? `${pre}, OUT! Caught and bowled! ${bat} ${d.shot} straight back to ${bowl}.`
          : `${pre}, OUT! ${bat} ${d.shot} and ${surname(w.fielder ?? 'the fielder')} takes the catch${d.direction ? ` at ${d.direction}` : ''}.`;
      case 'stumped':
        return `${pre}, OUT! Stumped! ${bat} ${d.shot} and ${surname(w.fielder ?? 'the keeper')} whips the bails off.`;
      case 'run out':
        return `${pre}, OUT! Run out! ${bat} ${d.shot}${dir}, a direct hit from ${surname(w.fielder ?? 'the fielder')} and ${surname(w.playerOut)} is short.`;
    }
  }
  switch (b.extraType) {
    case 'wide':
      return b.extras >= 5
        ? `${pre}, wide ${d.line} and it races away to the fine leg boundary. ${b.extras} wides.`
        : `${pre}, wide, ${d.line}. ${b.extras > 1 ? `${b.extras} wides.` : 'An extra run.'}`;
    case 'noball':
      return b.batterRuns > 0
        ? `${pre}, no-ball! ${bat} ${d.shot} for ${b.batterRuns}, and there is a free hit to come.`
        : `${pre}, no-ball, ${d.length}. Free hit coming up.`;
    case 'bye':
      return `${pre}, ${b.extras === 4 ? 'four byes' : `${b.extras} bye${b.extras > 1 ? 's' : ''}`}, ${bat} ${d.shot} and it goes ${d.direction ?? 'past the keeper'}.`;
    case 'legbye':
      return `${pre}, ${b.extras === 4 ? 'four leg byes' : `${b.extras} leg bye${b.extras > 1 ? 's' : ''}`}, ${d.shot}${dir}.`;
    default:
      break;
  }
  const free = b.freeHit ? ' on the free hit' : '';
  if (b.batterRuns === 6) {
    return [
      `${pre}, SIX! ${bat} ${d.shot} it${free}, high over ${d.direction ?? 'the ropes'}.`,
      `${pre}, SIX! ${cap(d.length)} ball and ${bat} ${d.shot} it into the stands${dir}.`,
      `${pre}, SIX! Clean strike${free}, ${bat} ${d.shot} it all the way${dir}.`,
    ][variant]!;
  }
  if (b.batterRuns === 4) {
    return [
      `${pre}, FOUR! ${bat} ${d.shot}${free} and it races${dir} to the boundary.`,
      `${pre}, FOUR! ${cap(d.length)} ${d.line}, ${bat} ${d.shot} it${dir}.`,
      `${pre}, FOUR! Timed beautifully${dir}${free}.`,
    ][variant]!;
  }
  if (b.batterRuns === 0) {
    return [
      `${pre}, no run, ${d.length} ${d.line}, ${bat} ${d.shot}.`,
      `${pre}, dot ball. ${cap(d.length)}${d.speedKph ? ` at ${d.speedKph} kph` : ''}, ${bat} ${d.shot}.`,
      `${pre}, no run. ${bat} ${d.shot}, ${d.line}.`,
    ][variant]!;
  }
  const runs = b.batterRuns === 1 ? '1 run' : `${b.batterRuns} runs`;
  return `${pre}, ${runs}, ${bat} ${d.shot}${dir}${free}.`;
}

/** Facts handed to the model for one ball. Nothing else about the ball or the match. */
export function ballFacts(b: Ball) {
  return {
    seq: b.seq,
    over: b.label,
    bowler: b.bowler,
    batter: b.batter,
    batterRuns: b.batterRuns,
    extra: b.extraType ? { type: b.extraType, runs: b.extras } : null,
    totalRuns: b.runs,
    wicket: b.wicket ? { kind: b.wicket.kind, playerOut: b.wicket.playerOut, fielder: b.wicket.fielder } : null,
    freeHit: b.freeHit,
    delivery: { length: b.detail.length, line: b.detail.line, speedKph: b.detail.speedKph },
    shot: b.detail.shot,
    direction: b.detail.direction,
    scoreAfterBall: `${b.score.runs}/${b.score.wickets}`,
    oversAfterBall: b.score.overs,
  };
}

/** Accepts an AI line only if it agrees with the ball: no new numbers, no invented events. */
export function validateCommentary(text: string, b: Ball): { ok: true; text: string } | { ok: false; reason: string } {
  const line = cleanLine(text, 180);
  if (line.length < 8) return { ok: false, reason: 'too short' };
  // Events first: the line must describe what actually happened on this ball.
  if (b.isWicket !== mentionsWicket(line)) return { ok: false, reason: b.isWicket ? 'wicket not mentioned' : 'invented wicket' };
  const boundaryFour = b.batterRuns === 4 || ((b.extraType === 'bye' || b.extraType === 'legbye') && b.extras === 4) || (b.extraType === 'wide' && b.extras >= 5);
  if (mentionsSix(line) && b.batterRuns !== 6) return { ok: false, reason: 'invented six' };
  if (mentionsFour(line) && !boundaryFour) return { ok: false, reason: 'invented boundary' };
  if (b.extraType === 'wide' && !/wide/i.test(line)) return { ok: false, reason: 'wide not mentioned' };
  if (b.extraType === 'noball' && !/no[- ]?ball|free hit|overstep/i.test(line)) return { ok: false, reason: 'no-ball not mentioned' };
  // Then numbers: every number must come from this ball's facts.
  const bad = ungroundedNumbers(line, numbersIn(ballFacts(b)));
  if (bad.length) return { ok: false, reason: `ungrounded numbers ${bad.join(',')}` };
  const names = [b.batter, b.bowler, b.nonStriker, b.wicket?.fielder ?? ''].filter(Boolean);
  if (!names.some((n) => line.includes(surname(n)) || line.includes(n.split(' ')[0]!))) return { ok: false, reason: 'no player named' };
  return { ok: true, text: line };
}

const SYSTEM = `You are a lively T20 cricket commentator writing the ball-by-ball text feed.
For each delivery in the input, write exactly one line (at most 25 words).
Use only the facts given for that delivery: names, runs, extras, wicket, shot, line, length, direction, speed and the score after the ball.
Never invent statistics, records, milestones, career facts, history, crowd details, nicknames or any number that is not in the facts.
Never mention a player who is not in that delivery's facts. No emojis or hashtags.
Reply with JSON only: {"lines":[{"seq":<seq>,"text":"<line>"}]}`;

export interface CommentaryUpdate {
  matchId: string;
  seq: number;
  text: string;
}

/**
 * Queues balls and asks the model for their lines in small batches, at most one request
 * every `minIntervalMs`, so free-tier rate limits hold even at one ball every 2.5 seconds.
 */
export class CommentaryService {
  private queue: Ball[] = [];
  private running = false;
  private lastCallAt = 0;
  private readonly stats = { generated: 0, rejected: 0, skipped: 0 };

  constructor(
    private readonly llm: LlmClient,
    private readonly onUpdate: (u: CommentaryUpdate) => void,
    private readonly opts: { minIntervalMs: number; maxBatch?: number; maxAgeMs?: number; gatherMs?: number },
  ) {}

  enqueue(ball: Ball): void {
    if (!this.llm.enabled) return;
    this.queue.push(ball);
    if (this.queue.length > 12) {
      this.stats.skipped += this.queue.length - 12;
      this.queue = this.queue.slice(-12);
    }
    void this.pump();
  }

  status() {
    return { ...this.stats, queued: this.queue.length };
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0) {
        // Wait for the rate interval, and always a short moment so balls that arrive together share one call.
        const wait = Math.max(this.lastCallAt + this.opts.minIntervalMs - Date.now(), this.opts.gatherMs ?? 250);
        await new Promise((r) => setTimeout(r, wait));
        // Stale balls are not worth a request; their template line stays.
        const maxAge = this.opts.maxAgeMs ?? 60_000;
        const fresh = this.queue.filter((b) => Date.now() - b.ts < maxAge);
        this.stats.skipped += this.queue.length - fresh.length;
        const batch = fresh.slice(0, this.opts.maxBatch ?? 6);
        this.queue = fresh.slice(batch.length);
        if (batch.length === 0) break;
        if (!this.llm.available('commentary')) {
          this.llm.recordFallback('commentary');
          this.stats.skipped += batch.length;
          continue;
        }
        this.lastCallAt = Date.now();
        await this.generate(batch);
      }
    } finally {
      this.running = false;
    }
  }

  private async generate(batch: Ball[]): Promise<void> {
    const res = await this.llm.chat({
      purpose: 'commentary',
      system: SYSTEM,
      user: JSON.stringify({ deliveries: batch.map(ballFacts) }),
      json: true,
      temperature: 0.7,
      maxTokens: 900,
    });
    if (!res) {
      this.llm.recordFallback('commentary');
      return;
    }
    const parsed = extractJson<{ lines?: Array<{ seq?: number; text?: string }> }>(res.text);
    for (const ball of batch) {
      const line = parsed?.lines?.find((l) => Number(l.seq) === ball.seq)?.text;
      if (!line) {
        this.stats.rejected += 1;
        continue;
      }
      const verdict = validateCommentary(line, ball);
      if (!verdict.ok) {
        this.stats.rejected += 1;
        log.debug('commentary rejected', { seq: ball.seq, reason: verdict.reason, line });
        continue;
      }
      this.stats.generated += 1;
      this.onUpdate({ matchId: ball.matchId, seq: ball.seq, text: verdict.text });
    }
  }
}
