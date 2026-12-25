import { describe, expect, it } from 'vitest';
import { createRng } from '../../src/cricket/rng.js';
import {
  applyDelivery,
  bucketFor,
  createMatchState,
  currentInnings,
  formatOvers,
  nextOpenOver,
  pointsFor,
  predictionWindow,
  replayGame,
  runRate,
} from '../../src/cricket/scoring.js';
import { BallSimulator, maxOversPerBowler, newGameSetup } from '../../src/cricket/simulator.js';
import { demoMatchConfig } from '../../src/cricket/teams.js';
import type { Delivery, GameSetup } from '../../src/cricket/types.js';

const config = demoMatchConfig(20);
const setup: GameSetup = { game: 1, toss: { winner: 'MUM', decision: 'bat' }, battingFirst: 'MUM' };

function delivery(over: Partial<Delivery>, state = createMatchState(config, setup)): Delivery {
  const inn = currentInnings(state);
  return {
    batter: inn.striker!,
    nonStriker: inn.nonStriker!,
    bowler: 'Manish Pai',
    batterRuns: 0,
    extraType: null,
    extras: 0,
    wicket: null,
    detail: { length: 'full', line: 'outside off', shot: 'defends', direction: null, speedKph: 140 },
    freeHit: false,
    ...over,
  };
}

describe('helpers', () => {
  it('formats overs from legal balls only', () => {
    expect(formatOvers(0)).toBe('0.0');
    expect(formatOvers(5)).toBe('0.5');
    expect(formatOvers(6)).toBe('1.0');
    expect(formatOvers(92)).toBe('15.2');
  });

  it('computes run rate per six legal balls', () => {
    expect(runRate(0, 0)).toBe(0);
    expect(runRate(45, 26)).toBe(10.38);
    expect(runRate(120, 120)).toBe(6);
  });

  it('maps runs to buckets and scores predictions', () => {
    expect([0, 5, 6, 10, 11, 36].map(bucketFor)).toEqual(['0-5', '0-5', '6-10', '6-10', '11+', '11+']);
    expect(pointsFor('6-10', '6-10')).toBe(10);
    expect(pointsFor('0-5', '6-10')).toBe(3);
    expect(pointsFor('11+', '6-10')).toBe(3);
    expect(pointsFor('0-5', '11+')).toBe(0);
  });
});

describe('applyDelivery', () => {
  it('does not count wides and no-balls as legal balls but adds their runs', () => {
    const state = createMatchState(config, setup);
    applyDelivery(config, state, delivery({ batterRuns: 4 }, state));
    applyDelivery(config, state, delivery({ extraType: 'wide', extras: 1 }, state));
    applyDelivery(config, state, delivery({ extraType: 'noball', extras: 1, batterRuns: 2 }, state));
    const d = applyDelivery(config, state, delivery({ extraType: 'legbye', extras: 1 }, state));
    const inn = currentInnings(state);
    expect(inn.legalBalls).toBe(2);
    expect(inn.runs).toBe(4 + 1 + 3 + 1);
    expect(inn.extras).toEqual({ wides: 1, noballs: 1, byes: 0, legbyes: 1, total: 3 });
    expect(d.score.overs).toBe('0.2');
    expect(d.score.runRate).toBe(27);
    const bowler = inn.bowlers.find((b) => b.name === 'Manish Pai')!;
    expect(bowler.runs).toBe(8); // leg-byes are not charged to the bowler
    expect(bowler.legalBalls).toBe(2);
  });

  it('labels extras with the number of the ball they precede', () => {
    const state = createMatchState(config, setup);
    expect(applyDelivery(config, state, delivery({}, state)).label).toBe('0.1');
    expect(applyDelivery(config, state, delivery({ extraType: 'wide', extras: 1 }, state)).label).toBe('0.2');
    expect(applyDelivery(config, state, delivery({}, state)).label).toBe('0.2');
  });

  it('rotates strike on odd runs and at the end of the over', () => {
    const state = createMatchState(config, setup);
    const inn = currentInnings(state);
    const [a, b] = [inn.striker, inn.nonStriker];
    applyDelivery(config, state, delivery({ batterRuns: 1 }, state));
    expect(inn.striker).toBe(b);
    for (let i = 0; i < 5; i++) applyDelivery(config, state, delivery({}, state));
    // 1 run swapped strike, end of over swapped it back.
    expect(inn.striker).toBe(a);
    expect(inn.overs).toHaveLength(1);
  });

  it('brings in the next batter after a wicket and records the fall of wicket', () => {
    const state = createMatchState(config, setup);
    const inn = currentInnings(state);
    const out = inn.striker!;
    const d = applyDelivery(config, state, delivery({ wicket: { kind: 'bowled', playerOut: out, fielder: null } }, state));
    expect(d.isWicket).toBe(true);
    expect(inn.wickets).toBe(1);
    expect(inn.striker).toBe(config.teams[0].players[2]!.name);
    expect(inn.fallOfWickets[0]).toMatchObject({ wicket: 1, runs: 0, overs: '0.1', player: out });
    expect(inn.bowlers[0]!.wickets).toBe(1);
  });

  it('rejects impossible deliveries', () => {
    const state = createMatchState(config, setup);
    expect(() => applyDelivery(config, state, delivery({ batter: 'Nobody' }, state))).toThrow();
    expect(() => applyDelivery(config, state, delivery({ extraType: 'wide', extras: 0 }, state))).toThrow();
    applyDelivery(config, state, delivery({ extraType: 'noball', extras: 1 }, state));
    const inn = currentInnings(state);
    expect(() =>
      applyDelivery(config, state, delivery({ wicket: { kind: 'bowled', playerOut: inn.striker!, fielder: null } }, state)),
    ).toThrow(/free hit/);
  });
});

describe('prediction window', () => {
  it('locks an over as soon as its first ball is bowled', () => {
    const state = createMatchState(config, setup);
    expect(nextOpenOver(config, state)).toEqual({ innings: 1, over: 0 });
    expect(predictionWindow(config, state, 1, 0)).toBe('open');
    applyDelivery(config, state, delivery({}, state));
    expect(predictionWindow(config, state, 1, 0)).toBe('locked');
    expect(predictionWindow(config, state, 1, 1)).toBe('open');
    expect(predictionWindow(config, state, 2, 0)).toBe('open');
    expect(predictionWindow(config, state, 1, 20)).toBe('invalid');
    expect(predictionWindow(config, state, 3, 1)).toBe('invalid');
    expect(nextOpenOver(config, state)).toEqual({ innings: 1, over: 1 });
  });
});

describe('simulated games', () => {
  it('always produce internally consistent scorecards', () => {
    const quota = maxOversPerBowler(config) * 6;
    for (let seed = 1; seed <= 150; seed++) {
      const rng = createRng(seed);
      const sim = new BallSimulator(config, rng);
      const gameSetup = newGameSetup(config, 1, rng);
      const state = createMatchState(config, gameSetup);
      const log: Array<Delivery & { seq: number }> = [];
      const ballRuns = [0, 0];
      let guard = 0;
      while (state.status !== 'complete') {
        const d = sim.next(state);
        const derived = applyDelivery(config, state, d);
        log.push({ ...d, seq: log.length + 1 });
        ballRuns[derived.innings - 1]! += derived.runs;
        if (++guard > 400) throw new Error('game did not finish');
      }

      expect(state.innings).toHaveLength(2);
      state.innings.forEach((inn, i) => {
        expect(inn.complete).toBe(true);
        expect(inn.legalBalls).toBeLessThanOrEqual(120);
        expect(inn.wickets).toBeLessThanOrEqual(10);
        expect(ballRuns[i]).toBe(inn.runs);
        const batRuns = inn.batters.reduce((s, b) => s + b.runs, 0);
        expect(batRuns + inn.extras.total).toBe(inn.runs);
        const bowlerRuns = inn.bowlers.reduce((s, b) => s + b.runs, 0);
        expect(bowlerRuns + inn.extras.byes + inn.extras.legbyes).toBe(inn.runs);
        expect(inn.bowlers.reduce((s, b) => s + b.legalBalls, 0)).toBe(inn.legalBalls);
        for (const b of inn.bowlers) expect(b.legalBalls).toBeLessThanOrEqual(quota);
        for (let o = 1; o < inn.overs.length; o++) expect(inn.overs[o]!.bowler).not.toBe(inn.overs[o - 1]!.bowler);
        expect(inn.overs.reduce((s, o) => s + o.runs, 0)).toBe(inn.runs);
        expect(inn.fallOfWickets).toHaveLength(inn.wickets);
        if (inn.legalBalls < 120 && i === 0) expect(inn.wickets).toBe(10);
      });

      const [first, second] = state.innings;
      expect(second!.target).toBe(first!.runs + 1);
      if (second!.runs >= second!.target!) expect(state.result!.winner).toBe(second!.battingTeam);
      else if (second!.runs < first!.runs) expect(state.result!.winner).toBe(first!.battingTeam);

      // Replaying the log must rebuild exactly the same state (event sourcing).
      const rebuilt = replayGame(config, gameSetup, log);
      expect(rebuilt.innings).toEqual(state.innings);
      expect(rebuilt.result).toEqual(state.result);
    }
  });

  it('produces realistic T20 totals on average', () => {
    const totals: number[] = [];
    for (let seed = 1; seed <= 200; seed++) {
      const rng = createRng(seed * 7919);
      const sim = new BallSimulator(config, rng);
      const state = createMatchState(config, newGameSetup(config, 1, rng));
      while (currentInnings(state).number === 1) applyDelivery(config, state, sim.next(state));
      totals.push(state.innings[0]!.runs);
    }
    const avg = totals.reduce((a, b) => a + b, 0) / totals.length;
    expect(avg).toBeGreaterThan(140);
    expect(avg).toBeLessThan(205);
  });
});
