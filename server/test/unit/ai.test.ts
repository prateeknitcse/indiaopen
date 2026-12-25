import { describe, expect, it } from 'vitest';
import { AskService, REFUSAL, ruleAnswer } from '../../src/ai/ask.js';
import { CommentaryService, templateCommentary, validateCommentary } from '../../src/ai/commentary.js';
import { matchFacts } from '../../src/ai/facts.js';
import { extractNumbers, numbersIn, ungroundedNumbers } from '../../src/ai/grounding.js';
import { LlmClient, type ProviderSpec } from '../../src/ai/llm.js';
import { localModeration, Moderator } from '../../src/ai/moderation.js';
import { SummaryService, summaryFacts, templateSummary } from '../../src/ai/summary.js';
import { createRng } from '../../src/cricket/rng.js';
import { applyDelivery, createMatchState, currentInnings, nextOpenOver } from '../../src/cricket/scoring.js';
import { BallSimulator, newGameSetup } from '../../src/cricket/simulator.js';
import { demoMatchConfig } from '../../src/cricket/teams.js';
import type { Ball, MatchState } from '../../src/cricket/types.js';

const config = demoMatchConfig(20);

/** Simulates a game and returns full Ball objects, exactly as the server builds them. */
function simulate(seed: number, maxBalls = 400): { state: MatchState; balls: Ball[] } {
  const rng = createRng(seed);
  const sim = new BallSimulator(config, rng);
  const state = createMatchState(config, newGameSetup(config, 1, rng));
  const balls: Ball[] = [];
  while (state.status !== 'complete' && balls.length < maxBalls) {
    const d = sim.next(state);
    const r = applyDelivery(config, state, d);
    const ball: Ball = {
      ...d,
      type: 'ball',
      matchId: 'demo',
      seq: balls.length + 1,
      game: r.game,
      innings: r.innings,
      over: r.over,
      ball: r.ball,
      label: r.label,
      isLegal: r.isLegal,
      isWicket: r.isWicket,
      runs: r.runs,
      event: r.event,
      battingTeam: r.battingTeam,
      bowlingTeam: r.bowlingTeam,
      score: r.score,
      overComplete: r.overComplete,
      inningsComplete: r.inningsComplete,
      matchComplete: r.matchComplete,
      symbol: r.symbol,
      next: nextOpenOver(config, state),
      commentary: '',
      commentarySource: 'template',
      ts: Date.now(),
    };
    ball.commentary = templateCommentary(ball);
    balls.push(ball);
  }
  return { state, balls };
}

/** A fake OpenAI-compatible provider. `reply` decides the response for each request. */
function fakeLlm(reply: (body: any, url: string) => { status?: number; json?: unknown; text?: string; headers?: Record<string, string> }, extra: Partial<ProviderSpec> = {}) {
  const calls: Array<{ url: string; body: any }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, body });
    const r = reply(body, url);
    const payload = r.text ?? JSON.stringify(r.json ?? {});
    return new Response(payload, { status: r.status ?? 200, headers: { 'Content-Type': 'application/json', ...(r.headers ?? {}) } });
  }) as unknown as typeof fetch;
  const spec: ProviderSpec = {
    name: 'fake',
    baseUrl: 'https://llm.example/v1',
    apiKey: 'test',
    rpm: 1000,
    extraBody: {},
    prefer: [/flash-lite/],
    defaultModel: 'model-a',
    maxTokensField: 'max_tokens',
    ...extra,
  };
  return { llm: new LlmClient([spec], { timeoutMs: 2000, dailyLimit: 1000, fetchImpl }), calls };
}
const completion = (content: string) => ({ json: { choices: [{ message: { content } }] } });

describe('grounding', () => {
  it('extracts digits, scores and number words', () => {
    expect(extractNumbers('145/3 after 15.2 overs, a half-century and 9.50 rpo')).toEqual(expect.arrayContaining(['145', '3', '15.2', '9.5', '50']));
    expect(extractNumbers('a T20 game')).toEqual([]);
    expect(extractNumbers('SIX! over the ropes')).toEqual(['6']);
  });

  it('flags numbers that are not in the facts', () => {
    const allowed = numbersIn({ score: '145/3', overs: '15.2', batters: [{ runs: 54, strikeRate: 168.75 }] });
    expect(ungroundedNumbers('145/3 after 15.2, Mehta 54 at 168.75', allowed)).toEqual([]);
    expect(ungroundedNumbers('Mehta has 54, his 12th fifty', allowed)).toEqual(expect.arrayContaining(['12', '50']));
  });
});

describe('commentary guardrails', () => {
  const { balls } = simulate(7);
  const find = (pred: (b: Ball) => boolean) => balls.find(pred)!;

  it('accepts a line that matches the ball', () => {
    const four = find((b) => b.batterRuns === 4 && !b.extraType);
    const line = `${four.bowler.split(' ')[1]} to ${four.batter.split(' ')[1]}, FOUR! Driven hard into the gap.`;
    expect(validateCommentary(line, four)).toMatchObject({ ok: true });
  });

  it('rejects invented numbers, events and missing names', () => {
    const dot = find((b) => b.runs === 0 && !b.isWicket && !b.extraType);
    const name = dot.batter.split(' ')[1];
    expect(validateCommentary(`${name} defends, his 47th dot ball of the series`, dot)).toMatchObject({ ok: false });
    expect(validateCommentary(`${name} smashes a SIX into the stands`, dot)).toMatchObject({ ok: false, reason: 'invented six' });
    expect(validateCommentary(`${name} is caught at slip!`, dot)).toMatchObject({ ok: false, reason: 'invented wicket' });
    expect(validateCommentary('What a delivery that was from the bowler', dot)).toMatchObject({ ok: false, reason: 'no player named' });
    const wicket = find((b) => b.isWicket);
    expect(validateCommentary(`${wicket.batter.split(' ')[1]} plays a lovely shot`, wicket)).toMatchObject({ ok: false, reason: 'wicket not mentioned' });
  });

  it('never rejects or moderates its own template lines (no false positives over many balls)', () => {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      for (const b of simulate(seed).balls) {
        expect(validateCommentary(b.commentary, b), b.commentary).toMatchObject({ ok: true });
        expect(localModeration(b.commentary), b.commentary).toBeNull();
      }
    }
  });

  it('batches balls into one model call and only publishes validated lines', async () => {
    const batch = balls.slice(0, 3);
    const good = `${batch[0]!.batter.split(' ')[1]} ${batch[0]!.batterRuns === 0 ? 'defends solidly' : 'works it away'} off ${batch[0]!.bowler.split(' ')[1]}.`;
    const { llm, calls } = fakeLlm(() =>
      completion(
        JSON.stringify({
          lines: [
            { seq: batch[0]!.seq, text: batch[0]!.isWicket ? `${batch[0]!.batter} is out!` : good },
            { seq: batch[1]!.seq, text: 'An invented 99th-over record for the ages' },
          ],
        }),
      ),
    );
    const updates: number[] = [];
    const svc = new CommentaryService(llm, (u) => updates.push(u.seq), { minIntervalMs: 0, gatherMs: 10 });
    for (const b of batch) svc.enqueue({ ...b, ts: Date.now() });
    await new Promise((r) => setTimeout(r, 150));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.response_format).toEqual({ type: 'json_object' });
    expect(updates).toEqual([batch[0]!.seq]);
    expect(svc.status().rejected).toBe(2);
  });
});

describe('moderation', () => {
  it('blocks abuse locally, including obfuscation and Hinglish', () => {
    for (const t of [
      'you are an idiot',
      'F U C K',
      'f.u.c.k off',
      'f*** you',
      'what a sh*t umpire',
      'sh1t team',
      'chut1ya',
      'BEHENCHOD',
      'i will kill you',
      'kys',
      'fuuuuck',
      'go die',
      'the umpire is a clown',
      'go to hell',
      'stfu',
    ]) {
      expect(localModeration(t), t).not.toBeNull();
    }
  });

  it('allows cricket banter and criticism', () => {
    for (const t of [
      'He killed that ball!',
      'Worst over ever, drop him',
      'What a shot',
      'bc he is in form',
      'Scunthorpe fans say hi',
      'Classic Pai, assassin with the new ball',
      'Gandhi Nagar crowd is loud',
      'Desai* 45 (33) on strike',
      'Chef!! cooking with that cover drive',
      'Hell of a catch',
    ]) {
      expect(localModeration(t), t).toBeNull();
    }
  });

  it('uses the model for what the word list cannot judge, and fails open when it is down', async () => {
    const { llm } = fakeLlm((body) => {
      const msg = JSON.parse(body.messages[1].content).message as string;
      return completion(JSON.stringify(msg.includes('umpire') ? { allow: false, category: 'harassment', reason: 'insult' } : { allow: true, category: 'none', reason: 'ok' }));
    });
    const mod = new Moderator(llm, true);
    expect((await mod.check('the umpire is a blind clown who should be ashamed')).allowed).toBe(false);
    expect((await mod.check('lovely cover drive')).allowed).toBe(true);

    const down = fakeLlm(() => ({ status: 503, text: 'unavailable' }));
    const verdict = await new Moderator(down.llm, true).check('lovely cover drive');
    expect(verdict).toMatchObject({ allowed: true, layer: 'local-only' });
  });
});

describe('ask the match: deterministic rules', () => {
  const { state } = simulate(11);
  const f = matchFacts(config, state);
  const allBatters = f.innings.flatMap((i) => i.batting);
  const topRuns = Math.max(...allBatters.map((b) => b.runs));

  it('answers the top scorer with the exact runs', () => {
    const a = ruleAnswer(config, f, 'who is the top scorer?')!;
    const top = allBatters.filter((b) => b.runs === topRuns);
    expect(top.some((b) => a.includes(b.name))).toBe(true);
    expect(a).toContain(String(topRuns));
  });

  it('answers players, sixes and the result from the facts', () => {
    const someone = allBatters.find((b) => b.balls > 5)!;
    const surname = someone.name.split(' ')[1]!;
    expect(ruleAnswer(config, f, `How many runs has ${surname} scored?`)).toContain(`${someone.runs} off ${someone.balls}`);
    const sixes = f.innings.reduce((s, i) => s + i.sixes, 0);
    expect(ruleAnswer(config, f, 'how many sixes so far?')).toContain(`${sixes} sixes`);
    expect(ruleAnswer(config, f, 'who won?')).toContain(state.result!.text);
  });

  it('every rule answer is fully grounded in the facts', () => {
    const allowed = numbersIn(f);
    for (const q of ['top scorer?', 'best bowler?', 'how many fours', 'extras?', 'score?', 'who won?', 'toss?', 'last over?', 'the 5th over?', 'most sixes?', 'top scorer for Mumbai']) {
      const a = ruleAnswer(config, f, q);
      if (a) expect(ungroundedNumbers(a, allowed), `${q} -> ${a}`).toEqual([]);
    }
  });

  it('is correct mid-innings too', () => {
    const live = simulate(12, 50).state;
    const lf = matchFacts(config, live);
    const inn = currentInnings(live);
    expect(ruleAnswer(config, lf, "what's the score")).toContain(`${inn.runs}/${inn.wickets}`);
    expect(ruleAnswer(config, lf, 'what is the required run rate')).toMatch(/no target yet/);
    expect(ruleAnswer(config, lf, 'who is bowling')).toContain(inn.currentOver.bowler ?? inn.lastOverBowler!);
  });
});

describe('ask the match: model path and guardrails', () => {
  const { state } = simulate(13);

  it('refuses out-of-scope questions without calling the model', async () => {
    const { llm, calls } = fakeLlm(() => completion('{"answerable":true,"answer":"Paris"}'));
    const ask = new AskService(llm);
    for (const q of ["What's Rohan Kulkarni's career average?", 'Who will win?', 'Will it rain?']) {
      expect((await ask.answer(config, state, q)).refused, q).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it('returns a grounded model answer and rejects one with an invented number', async () => {
    const inn = state.innings[0]!;
    const truthful = fakeLlm(() => completion(JSON.stringify({ answerable: true, answer: `They hit ${inn.fours} fours in the first innings.` })));
    const ok = await new AskService(truthful.llm).answer(config, state, 'Give me a quick vibe check on the first innings');
    expect(ok).toMatchObject({ source: 'ai', refused: false });

    const liar = fakeLlm(() => completion(JSON.stringify({ answerable: true, answer: 'They hit 987 fours, a tournament record.' })));
    const bad = await new AskService(liar.llm).answer(config, state, 'Describe the batting in general terms please');
    expect(bad.refused).toBe(true);
    expect(bad.answer).not.toMatch(/987/);
  });

  it('refuses when the model says the facts cannot answer, or when it is unavailable', async () => {
    const no = fakeLlm(() => completion('{"answerable":false,"answer":""}'));
    expect((await new AskService(no.llm).answer(config, state, 'What colour are the sight screens?')).answer).toBe(REFUSAL);
    const down = fakeLlm(() => ({ status: 500, text: 'boom' }));
    expect((await new AskService(down.llm).answer(config, state, 'What colour are the sight screens?')).refused).toBe(true);
  });
});

describe('innings summary', () => {
  const { state } = simulate(21);

  it('template summary has exactly three grounded highlights', () => {
    const facts = summaryFacts(config, state, 1);
    const s = templateSummary(facts);
    expect(s.highlights).toHaveLength(3);
    const allowed = numbersIn(facts);
    for (const t of [s.summary, ...s.highlights]) expect(ungroundedNumbers(t, allowed), t).toEqual([]);
  });

  it('falls back to the template when the model invents a number', async () => {
    const { llm } = fakeLlm(() => completion(JSON.stringify({ summary: 'A record 999-run innings.', highlights: ['a', 'bbbbbb', 'cccccc'] })));
    expect((await new SummaryService(llm).summarize(config, state, 1)).source).toBe('template');
  });
});

describe('llm client', () => {
  it('falls through to the next provider on 429 and respects cooldown', async () => {
    let first = 0;
    const fetchImpl = (async (url: string) => {
      if (url.startsWith('https://one')) {
        first += 1;
        return new Response('slow down', { status: 429, headers: { 'retry-after': '30' } });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'hello from two' } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const base = { apiKey: 'k', rpm: 100, extraBody: {}, prefer: [], maxTokensField: 'max_tokens' as const };
    const llm = new LlmClient(
      [
        { ...base, name: 'one', baseUrl: 'https://one/v1', defaultModel: 'm1' },
        { ...base, name: 'two', baseUrl: 'https://two/v1', defaultModel: 'm2' },
      ],
      { timeoutMs: 1000, dailyLimit: 100, fetchImpl },
    );
    expect((await llm.chat({ purpose: 'ask', system: 's', user: 'u' }))?.provider).toBe('two');
    expect((await llm.chat({ purpose: 'ask', system: 's', user: 'u' }))?.provider).toBe('two');
    expect(first).toBe(1); // provider one is cooling down after its 429
  });

  it('recovers from a retired model by picking one from GET /models', async () => {
    const { llm, calls } = fakeLlm(
      (body, url) => {
        if (url.endsWith('/models')) return { json: { data: [{ id: 'models/gemini-9.1-flash-lite-preview' }, { id: 'models/gemini-9.0-flash-lite' }, { id: 'models/gemini-9.0-flash' }] } };
        if (body.model === 'old-model') return { status: 404, text: '{"error":"model old-model not found"}' };
        return completion(`ok:${body.model}`);
      },
      { defaultModel: 'old-model' },
    );
    expect((await llm.chat({ purpose: 'ask', system: 's', user: 'u' }))?.text).toBe('ok:gemini-9.0-flash-lite');
    expect(calls.map((c) => c.url.split('/').pop())).toEqual(['completions', 'models', 'completions']);
  });

  it('retries without JSON mode when the model does not support it', async () => {
    const { llm, calls } = fakeLlm((body) => (body.response_format ? { status: 400, text: 'response_format json_object is not supported' } : completion('{"ok":true}')));
    expect((await llm.chat({ purpose: 'ask', system: 's', user: 'u', json: true }))?.text).toBe('{"ok":true}');
    await llm.chat({ purpose: 'ask', system: 's', user: 'u', json: true });
    expect(calls.map((c) => !!c.body.response_format)).toEqual([true, false, false]);
  });

  it('drops unsupported extra options and retries once', async () => {
    const { llm } = fakeLlm(
      (body) => (body.reasoning_effort ? { status: 400, text: 'unknown field reasoning_effort' } : completion('fine')),
      { extraBody: { reasoning_effort: 'low' } },
    );
    expect((await llm.chat({ purpose: 'ask', system: 's', user: 'u' }))?.text).toBe('fine');
  });

  it('keeps part of the daily budget for interactive features', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ choices: [{ message: { content: 'x' } }] }))) as unknown as typeof fetch;
    const llm = new LlmClient(
      [{ name: 'p', baseUrl: 'https://p/v1', apiKey: 'k', rpm: 1000, extraBody: {}, prefer: [], defaultModel: 'm', maxTokensField: 'max_tokens' }],
      { timeoutMs: 1000, dailyLimit: 10, fetchImpl },
    );
    let commentary = 0;
    for (let i = 0; i < 10; i++) if (await llm.chat({ purpose: 'commentary', system: 's', user: 'u' })) commentary += 1;
    expect(commentary).toBe(6); // 55% of 10, rounded up by the < check
    expect(await llm.chat({ purpose: 'ask', system: 's', user: 'u' })).not.toBeNull();
  });
});
