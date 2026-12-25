import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, sleep, startServer, TestSocket, type TestServer } from '../helpers.js';

let srv: TestServer;
beforeAll(async () => {
  srv = await startServer({ BALL_INTERVAL_MS: '120' });
  await sleep(1500); // let a few balls exist
});
afterAll(async () => {
  await srv.close();
});

/** Recomputes the scoreboard of the latest game from raw balls, independently of the server. */
function recompute(balls: any[]) {
  const game = Math.max(...balls.map((b) => b.game));
  const inGame = balls.filter((b) => b.game === game);
  const innings = Math.max(...inGame.map((b) => b.innings));
  const inn = inGame.filter((b) => b.innings === innings);
  const runs = inn.reduce((s, b) => s + b.runs, 0);
  const wickets = inn.filter((b) => b.isWicket).length;
  const legal = inn.filter((b) => b.isLegal).length;
  return { game, innings, runs, wickets, legal, last: inn[inn.length - 1] };
}

describe('matches', () => {
  it('lists the always-live demo match', async () => {
    const res = await api(srv, 'GET', '/api/matches');
    expect(res.status).toBe(200);
    const demo = res.body.matches.find((m: any) => m.id === 'demo');
    expect(demo).toBeTruthy();
    expect(demo.status).toBe('live');
  });

  it('returns 404 for an unknown match', async () => {
    expect((await api(srv, 'GET', '/api/matches/nope')).status).toBe(404);
    expect((await api(srv, 'GET', '/api/matches/nope/balls?since=0')).status).toBe(404);
  });
});

describe('GET /api/matches/:id/balls?since=', () => {
  it('returns every ball after seq, in increasing contiguous order', async () => {
    const all = await api(srv, 'GET', '/api/matches/demo/balls?since=0');
    expect(all.status).toBe(200);
    const balls = all.body.balls;
    expect(balls.length).toBeGreaterThan(3);
    balls.forEach((b: any, i: number) => {
      expect(b.type).toBe('ball');
      expect(Number.isInteger(b.seq)).toBe(true);
      if (i > 0) expect(b.seq).toBe(balls[i - 1].seq + 1);
    });

    const mid = balls[Math.floor(balls.length / 2)].seq;
    const after = await api(srv, 'GET', `/api/matches/demo/balls?since=${mid}`);
    expect(after.body.balls.length).toBeGreaterThan(0);
    expect(after.body.balls.every((b: any) => b.seq > mid)).toBe(true);
    expect(after.body.balls[0].seq).toBe(mid + 1);
  });

  it('rejects an invalid since', async () => {
    expect((await api(srv, 'GET', '/api/matches/demo/balls?since=-1')).status).toBe(400);
    expect((await api(srv, 'GET', '/api/matches/demo/balls?since=abc')).status).toBe(400);
  });

  it('keeps a scoreboard that is correct to the ball (legal balls only for overs)', async () => {
    const { body } = await api(srv, 'GET', '/api/matches/demo/balls?since=0');
    const r = recompute(body.balls);
    expect(r.last.score.runs).toBe(r.runs);
    expect(r.last.score.wickets).toBe(r.wickets);
    expect(r.last.score.legalBalls).toBe(r.legal);
    expect(r.last.score.overs).toBe(`${Math.floor(r.legal / 6)}.${r.legal % 6}`);
    const rr = r.legal ? Math.round(((r.runs * 6) / r.legal) * 100) / 100 : 0;
    expect(r.last.score.runRate).toBe(rr);
    // Extras never advance the over count.
    for (const b of body.balls) if (!b.isLegal) expect(['wide', 'noball']).toContain(b.extraType);
  });

  it('exposes the same numbers in the match snapshot', async () => {
    const snap = await api(srv, 'GET', '/api/matches/demo');
    expect(snap.status).toBe(200);
    const { body } = await api(srv, 'GET', `/api/matches/demo/balls?since=${snap.body.lastSeq - 1}`);
    if (body.balls.length === 1 && body.balls[0].game === snap.body.game) {
      const inn = snap.body.innings[body.balls[0].innings - 1];
      expect(inn.runs).toBe(body.balls[0].score.runs);
      expect(inn.wickets).toBe(body.balls[0].score.wickets);
    }
    expect(snap.body.next).toHaveProperty('over');
  });
});

describe('WebSocket /ws?matchId=&since=', () => {
  it('sends every ball as {type:"ball", seq} with increasing seq', async () => {
    const s = new TestSocket(`${srv.wsBase}/ws?matchId=demo`);
    await s.opened;
    await s.waitFor(() => s.balls().length >= 5);
    const seqs = s.balls().map((b) => b.seq);
    seqs.forEach((q, i) => i > 0 && expect(q).toBe(seqs[i - 1]! + 1));
    s.close();
  });

  it('replays missed balls in order before live ones when reconnecting with since', async () => {
    const first = new TestSocket(`${srv.wsBase}/ws?matchId=demo`);
    await first.opened;
    await first.waitFor(() => first.balls().length >= 3);
    const lastSeen = first.balls()[first.balls().length - 1].seq;
    first.close();

    await sleep(900); // the fan is offline for several balls

    const again = new TestSocket(`${srv.wsBase}/ws?matchId=demo&since=${lastSeen}`);
    await again.opened;
    await again.waitFor(() => again.balls().length >= 12);
    const seqs = again.balls().map((b) => b.seq);
    expect(seqs[0]).toBe(lastSeen + 1); // nothing missed
    seqs.forEach((q, i) => i > 0 && expect(q).toBe(seqs[i - 1]! + 1)); // in order, no gaps, no duplicates
    // The replayed burst arrives at once, before the next live ball.
    const replayed = again.messages.filter((m) => m.msg.type === 'ball').slice(0, 5);
    expect(replayed[4]!.at - replayed[0]!.at).toBeLessThan(100);
    again.close();
  });

  it('replays the whole game in order when since=0', async () => {
    const s = new TestSocket(`${srv.wsBase}/ws?matchId=demo&since=0`);
    await s.opened;
    await s.waitFor(() => s.balls().length >= 10);
    const seqs = s.balls().map((b) => b.seq);
    seqs.forEach((q, i) => i > 0 && expect(q).toBe(seqs[i - 1]! + 1));
    s.close();
  });

  it('sends a reset message when since is ahead of the server', async () => {
    const s = new TestSocket(`${srv.wsBase}/ws?matchId=demo&since=99999999`);
    await s.opened;
    await s.waitFor((m) => m.some((x) => x.msg.type === 'reset'));
    await s.waitFor(() => s.balls().length >= 1);
    s.close();
  });

  it('closes with 4404 for an unknown match and 4400 for a bad since', async () => {
    const a = new TestSocket(`${srv.wsBase}/ws?matchId=nope`);
    expect(await a.waitForClose()).toBe(4404);
    const b = new TestSocket(`${srv.wsBase}/ws?matchId=demo&since=-5`);
    expect(await b.waitForClose()).toBe(4400);
  });

  it('fans out every ball to 50 clients within one second', async () => {
    const clients = Array.from({ length: 50 }, () => new TestSocket(`${srv.wsBase}/ws?matchId=demo`));
    await Promise.all(clients.map((c) => c.opened));
    await sleep(2500);
    const start = Math.max(...clients.map((c) => c.balls()[0]?.seq ?? 0));
    const end = Math.min(...clients.map((c) => c.balls()[c.balls().length - 1]?.seq ?? 0));
    expect(end - start).toBeGreaterThanOrEqual(8);
    let worst = 0;
    for (let seq = start; seq <= end; seq++) {
      const arrivals = clients.map((c) => c.messages.find((m) => m.msg.type === 'ball' && m.msg.seq === seq));
      expect(arrivals.every(Boolean)).toBe(true); // every client got every ball
      for (const a of arrivals) worst = Math.max(worst, a!.at - a!.msg.ts); // server bowled -> client received
    }
    expect(worst).toBeLessThan(1000);
    for (const c of clients) c.close();
  });
});
