// The only view of the match that "Ask the match" and the innings summary are allowed to use.
// Every number here is computed by our code from the stored ball log; the model never does maths.
import { currentInnings, formatOvers, runRate, strikeRate } from '../cricket/scoring.js';
import { teamByCode } from '../cricket/teams.js';
import type { InningsState, MatchConfig, MatchState } from '../cricket/types.js';

const teamName = (config: MatchConfig, code: string) => teamByCode(config, code).name;

export function inningsFacts(config: MatchConfig, inn: InningsState) {
  const played = new Set(inn.batters.map((b) => b.name));
  const best = inn.overs.reduce<InningsState['overs'][number] | null>((m, o) => (!m || o.runs > m.runs ? o : m), null);
  return {
    number: inn.number,
    battingTeam: teamName(config, inn.battingTeam),
    bowlingTeam: teamName(config, inn.bowlingTeam),
    score: `${inn.runs}/${inn.wickets}`,
    runs: inn.runs,
    wickets: inn.wickets,
    overs: formatOvers(inn.legalBalls),
    runRate: runRate(inn.runs, inn.legalBalls),
    complete: inn.complete,
    target: inn.target,
    extras: { wides: inn.extras.wides, noBalls: inn.extras.noballs, byes: inn.extras.byes, legByes: inn.extras.legbyes, total: inn.extras.total },
    fours: inn.fours,
    sixes: inn.sixes,
    batting: inn.batters.map((b) => ({
      name: b.name,
      runs: b.runs,
      balls: b.balls,
      fours: b.fours,
      sixes: b.sixes,
      strikeRate: strikeRate(b.runs, b.balls),
      status: b.out ? (b.howOut ?? 'out') : inn.complete ? 'not out' : b.name === inn.striker || b.name === inn.nonStriker ? 'not out (batting)' : 'not out',
    })),
    yetToBat: teamByCode(config, inn.battingTeam)
      .players.filter((p) => !played.has(p.name))
      .map((p) => p.name),
    bowling: inn.bowlers.map((b) => ({
      name: b.name,
      overs: formatOvers(b.legalBalls),
      maidens: b.maidens,
      runs: b.runs,
      wickets: b.wickets,
      economy: runRate(b.runs, b.legalBalls),
      wides: b.wides,
      noBalls: b.noballs,
      figures: `${b.wickets}/${b.runs}`,
    })),
    fallOfWickets: inn.fallOfWickets.map((f) => ({ wicket: f.wicket, score: `${f.runs}/${f.wicket}`, overs: f.overs, player: f.player })),
    partnerships: [...inn.partnerships, ...(inn.complete ? [] : [inn.partnership])].map((p) => ({ batters: p.batters, runs: p.runs, balls: p.balls })),
    overByOver: inn.overs.map((o) => ({ over: o.over + 1, runs: o.runs, wickets: o.wickets, bowler: o.bowler, complete: o.complete })),
    mostExpensiveOver: best ? { over: best.over + 1, runs: best.runs, bowler: best.bowler } : null,
  };
}

export type InningsFacts = ReturnType<typeof inningsFacts>;

function leaders<T extends { name: string }>(rows: T[], value: (r: T) => number, min = 1): T[] {
  const top = Math.max(...rows.map(value), 0);
  if (top < min) return [];
  return rows.filter((r) => value(r) === top);
}

export function matchFacts(config: MatchConfig, state: MatchState) {
  const innings = state.innings.filter((i) => i.legalBalls > 0 || i.complete || i.currentOver.deliveries > 0).map((i) => inningsFacts(config, i));
  const inn = currentInnings(state);
  const live = state.status === 'live';
  const toss = state.setup.toss;

  const batting = innings.flatMap((i) => i.batting.map((b) => ({ ...b, team: i.battingTeam })));
  const bowling = innings.flatMap((i) => i.bowling.map((b) => ({ ...b, team: i.bowlingTeam })));
  const ballsRemaining = config.oversPerInnings * 6 - inn.legalBalls;
  const striker = inn.batters.find((b) => b.name === inn.striker);
  const nonStriker = inn.batters.find((b) => b.name === inn.nonStriker);
  const bowler = inn.bowlers.find((b) => b.name === (inn.currentOver.bowler ?? inn.lastOverBowler));
  const lastWicket = inn.fallOfWickets[inn.fallOfWickets.length - 1];

  return {
    match: {
      title: config.title,
      venue: config.venue,
      format: config.format,
      oversPerInnings: config.oversPerInnings,
      game: state.game,
      status: live ? 'in progress' : 'complete',
      teams: config.teams.map((t) => t.name),
      toss: `${teamName(config, toss.winner)} won the toss and chose to ${toss.decision}`,
      result: state.result?.text ?? null,
    },
    innings,
    current: live
      ? {
          innings: inn.number,
          battingTeam: teamName(config, inn.battingTeam),
          bowlingTeam: teamName(config, inn.bowlingTeam),
          score: `${inn.runs}/${inn.wickets}`,
          overs: formatOvers(inn.legalBalls),
          runRate: runRate(inn.runs, inn.legalBalls),
          target: inn.target,
          runsNeeded: inn.target === null ? null : Math.max(0, inn.target - inn.runs),
          ballsRemaining,
          requiredRunRate: inn.target === null || ballsRemaining === 0 ? null : runRate(Math.max(0, inn.target - inn.runs), ballsRemaining),
          striker: striker ? { name: striker.name, runs: striker.runs, balls: striker.balls } : null,
          nonStriker: nonStriker ? { name: nonStriker.name, runs: nonStriker.runs, balls: nonStriker.balls } : null,
          bowler: bowler ? { name: bowler.name, overs: formatOvers(bowler.legalBalls), runs: bowler.runs, wickets: bowler.wickets } : null,
          thisOver: { over: inn.currentOver.index + 1, runs: inn.currentOver.runs, balls: inn.currentOver.symbols },
          partnership: { batters: inn.partnership.batters, runs: inn.partnership.runs, balls: inn.partnership.balls },
          lastWicket: lastWicket ? { player: lastWicket.player, score: `${lastWicket.runs}/${lastWicket.wicket}`, overs: lastWicket.overs } : null,
        }
      : null,
    leaders: {
      topScorers: leaders(batting, (b) => b.runs).map((b) => ({ name: b.name, team: b.team, runs: b.runs, balls: b.balls })),
      bestBowlers: leaders(bowling, (b) => b.wickets)
        .sort((a, b) => a.runs - b.runs)
        .map((b) => ({ name: b.name, team: b.team, wickets: b.wickets, runs: b.runs, overs: b.overs })),
      mostSixes: leaders(batting, (b) => b.sixes).map((b) => ({ name: b.name, team: b.team, sixes: b.sixes })),
      mostFours: leaders(batting, (b) => b.fours).map((b) => ({ name: b.name, team: b.team, fours: b.fours })),
      totalSixes: innings.reduce((s, i) => s + i.sixes, 0),
      totalFours: innings.reduce((s, i) => s + i.fours, 0),
    },
  };
}

export type MatchFacts = ReturnType<typeof matchFacts>;
