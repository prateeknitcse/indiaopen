// The scoring reducer. Every score, over count and stat in the app is derived by
// replaying deliveries through applyDelivery(); nothing is stored that cannot be recomputed.
import { otherTeam, teamByCode } from './teams.js';
import type {
  ApplyResult,
  BallEvent,
  BatterStats,
  Bucket,
  BowlerStats,
  Delivery,
  GameSetup,
  InningsState,
  MatchConfig,
  MatchState,
  OverResult,
  PlayerLine,
  ScoreSnapshot,
  WicketInfo,
} from './types.js';

export const BUCKETS: readonly Bucket[] = ['0-5', '6-10', '11+'];

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function formatOvers(legalBalls: number): string {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

export function runRate(runs: number, legalBalls: number): number {
  return legalBalls === 0 ? 0 : round2((runs * 6) / legalBalls);
}

export function strikeRate(runs: number, balls: number): number {
  return balls === 0 ? 0 : round2((runs * 100) / balls);
}

export function bucketFor(runs: number): Bucket {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

/** 10 points for the right bucket, 3 for the adjacent one, 0 otherwise. */
export function pointsFor(predicted: Bucket, actual: Bucket): number {
  const distance = Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(actual));
  if (distance === 0) return 10;
  if (distance === 1) return 3;
  return 0;
}

export function isLegalDelivery(d: Pick<Delivery, 'extraType'>): boolean {
  return d.extraType !== 'wide' && d.extraType !== 'noball';
}

/** Bowlers are credited with every dismissal except run outs. */
export function bowlerGetsWicket(w: WicketInfo | null): boolean {
  return !!w && w.kind !== 'run out';
}

export function classifyEvent(d: Delivery): BallEvent {
  if (d.wicket) return 'wicket';
  if (d.batterRuns === 6) return 'six';
  if (d.batterRuns === 4) return 'four';
  if (d.extraType) return d.extraType;
  return d.batterRuns === 0 ? 'dot' : 'run';
}

/** Short symbol for an over strip, e.g. "4", "W", "wd", "2lb", "nb4", "•". */
export function ballSymbol(d: Delivery): string {
  if (d.wicket) return 'W';
  switch (d.extraType) {
    case 'wide':
      return d.extras > 1 ? `${d.extras}wd` : 'wd';
    case 'noball':
      return d.batterRuns > 0 ? `nb${d.batterRuns}` : 'nb';
    case 'bye':
      return `${d.extras}b`;
    case 'legbye':
      return `${d.extras}lb`;
    default:
      return d.batterRuns === 0 ? '•' : String(d.batterRuns);
  }
}

function newBatter(name: string, order: number): BatterStats {
  return { name, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, howOut: null, order };
}

function newBowler(name: string): BowlerStats {
  return { name, legalBalls: 0, runs: 0, wickets: 0, maidens: 0, wides: 0, noballs: 0, dots: 0 };
}

function emptyOver(index: number): InningsState['currentOver'] {
  return { index, deliveries: 0, legalBalls: 0, runs: 0, wickets: 0, conceded: 0, bowler: null, symbols: [] };
}

export function newInnings(config: MatchConfig, number: 1 | 2, battingTeam: string, target: number | null): InningsState {
  const team = teamByCode(config, battingTeam);
  const [opener1, opener2] = team.players;
  if (!opener1 || !opener2) throw new Error(`${battingTeam} needs at least two players`);
  return {
    number,
    battingTeam,
    bowlingTeam: otherTeam(config, battingTeam).code,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    extras: { wides: 0, noballs: 0, byes: 0, legbyes: 0, total: 0 },
    fours: 0,
    sixes: 0,
    batters: [newBatter(opener1.name, 1), newBatter(opener2.name, 2)],
    bowlers: [],
    striker: opener1.name,
    nonStriker: opener2.name,
    lastOverBowler: null,
    currentOver: emptyOver(0),
    overs: [],
    fallOfWickets: [],
    partnership: { batters: [opener1.name, opener2.name], runs: 0, balls: 0 },
    partnerships: [],
    target,
    freeHitNext: false,
    complete: false,
  };
}

export function createMatchState(config: MatchConfig, setup: GameSetup, lastSeq = 0): MatchState {
  return {
    matchId: config.id,
    game: setup.game,
    setup,
    innings: [newInnings(config, 1, setup.battingFirst, null)],
    status: 'live',
    result: null,
    lastSeq,
  };
}

export function currentInnings(state: MatchState): InningsState {
  const inn = state.innings[state.innings.length - 1];
  if (!inn) throw new Error('Match has no innings');
  return inn;
}

function findBatter(inn: InningsState, name: string): BatterStats {
  const b = inn.batters.find((x) => x.name === name);
  if (!b) throw new Error(`${name} is not batting`);
  return b;
}

function findOrAddBowler(inn: InningsState, name: string): BowlerStats {
  let b = inn.bowlers.find((x) => x.name === name);
  if (!b) {
    b = newBowler(name);
    inn.bowlers.push(b);
  }
  return b;
}

export function describeDismissal(w: WicketInfo, bowler: string): string {
  switch (w.kind) {
    case 'bowled':
      return `b ${bowler}`;
    case 'lbw':
      return `lbw b ${bowler}`;
    case 'caught':
      return w.fielder === bowler ? `c & b ${bowler}` : `c ${w.fielder ?? 'sub'} b ${bowler}`;
    case 'stumped':
      return `st ${w.fielder ?? 'keeper'} b ${bowler}`;
    case 'run out':
      return w.fielder ? `run out (${w.fielder})` : 'run out';
  }
}

function playerLine(inn: InningsState, name: string | null): PlayerLine | null {
  if (!name) return null;
  const b = inn.batters.find((x) => x.name === name);
  return b ? { name: b.name, runs: b.runs, balls: b.balls } : null;
}

export function scoreSnapshot(config: MatchConfig, inn: InningsState, bowlerName: string | null): ScoreSnapshot {
  const ballsRemaining = config.oversPerInnings * 6 - inn.legalBalls;
  const requiredRuns = inn.target === null ? null : Math.max(0, inn.target - inn.runs);
  const bowler = bowlerName ? inn.bowlers.find((b) => b.name === bowlerName) : undefined;
  return {
    battingTeam: inn.battingTeam,
    runs: inn.runs,
    wickets: inn.wickets,
    legalBalls: inn.legalBalls,
    overs: formatOvers(inn.legalBalls),
    runRate: runRate(inn.runs, inn.legalBalls),
    target: inn.target,
    requiredRuns,
    ballsRemaining: inn.target === null ? null : ballsRemaining,
    requiredRate:
      requiredRuns === null ? null : ballsRemaining > 0 ? round2((requiredRuns * 6) / ballsRemaining) : null,
    striker: playerLine(inn, inn.striker),
    nonStriker: playerLine(inn, inn.nonStriker),
    bowler: bowler
      ? { name: bowler.name, overs: formatOvers(bowler.legalBalls), runs: bowler.runs, wickets: bowler.wickets }
      : null,
  };
}

/** Derived fields for one delivery, computed by applyDelivery. */
export interface DerivedDelivery {
  game: number;
  innings: 1 | 2;
  over: number;
  ball: number;
  label: string;
  isLegal: boolean;
  isWicket: boolean;
  runs: number;
  event: BallEvent;
  symbol: string;
  battingTeam: string;
  bowlingTeam: string;
  score: ScoreSnapshot;
  overComplete: boolean;
  inningsComplete: boolean;
  matchComplete: boolean;
  result: ApplyResult;
}

function closeOver(inn: InningsState, complete: boolean): OverResult['runs'] {
  const o = inn.currentOver;
  inn.overs.push({ over: o.index, runs: o.runs, wickets: o.wickets, bowler: o.bowler ?? '', complete });
  if (complete && o.bowler) {
    const bowler = inn.bowlers.find((b) => b.name === o.bowler);
    if (bowler && o.conceded === 0 && o.legalBalls === 6) bowler.maidens += 1;
    inn.lastOverBowler = o.bowler;
  }
  return o.runs;
}

/**
 * Applies one delivery to the match state (mutates it) and returns the derived ball data.
 * Throws if the delivery is impossible for the current state, so bad data never enters the log.
 */
export function applyDelivery(config: MatchConfig, state: MatchState, d: Delivery): DerivedDelivery {
  if (state.status === 'complete') throw new Error('Match is already complete');
  const inn = currentInnings(state);
  if (d.batter !== inn.striker || d.nonStriker !== inn.nonStriker) {
    throw new Error(`Delivery batters ${d.batter}/${d.nonStriker} do not match crease ${inn.striker}/${inn.nonStriker}`);
  }
  if (d.extraType === 'bye' || d.extraType === 'legbye') {
    if (d.batterRuns !== 0) throw new Error('Byes cannot include bat runs');
  }
  if ((d.extraType === 'wide' || d.extraType === 'noball') && d.extras < 1) {
    throw new Error('Wides and no-balls carry at least the one-run penalty');
  }
  if (d.extraType === 'wide' && d.batterRuns !== 0) throw new Error('Wides cannot include bat runs');

  const isLegal = isLegalDelivery(d);
  const overIndex = Math.floor(inn.legalBalls / 6);
  const ballNumber = (inn.legalBalls % 6) + 1;
  const total = d.batterRuns + d.extras;

  const over = inn.currentOver;
  if (over.bowler && over.bowler !== d.bowler) throw new Error('Bowler changed mid-over');
  if (over.deliveries === 0 && inn.lastOverBowler === d.bowler) throw new Error('Bowler cannot bowl consecutive overs');
  over.bowler = d.bowler;
  over.deliveries += 1;
  over.runs += total;

  // Team totals and extras.
  inn.runs += total;
  if (d.extraType === 'wide') inn.extras.wides += d.extras;
  if (d.extraType === 'noball') inn.extras.noballs += d.extras;
  if (d.extraType === 'bye') inn.extras.byes += d.extras;
  if (d.extraType === 'legbye') inn.extras.legbyes += d.extras;
  inn.extras.total += d.extras;
  if (d.batterRuns === 4) inn.fours += 1;
  if (d.batterRuns === 6) inn.sixes += 1;

  // Batter: wides are not balls faced; no-balls, byes and leg-byes are.
  const striker = findBatter(inn, d.batter);
  if (d.extraType !== 'wide') striker.balls += 1;
  striker.runs += d.batterRuns;
  if (d.batterRuns === 4) striker.fours += 1;
  if (d.batterRuns === 6) striker.sixes += 1;

  // Bowler: byes and leg-byes are not charged to the bowler.
  const bowler = findOrAddBowler(inn, d.bowler);
  const conceded = d.batterRuns + (d.extraType === 'wide' || d.extraType === 'noball' ? d.extras : 0);
  bowler.runs += conceded;
  over.conceded += conceded;
  if (d.extraType === 'wide') bowler.wides += 1;
  if (d.extraType === 'noball') bowler.noballs += 1;
  if (isLegal) {
    bowler.legalBalls += 1;
    if (total === 0) bowler.dots += 1;
    inn.legalBalls += 1;
    over.legalBalls += 1;
  }

  inn.partnership.runs += total;
  if (d.extraType !== 'wide') inn.partnership.balls += 1;

  // Strike rotation from runs actually run (boundaries do not rotate).
  const runsRun =
    d.extraType === 'wide' ? d.extras - 1 : d.extraType === 'bye' || d.extraType === 'legbye' ? d.extras : d.batterRuns;
  const isBoundary = d.batterRuns === 4 || d.batterRuns === 6;
  if (!isBoundary && runsRun % 2 === 1) {
    [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker];
  }

  // Dismissal.
  const result: ApplyResult = { overEnded: null, inningsEnded: null, matchEnded: false };
  let inningsOver = false;
  let allOut = false;
  if (d.wicket) {
    if (inn.freeHitNext && d.wicket.kind !== 'run out') throw new Error('Only run out is possible on a free hit');
    if (d.extraType === 'noball' && d.wicket.kind !== 'run out') throw new Error('Only run out is possible on a no-ball');
    const out = findBatter(inn, d.wicket.playerOut);
    if (out.out) throw new Error(`${out.name} is already out`);
    out.out = true;
    out.howOut = describeDismissal(d.wicket, d.bowler);
    inn.wickets += 1;
    over.wickets += 1;
    if (bowlerGetsWicket(d.wicket)) bowler.wickets += 1;
    inn.fallOfWickets.push({ wicket: inn.wickets, runs: inn.runs, overs: formatOvers(inn.legalBalls), player: out.name });
    inn.partnerships.push({ ...inn.partnership, batters: [...inn.partnership.batters] });

    const team = teamByCode(config, inn.battingTeam);
    const maxWickets = team.players.length - 1;
    if (inn.wickets >= maxWickets) {
      inningsOver = true;
      allOut = true;
      if (inn.striker === out.name) inn.striker = null;
      if (inn.nonStriker === out.name) inn.nonStriker = null;
    } else {
      const next = team.players.find((p) => !inn.batters.some((b) => b.name === p.name));
      if (!next) throw new Error('No batter left to come in');
      inn.batters.push(newBatter(next.name, inn.batters.length + 1));
      const survivor = inn.striker === out.name ? inn.nonStriker : inn.striker;
      if (inn.striker === out.name) inn.striker = next.name;
      else inn.nonStriker = next.name;
      inn.partnership = { batters: [survivor ?? next.name, next.name], runs: 0, balls: 0 };
    }
  }

  inn.freeHitNext = d.extraType === 'noball' || (inn.freeHitNext && !isLegal);
  over.symbols.push(ballSymbol(d));

  // End of over, innings and match.
  const overComplete = isLegal && inn.legalBalls % 6 === 0;
  if (inn.legalBalls >= config.oversPerInnings * 6) inningsOver = true;
  if (inn.target !== null && inn.runs >= inn.target) inningsOver = true;

  if (overComplete || inningsOver) {
    const runs = closeOver(inn, overComplete);
    result.overEnded = {
      game: state.game,
      innings: inn.number,
      over: overIndex,
      runs,
      bucket: bucketFor(runs),
      complete: overComplete,
    };
    if (overComplete && !inningsOver) {
      [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker];
    }
    inn.currentOver = emptyOver(overIndex + 1);
  }

  // Snapshot is taken after rotation so it shows who is on strike for the next ball.
  const score = scoreSnapshot(config, inn, d.bowler);

  if (inningsOver) {
    inn.complete = true;
    // An all-out innings already recorded its last partnership when the wicket fell.
    if (!allOut) inn.partnerships.push({ ...inn.partnership, batters: [...inn.partnership.batters] });
    result.inningsEnded = inn.number;
    if (inn.number === 1) {
      state.innings.push(newInnings(config, 2, inn.bowlingTeam, inn.runs + 1));
    } else {
      state.status = 'complete';
      state.result = matchResult(config, state);
      result.matchEnded = true;
    }
  }

  return {
    game: state.game,
    innings: inn.number,
    over: overIndex,
    ball: ballNumber,
    label: `${overIndex}.${ballNumber}`,
    isLegal,
    isWicket: !!d.wicket,
    runs: total,
    event: classifyEvent(d),
    symbol: ballSymbol(d),
    battingTeam: inn.battingTeam,
    bowlingTeam: inn.bowlingTeam,
    score,
    overComplete,
    inningsComplete: inningsOver,
    matchComplete: result.matchEnded,
    result,
  };
}

export function matchResult(config: MatchConfig, state: MatchState): MatchState['result'] {
  const first = state.innings[0];
  const second = state.innings[1];
  if (!first || !second) return null;
  const chasing = teamByCode(config, second.battingTeam);
  const defending = teamByCode(config, first.battingTeam);
  if (second.target !== null && second.runs >= second.target) {
    const wicketsLeft = chasing.players.length - 1 - second.wickets;
    const ballsLeft = config.oversPerInnings * 6 - second.legalBalls;
    return {
      winner: chasing.code,
      text: `${chasing.name} won by ${wicketsLeft} wicket${wicketsLeft === 1 ? '' : 's'} (${ballsLeft} ball${ballsLeft === 1 ? '' : 's'} left)`,
    };
  }
  if (second.runs === first.runs) return { winner: null, text: 'Match tied' };
  const margin = first.runs - second.runs;
  return { winner: defending.code, text: `${defending.name} won by ${margin} run${margin === 1 ? '' : 's'}` };
}

export type WindowStatus = 'open' | 'locked' | 'invalid';

/** Predictions are open for any over of the current game that has not had a delivery yet. */
export function predictionWindow(config: MatchConfig, state: MatchState, innings: number, over: number): WindowStatus {
  if (!Number.isInteger(innings) || !Number.isInteger(over)) return 'invalid';
  if (innings !== 1 && innings !== 2) return 'invalid';
  if (over < 0 || over >= config.oversPerInnings) return 'invalid';
  if (state.status === 'complete') return 'locked';
  const inn = currentInnings(state);
  if (innings < inn.number) return 'locked';
  if (innings > inn.number) return 'open';
  if (inn.complete) return 'locked';
  return over >= firstOpenOver(inn) ? 'open' : 'locked';
}

function firstOpenOver(inn: InningsState): number {
  const current = Math.floor(inn.legalBalls / 6);
  return inn.currentOver.deliveries > 0 ? current + 1 : current;
}

/** The over fans should be predicting right now (the next one that has not started). */
export function nextOpenOver(config: MatchConfig, state: MatchState): { innings: 1 | 2; over: number } | null {
  if (state.status === 'complete') return null;
  const inn = currentInnings(state);
  const next = firstOpenOver(inn);
  if (next < config.oversPerInnings) return { innings: inn.number, over: next };
  return inn.number === 1 ? { innings: 2, over: 0 } : null;
}

/** Rebuilds a game's state by replaying its deliveries in sequence order. */
export function replayGame(
  config: MatchConfig,
  setup: GameSetup,
  deliveries: Array<Delivery & { seq: number }>,
): MatchState {
  const state = createMatchState(config, setup, 0);
  for (const d of deliveries) {
    applyDelivery(config, state, d);
    state.lastSeq = d.seq;
  }
  return state;
}

export function inningsView(config: MatchConfig, inn: InningsState) {
  return {
    number: inn.number,
    battingTeam: inn.battingTeam,
    bowlingTeam: inn.bowlingTeam,
    runs: inn.runs,
    wickets: inn.wickets,
    overs: formatOvers(inn.legalBalls),
    legalBalls: inn.legalBalls,
    runRate: runRate(inn.runs, inn.legalBalls),
    target: inn.target,
    complete: inn.complete,
    extras: inn.extras,
    fours: inn.fours,
    sixes: inn.sixes,
    striker: inn.striker,
    nonStriker: inn.nonStriker,
    batters: inn.batters.map((b) => ({ ...b, strikeRate: strikeRate(b.runs, b.balls) })),
    bowlers: inn.bowlers.map((b) => ({
      ...b,
      overs: formatOvers(b.legalBalls),
      economy: runRate(b.runs, b.legalBalls),
    })),
    fallOfWickets: inn.fallOfWickets,
    partnership: inn.partnership,
    thisOver: { over: inn.currentOver.index, runs: inn.currentOver.runs, symbols: inn.currentOver.symbols },
    overByOver: inn.overs,
    oversPerInnings: config.oversPerInnings,
  };
}
