import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { api, signup, sleep, startServer } from '../helpers.js';

const dir = mkdtempSync(path.join(tmpdir(), 'krikbuzz-recovery-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('restart recovery (persistent storage)', () => {
  it('keeps users, balls and predictions, continues the sequence and rebuilds the scoreboard', async () => {
    const first = await startServer({ DATA_DIR: dir, BALL_INTERVAL_MS: '100' });
    await sleep(1500);
    const fan = await signup(first, 'Survivor');
    const { body: snap } = await api(first, 'GET', '/api/matches/demo');
    const pred = await api(first, 'POST', '/api/matches/demo/predictions', { ...snap.next, bucket: '6-10' }, fan.token);
    const before = (await api(first, 'GET', '/api/matches/demo/balls?since=0')).body.balls;
    await first.close();

    const second = await startServer({ DATA_DIR: dir, BALL_INTERVAL_MS: '100' });
    try {
      // The old token still works: the generated signing secret is stored in the database.
      expect((await api(second, 'GET', '/api/auth/me', undefined, fan.token)).status).toBe(200);

      const last = before[before.length - 1];
      await sleep(600);
      const after = (await api(second, 'GET', '/api/matches/demo/balls?since=0')).body.balls;
      expect(after.find((b: any) => b.seq === last.seq)).toEqual(last); // stored balls are unchanged
      expect(after[after.length - 1].seq).toBeGreaterThan(last.seq); // the loop resumed
      after.forEach((b: any, i: number) => i > 0 && expect(b.seq).toBe(after[i - 1].seq + 1)); // no gap at the restart

      // The rebuilt scoreboard matches the log.
      const game = Math.max(...after.map((b: any) => b.game));
      const inn = after.filter((b: any) => b.game === game);
      const latest = inn[inn.length - 1];
      const sameInnings = inn.filter((b: any) => b.innings === latest.innings);
      expect(latest.score.runs).toBe(sameInnings.reduce((s: number, b: any) => s + b.runs, 0));

      if (pred.status === 201) {
        const mine = await api(second, 'GET', '/api/matches/demo/predictions', undefined, fan.token);
        expect(mine.body.predictions.some((p: any) => p.id === pred.body.prediction.id)).toBe(true);
      }
    } finally {
      await second.close();
    }
  });
});
