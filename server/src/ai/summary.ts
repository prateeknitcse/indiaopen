// Innings summary with three highlights, written when an innings ends. Same guardrail as
// "Ask the match": the model sees computed facts only, and any number it adds is rejected.
import type { MatchConfig, MatchState } from '../cricket/types.js';
import { log } from '../log.js';
import { ordinal } from '../util.js';
import { inningsFacts } from './facts.js';
import { cleanLine, numbersIn, ungroundedNumbers } from './grounding.js';
import { extractJson, type LlmClient } from './llm.js';

export interface SummaryResult {
  summary: string;
  highlights: string[];
  source: 'ai' | 'template';
}

export function summaryFacts(config: MatchConfig, state: MatchState, innings: 1 | 2) {
  const inn = state.innings[innings - 1];
  if (!inn) throw new Error(`No innings ${innings}`);
  const facts = inningsFacts(config, inn);
  const batting = [...facts.batting].sort((a, b) => b.runs - a.runs || a.balls - b.balls).slice(0, 3);
  const bowling = [...facts.bowling].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs).slice(0, 3);
  const biggest = [...facts.partnerships].sort((a, b) => b.runs - a.runs)[0] ?? null;
  return {
    innings,
    battingTeam: facts.battingTeam,
    bowlingTeam: facts.bowlingTeam,
    score: facts.score,
    overs: facts.overs,
    runRate: facts.runRate,
    target: facts.target,
    fours: facts.fours,
    sixes: facts.sixes,
    extras: facts.extras.total,
    topBatters: batting.map((b) => ({ name: b.name, runs: b.runs, balls: b.balls, fours: b.fours, sixes: b.sixes, status: b.status })),
    topBowlers: bowling.map((b) => ({ name: b.name, figures: b.figures, overs: b.overs, economy: b.economy })),
    mostExpensiveOver: facts.mostExpensiveOver,
    biggestPartnership: biggest,
    wicketsFell: facts.fallOfWickets.map((w) => `${w.player} at ${w.score} (${w.overs} ov)`),
    nextTarget: innings === 1 ? facts.runs + 1 : null,
    result: innings === 2 ? (state.result?.text ?? null) : null,
  };
}

export type SummaryFacts = ReturnType<typeof summaryFacts>;

export function templateSummary(f: SummaryFacts): SummaryResult {
  const first = `${f.battingTeam} ${f.innings === 1 ? 'posted' : 'finished on'} ${f.score} in ${f.overs} overs at ${f.runRate} an over`;
  const second = f.innings === 1 ? `${f.bowlingTeam} need ${f.nextTarget} to win.` : `${f.result ?? 'The match is over'}.`;
  const highlights: string[] = [];
  const bat = f.topBatters[0];
  if (bat) highlights.push(`${bat.name} top-scored with ${bat.runs} off ${bat.balls} balls (${bat.fours} fours, ${bat.sixes} sixes).`);
  const bowl = f.topBowlers[0];
  if (bowl) highlights.push(`${bowl.name} led the attack with ${bowl.figures} from ${bowl.overs} overs.`);
  if (f.mostExpensiveOver) {
    highlights.push(`The ${ordinal(f.mostExpensiveOver.over)} over, from ${f.mostExpensiveOver.bowler}, went for ${f.mostExpensiveOver.runs} runs.`);
  }
  if (highlights.length < 3 && f.biggestPartnership) highlights.push(`Best stand: ${f.biggestPartnership.batters.join(' and ')} added ${f.biggestPartnership.runs}.`);
  while (highlights.length < 3) highlights.push(`${f.fours} fours and ${f.sixes} sixes in the innings.`);
  return { summary: `${first}. ${second}`, highlights: highlights.slice(0, 3), source: 'template' };
}

const SYSTEM = `You write the innings report for a live cricket app.
Use only the JSON facts. Copy numbers exactly; never calculate, round or add any number, record or history that is not in the facts.
Write "summary" as two short sentences, and "highlights" as exactly three one-line highlights (each under 20 words).
Reply with JSON only: {"summary": "...", "highlights": ["...", "...", "..."]}`;

export class SummaryService {
  constructor(private readonly llm: LlmClient) {}

  async summarize(config: MatchConfig, state: MatchState, innings: 1 | 2): Promise<SummaryResult> {
    const facts = summaryFacts(config, state, innings);
    const fallback = templateSummary(facts);
    if (!this.llm.enabled) return fallback;
    const res = await this.llm.chat({ purpose: 'summary', system: SYSTEM, user: JSON.stringify(facts), json: true, temperature: 0.4, maxTokens: 900 });
    const parsed = res ? extractJson<{ summary?: unknown; highlights?: unknown }>(res.text) : null;
    if (!parsed || typeof parsed.summary !== 'string' || !Array.isArray(parsed.highlights) || parsed.highlights.length !== 3) {
      this.llm.recordFallback('summary');
      return fallback;
    }
    const summary = cleanLine(parsed.summary, 400);
    const highlights = parsed.highlights.map((h) => cleanLine(String(h), 160));
    const allowed = numbersIn(facts);
    const bad = [summary, ...highlights].flatMap((t) => ungroundedNumbers(t, allowed));
    if (bad.length > 0 || highlights.some((h) => h.length < 5)) {
      log.info('innings summary rejected by grounding check', { ungrounded: bad });
      this.llm.recordFallback('summary');
      return fallback;
    }
    return { summary, highlights, source: 'ai' };
  }
}
