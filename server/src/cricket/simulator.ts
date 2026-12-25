// Generates plausible T20 deliveries. It only decides "what happened"; the scoring
// reducer then validates the delivery and derives every number from it.
import { currentInnings } from './scoring.js';
import { pick, type Rng, weighted } from './rng.js';
import { otherTeam, teamByCode } from './teams.js';
import type { Delivery, DeliveryDetail, GameSetup, InningsState, MatchConfig, MatchState, Player, WicketInfo, WicketKind } from './types.js';

type Outcome = 'dot' | 'one' | 'two' | 'three' | 'four' | 'six' | 'wicket' | 'wide' | 'noball' | 'bye' | 'legbye';

const BASE: Record<Outcome, number> = {
  dot: 0.34,
  one: 0.36,
  two: 0.075,
  three: 0.008,
  four: 0.11,
  six: 0.05,
  wicket: 0.046,
  wide: 0.032,
  noball: 0.007,
  bye: 0.006,
  legbye: 0.011,
};

export function maxOversPerBowler(config: MatchConfig): number {
  return Math.max(1, Math.ceil(config.oversPerInnings / 5));
}

export function newGameSetup(config: MatchConfig, game: number, rng: Rng): GameSetup {
  const winner = pick(rng, config.teams).code;
  const decision = rng() < 0.6 ? 'bowl' : 'bat';
  const battingFirst = decision === 'bat' ? winner : otherTeam(config, winner).code;
  return { game, toss: { winner, decision }, battingFirst };
}

export class BallSimulator {
  constructor(
    private readonly config: MatchConfig,
    private readonly rng: Rng,
  ) {}

  next(state: MatchState): Delivery {
    if (state.status === 'complete') throw new Error('Cannot bowl in a completed match');
    const inn = currentInnings(state);
    if (!inn.striker || !inn.nonStriker) throw new Error('No batters at the crease');
    const battingTeam = teamByCode(this.config, inn.battingTeam);
    const bowlingTeam = teamByCode(this.config, inn.bowlingTeam);
    const striker = battingTeam.players.find((p) => p.name === inn.striker)!;
    const bowlerName = this.chooseBowler(inn, bowlingTeam.players);
    const bowler = bowlingTeam.players.find((p) => p.name === bowlerName)!;

    const outcome = weighted(this.rng, this.weights(inn, striker, bowler));
    return this.buildDelivery(inn, outcome, striker, bowler, bowlingTeam.players);
  }

  private chooseBowler(inn: InningsState, squad: Player[]): string {
    if (inn.currentOver.bowler) return inn.currentOver.bowler;
    const quota = maxOversPerBowler(this.config) * 6;
    const bowlers = squad.filter((p) => p.bowl);
    const spent = (name: string) => inn.bowlers.find((b) => b.name === name)?.legalBalls ?? 0;
    let eligible = bowlers.filter((p) => p.name !== inn.lastOverBowler && spent(p.name) < quota);
    if (eligible.length === 0) eligible = squad.filter((p) => p.name !== inn.lastOverBowler);
    const table: Record<string, number> = {};
    for (const p of eligible) {
      const remaining = Math.max(1, (quota - spent(p.name)) / 6);
      table[p.name] = (p.bowl?.skill ?? 0.3) * remaining * remaining;
    }
    return weighted(this.rng, table);
  }

  private weights(inn: InningsState, striker: Player, bowler: Player): Record<Outcome, number> {
    const w = { ...BASE };
    const overs = this.config.oversPerInnings;
    const over = Math.floor(inn.legalBalls / 6);
    const powerplay = over < Math.max(1, Math.round(overs * 0.3));
    const death = over >= Math.floor(overs * 0.8);

    if (powerplay) {
      w.four *= 1.3;
      w.wicket *= 0.9;
      w.dot *= 1.05;
    } else if (death) {
      w.four *= 1.2;
      w.six *= 1.7;
      w.two *= 1.3;
      w.wicket *= 1.45;
      w.dot *= 0.8;
    } else {
      w.one *= 1.12;
      w.four *= 0.85;
      w.six *= 0.9;
    }

    const batSkill = striker.bat;
    const bowlSkill = bowler.bowl?.skill ?? 0.35;
    const boundary = (0.55 + batSkill * 0.65) * (1.45 - bowlSkill * 0.6);
    w.four *= boundary;
    w.six *= boundary;
    w.wicket *= (1.65 - batSkill) * (0.55 + bowlSkill * 0.6);

    if (inn.target !== null) {
      const ballsLeft = overs * 6 - inn.legalBalls;
      const need = inn.target - inn.runs;
      const rrr = ballsLeft > 0 ? (need * 6) / ballsLeft : 36;
      if (rrr > 10) {
        w.four *= 1.2;
        w.six *= 1.35;
        w.wicket *= 1.3;
      } else if (rrr < 6) {
        w.one *= 1.15;
        w.six *= 0.8;
        w.wicket *= 0.85;
      }
    }

    if (inn.freeHitNext) {
      w.wicket = 0.004; // only a run out is possible
      w.six *= 1.6;
      w.four *= 1.3;
    }
    return w;
  }

  private buildDelivery(inn: InningsState, outcome: Outcome, striker: Player, bowler: Player, fielders: Player[]): Delivery {
    const base = { batter: inn.striker!, nonStriker: inn.nonStriker!, bowler: bowler.name, freeHit: inn.freeHitNext };
    const kind = bowler.bowl?.type ?? 'pace';
    switch (outcome) {
      case 'wide': {
        const extras = weighted(this.rng, { one: 0.9, two: 0.05, five: 0.05 });
        return {
          ...base,
          batterRuns: 0,
          extraType: 'wide',
          extras: extras === 'one' ? 1 : extras === 'two' ? 2 : 5,
          wicket: null,
          detail: this.detail(kind, 'wide', extras === 'five' ? 4 : 0),
        };
      }
      case 'noball': {
        const runs = weighted(this.rng, { r0: 0.35, r1: 0.35, r2: 0.1, r4: 0.12, r6: 0.08 });
        const batterRuns = Number(runs.slice(1));
        return { ...base, batterRuns, extraType: 'noball', extras: 1, wicket: null, detail: this.detail(kind, 'noball', batterRuns) };
      }
      case 'bye':
      case 'legbye': {
        const extras = weighted(this.rng, { one: 0.75, two: 0.1, four: 0.15 });
        const n = extras === 'one' ? 1 : extras === 'two' ? 2 : 4;
        return { ...base, batterRuns: 0, extraType: outcome, extras: n, wicket: null, detail: this.detail(kind, outcome, 0) };
      }
      case 'wicket':
        return this.wicketDelivery(inn, base, striker, bowler, fielders, kind);
      default: {
        const batterRuns = { dot: 0, one: 1, two: 2, three: 3, four: 4, six: 6 }[outcome];
        return { ...base, batterRuns, extraType: null, extras: 0, wicket: null, detail: this.detail(kind, 'runs', batterRuns) };
      }
    }
  }

  private wicketDelivery(
    inn: InningsState,
    base: Pick<Delivery, 'batter' | 'nonStriker' | 'bowler' | 'freeHit'>,
    striker: Player,
    bowler: Player,
    fielders: Player[],
    kind: 'pace' | 'spin',
  ): Delivery {
    const keeper = fielders.find((p) => p.role === 'wk') ?? fielders[0]!;
    let wicketKind: WicketKind = inn.freeHitNext
      ? 'run out'
      : weighted(this.rng, {
          caught: 0.6,
          bowled: 0.18,
          lbw: 0.13,
          'run out': 0.05,
          stumped: kind === 'spin' ? 0.05 : 0,
        } as Record<WicketKind, number>);

    let wicket: WicketInfo;
    let batterRuns = 0;
    switch (wicketKind) {
      case 'caught': {
        const roll = this.rng();
        const fielder = roll < 0.06 ? bowler : roll < 0.28 ? keeper : pick(this.rng, fielders.filter((p) => p.name !== bowler.name));
        wicket = { kind: 'caught', playerOut: striker.name, fielder: fielder.name };
        break;
      }
      case 'stumped':
        wicket = { kind: 'stumped', playerOut: striker.name, fielder: keeper.name };
        break;
      case 'run out': {
        const fielder = pick(this.rng, fielders);
        const nonStrikerOut = this.rng() < 0.4;
        batterRuns = this.rng() < 0.5 ? 1 : 0;
        // After one completed run the batters have swapped ends, which the reducer applies first.
        wicket = { kind: 'run out', playerOut: nonStrikerOut ? base.nonStriker : base.batter, fielder: fielder.name };
        break;
      }
      default:
        wicketKind = wicketKind === 'lbw' ? 'lbw' : 'bowled';
        wicket = { kind: wicketKind, playerOut: striker.name, fielder: null };
    }
    return { ...base, batterRuns, extraType: null, extras: 0, wicket, detail: this.detail(kind, wicket.kind, batterRuns) };
  }

  private detail(kind: 'pace' | 'spin', what: string, runs: number): DeliveryDetail {
    const r = this.rng;
    const speedKph = kind === 'pace' ? Math.round(128 + r() * 22) : Math.round(82 + r() * 16);
    const lengths = kind === 'pace' ? ['yorker', 'full', 'good length', 'back of a length', 'short'] : ['full', 'flighted', 'good length', 'quicker and flatter', 'short'];
    const lines = ['outside off', 'on off stump', 'on middle', 'on the pads', 'wide outside off'];
    const any = { length: pick(r, lengths), line: pick(r, lines), speedKph };
    switch (what) {
      case 'wide':
        return { ...any, line: pick(r, ['wide outside off', 'down the leg side']), shot: 'leaves it', direction: runs === 4 ? 'fine leg' : null };
      case 'noball':
        return { ...any, length: kind === 'pace' ? 'full toss above the waist' : 'overstepped', shot: runs >= 4 ? 'swings hard' : 'pushes', direction: runs > 0 ? pick(r, ['mid-wicket', 'long-on', 'cover']) : null };
      case 'bye':
        return { ...any, shot: 'misses', direction: 'past the keeper' };
      case 'legbye':
        return { ...any, line: 'on the pads', shot: 'off the pad', direction: pick(r, ['fine leg', 'square leg']) };
      case 'caught':
        return { ...any, shot: pick(r, ['edges it', 'mistimes the loft', 'top-edges the pull', 'slices the drive']), direction: pick(r, ['slip', 'deep mid-wicket', 'long-off', 'point', 'fine leg', 'cover']) };
      case 'bowled':
        return { ...any, length: pick(r, ['yorker', 'full', 'good length']), shot: pick(r, ['misses', 'plays inside the line', 'drags on']), direction: null };
      case 'lbw':
        return { ...any, line: pick(r, ['on middle', 'on the pads', 'on off stump']), shot: 'misses and is struck on the pad', direction: null };
      case 'stumped':
        return { ...any, length: 'flighted', shot: 'charges down and misses', direction: null };
      case 'run out':
        return { ...any, shot: 'pushes and sets off', direction: pick(r, ['cover', 'mid-wicket', 'point', 'mid-on']) };
      default:
        if (runs === 6) return { ...any, length: pick(r, ['full', 'short', 'good length']), shot: pick(r, ['lofts', 'slogs', 'pulls', 'launches', 'sweeps']), direction: pick(r, ['long-on', 'long-off', 'deep mid-wicket', 'cow corner', 'over extra cover', 'fine leg']) };
        if (runs === 4) return { ...any, shot: pick(r, ['drives', 'cuts', 'pulls', 'flicks', 'glances', 'punches']), direction: pick(r, ['cover', 'point', 'mid-wicket', 'square leg', 'fine leg', 'straight', 'third man']) };
        if (runs === 0) return { ...any, shot: pick(r, ['defends', 'leaves it', 'is beaten', 'blocks', 'pushes to the fielder']), direction: null };
        return { ...any, shot: pick(r, ['pushes', 'nudges', 'flicks', 'dabs', 'works']), direction: pick(r, ['cover', 'mid-wicket', 'point', 'square leg', 'mid-on', 'mid-off', 'third man']) };
    }
  }
}
