import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pointsFor, bucketFor } from '../../src/cricket/scoring.js';
import { adminToken, api, signup, sleep, startServer, TestSocket, type TestServer } from '../helpers.js';

let srv: TestServer;
let admin: string;

beforeAll(async () => {
  srv = await startServer({ BALL_INTERVAL_MS: '150' });
  admin = await adminToken(srv);
  await sleep(1200);
});
afterAll(async () => {
  await srv.close();
});

const pause = (seconds = 30) => api(srv, 'POST', '/api/matches/demo/simulate', { action: 'pause', seconds }, admin);
const resume = () => api(srv, 'POST', '/api/matches/demo/simulate', { action: 'resume' }, admin);

describe('predictions', () => {
  it('requires auth and validates the body', async () => {
    const fan = await signup(srv);
    expect((await api(srv, 'POST', '/api/matches/demo/predictions', { innings: 1, over: 3, bucket: '0-5' })).status).toBe(401);
    expect((await api(srv, 'POST', '/api/matches/demo/predictions', { innings: 1, over: 3, bucket: '5-10' }, fan.token)).status).toBe(400);
    expect((await api(srv, 'POST', '/api/matches/demo/predictions', { innings: 1, over: 99, bucket: '0-5' }, fan.token)).status).toBe(400);
    expect((await api(srv, 'POST', '/api/matches/demo/predictions', { innings: 3, over: 1, bucket: '0-5' }, fan.token)).status).toBe(400);
  });

  it('locks overs that have started, allows one prediction per fan per over, and scores 10/3/0', async () => {
    const fans = [await signup(srv, 'Low'), await signup(srv, 'Mid'), await signup(srv, 'High')];
    const buckets = ['0-5', '6-10', '11+'] as const;
    const listener = new TestSocket(`${srv.wsBase}/ws?matchId=demo`);
    await listener.opened;

    await pause();
    const snap = await api(srv, 'GET', '/api/matches/demo');
    const { innings, over } = snap.body.next;
    const game = snap.body.game;
    for (let i = 0; i < 3; i++) {
      const res = await api(srv, 'POST', '/api/matches/demo/predictions', { innings, over, bucket: buckets[i] }, fans[i]!.token);
      expect(res.status).toBe(201);
      expect(res.body.prediction).toMatchObject({ innings, over, bucket: buckets[i], status: 'pending' });
    }
    // One prediction per fan per over, even when trying to change it.
    const dup = await api(srv, 'POST', '/api/matches/demo/predictions', { innings, over, bucket: '11+' }, fans[0]!.token);
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('ALREADY_PREDICTED');

    // An over that already has a ball is locked.
    const { body: latest } = await api(srv, 'GET', `/api/matches/demo/balls?since=${snap.body.lastSeq - 1}`);
    const lastBall = latest.balls[latest.balls.length - 1];
    const locked = await api(srv, 'POST', '/api/matches/demo/predictions', { innings: lastBall.innings, over: lastBall.over, bucket: '0-5' }, fans[1]!.token);
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('PREDICTION_LOCKED');
    await resume();

    // Wait until that over has been bowled and scored.
    await listener.waitFor((m) => m.some((x) => x.msg.type === 'over' && x.msg.game === game && x.msg.innings === innings && x.msg.over === over), 20_000);
    const overEvent = listener.messages.find((x) => x.msg.type === 'over' && x.msg.game === game && x.msg.innings === innings && x.msg.over === over)!.msg;

    // Independently recompute the runs in that over from the stored balls.
    const { body } = await api(srv, 'GET', '/api/matches/demo/balls?since=0');
    const overBalls = body.balls.filter((b: any) => b.game === game && b.innings === innings && b.over === over);
    const runs = overBalls.reduce((s: number, b: any) => s + b.runs, 0);
    expect(overEvent.runs).toBe(runs);
    const actual = bucketFor(runs);

    // The over is locked once it has started, even for a brand-new fan.
    const late = await signup(srv, 'Late');
    expect((await api(srv, 'POST', '/api/matches/demo/predictions', { innings, over, bucket: actual }, late.token)).status).toBe(409);

    await sleep(300);
    const board = await api(srv, 'GET', '/api/matches/demo/leaderboard?limit=500', undefined, fans[0]!.token);
    expect(board.status).toBe(200);
    for (let i = 0; i < 3; i++) {
      const entry = board.body.leaderboard.find((e: any) => e.userId === fans[i]!.user.id);
      expect(entry, `leaderboard entry for ${buckets[i]}`).toBeTruthy();
      expect(entry.points).toBe(pointsFor(buckets[i]!, actual));
    }
    expect(board.body.me.userId).toBe(fans[0]!.user.id);
    // Sorted by points, ranks are consistent.
    const pts = board.body.leaderboard.map((e: any) => e.points);
    expect([...pts].sort((a, b) => b - a)).toEqual(pts);

    const mine = await api(srv, 'GET', '/api/matches/demo/predictions', undefined, fans[1]!.token);
    expect(mine.body.predictions[0]).toMatchObject({ innings, over, status: 'scored', points: pointsFor('6-10', actual) });
    listener.close();
  });

  it('handles a burst of concurrent duplicate predictions with exactly one winner', async () => {
    const fan = await signup(srv, 'Burst');
    await pause();
    const { body: snap } = await api(srv, 'GET', '/api/matches/demo');
    const results = await Promise.all(
      Array.from({ length: 8 }, () => api(srv, 'POST', '/api/matches/demo/predictions', { ...snap.next, bucket: '6-10' }, fan.token)),
    );
    await resume();
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(7);
  });
});

describe('fan chat', () => {
  it('delivers messages in realtime to every fan of the match', async () => {
    const fan = await signup(srv, 'Chatty');
    const listener = new TestSocket(`${srv.wsBase}/ws?matchId=demo`);
    await listener.opened;
    const text = `What a shot! ${Date.now()}`;
    const sent = Date.now();
    const res = await api(srv, 'POST', '/api/matches/demo/chat', { text }, fan.token);
    expect(res.status).toBe(201);
    expect(res.body.message).toMatchObject({ text, user: { id: fan.user.id } });
    await listener.waitFor((m) => m.some((x) => x.msg.type === 'chat' && x.msg.message.text === text));
    const got = listener.messages.find((x) => x.msg.type === 'chat' && x.msg.message.text === text)!;
    expect(got.at - sent).toBeLessThan(1000);
    const history = await api(srv, 'GET', '/api/matches/demo/chat');
    expect(history.body.messages.some((m: any) => m.text === text)).toBe(true);
    listener.close();
  });

  it('requires auth and a non-empty message', async () => {
    const fan = await signup(srv);
    expect((await api(srv, 'POST', '/api/matches/demo/chat', { text: 'hi' })).status).toBe(401);
    expect((await api(srv, 'POST', '/api/matches/demo/chat', { text: '   ' }, fan.token)).status).toBe(400);
    expect((await api(srv, 'POST', '/api/matches/demo/chat', { text: 'x'.repeat(281) }, fan.token)).status).toBe(400);
  });

  it('rate limits to 5 messages per 10 seconds', async () => {
    const fan = await signup(srv, 'Spammy');
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 6; i++) {
      const res = await api(srv, 'POST', '/api/matches/demo/chat', { text: `message number ${i}` }, fan.token);
      statuses.push(res.status);
      if (res.status === 429) retryAfter = res.headers.get('retry-after');
    }
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
    expect(Number(retryAfter)).toBeGreaterThan(0);
  });

  it('blocks abuse with 422 (including obfuscated and Hinglish abuse) but allows cricket banter', async () => {
    const fan = await signup(srv, 'Mixed');
    for (const text of ['you are an idiot', 'f.u.c.k this umpire', 'chut1ya bowler', 'I will kill you', 'what a sh1t']) {
      const res = await api(srv, 'POST', '/api/matches/demo/chat', { text }, fan.token);
      expect(res.status, text).toBe(422);
      expect(res.body.code).toBe('MODERATION_BLOCKED');
    }
    for (const text of ['He absolutely killed that delivery!', 'Worst over of the season, drop him', 'Shot! Mehta smashed it']) {
      expect((await api(srv, 'POST', '/api/matches/demo/chat', { text }, fan.token)).status, text).toBe(201);
    }
    const history = await api(srv, 'GET', '/api/matches/demo/chat?limit=200');
    expect(history.body.messages.some((m: any) => /idiot|kill you/.test(m.text))).toBe(false);
  });

  it('does not count blocked messages toward the rate limit', async () => {
    const fan = await signup(srv, 'Reformed');
    expect((await api(srv, 'POST', '/api/matches/demo/chat', { text: 'bhenchod' }, fan.token)).status).toBe(422);
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await api(srv, 'POST', '/api/matches/demo/chat', { text: `clean ${i}` }, fan.token)).status);
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
  });
});

describe('ask the match', () => {
  it('answers "who is the top scorer?" from stored data', async () => {
    await pause();
    const { body } = await api(srv, 'GET', '/api/matches/demo/balls?since=0');
    const game = Math.max(...body.balls.map((b: any) => b.game));
    const runs = new Map<string, number>();
    for (const b of body.balls.filter((x: any) => x.game === game)) runs.set(b.batter, (runs.get(b.batter) ?? 0) + b.batterRuns);
    const top = Math.max(...runs.values());
    const leaders = [...runs].filter(([, r]) => r === top).map(([n]) => n);

    const res = await api(srv, 'POST', '/api/matches/demo/ask', { question: 'Who is the top scorer?' });
    await resume();
    expect(res.status).toBe(200);
    expect(typeof res.body.answer).toBe('string');
    if (top > 0) {
      expect(leaders.some((n) => res.body.answer.includes(n))).toBe(true);
      expect(res.body.answer).toContain(String(top));
    }
    expect(res.body.refused).toBe(false);
  });

  it('answers the score with the exact numbers', async () => {
    await pause();
    const { body: snap } = await api(srv, 'GET', '/api/matches/demo');
    const res = await api(srv, 'POST', '/api/matches/demo/ask', { question: "What's the score?" });
    await resume();
    const inn = snap.innings[snap.innings.length - 1];
    if (inn.legalBalls > 0) expect(res.body.answer).toContain(`${inn.runs}/${inn.wickets}`);
  });

  it('refuses what the match data cannot answer instead of inventing it', async () => {
    for (const question of ['What is the capital of France?', "What is Rohan Kulkarni's career average?", 'Who will win this match?', 'What is the weather like?']) {
      const res = await api(srv, 'POST', '/api/matches/demo/ask', { question });
      expect(res.status, question).toBe(200);
      expect(res.body.refused, question).toBe(true);
      expect(res.body.answer, question).toMatch(/can't|cannot/i);
      expect(res.body.answer, question).not.toMatch(/\d/);
    }
  });

  it('validates the question', async () => {
    expect((await api(srv, 'POST', '/api/matches/demo/ask', {})).status).toBe(400);
    expect((await api(srv, 'POST', '/api/matches/demo/ask', { question: 'x'.repeat(301) })).status).toBe(400);
  });
});

describe('admin simulate', () => {
  it('bowls balls on demand and starts new games', async () => {
    const before = await api(srv, 'GET', '/api/matches/demo');
    const step = await api(srv, 'POST', '/api/matches/demo/simulate', { action: 'step', balls: 3 }, admin);
    expect(step.status).toBe(200);
    expect(step.body.balls).toHaveLength(3);
    const seqs = step.body.balls.map((b: any) => b.seq);
    expect(seqs[1]).toBe(seqs[0] + 1);
    expect(seqs[0]).toBeGreaterThan(before.body.lastSeq);

    const fresh = await api(srv, 'POST', '/api/matches/demo/simulate', { action: 'new-game' }, admin);
    expect(fresh.status).toBe(200);
    const after = await api(srv, 'GET', '/api/matches/demo');
    expect(after.body.game).toBeGreaterThan(before.body.game);

    expect((await api(srv, 'POST', '/api/matches/demo/simulate', { action: 'speed' }, admin)).status).toBe(400);
    expect((await api(srv, 'POST', '/api/matches/demo/simulate', { action: 'speed', intervalMs: 100 }, admin)).status).toBe(400);
    expect((await api(srv, 'POST', '/api/matches/demo/simulate', { action: 'speed', intervalMs: 200 }, admin)).status).toBe(200);
  });
});
