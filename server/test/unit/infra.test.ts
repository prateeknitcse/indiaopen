import { describe, expect, it } from 'vitest';
import { hashPassword, needsRehash, verifyPassword } from '../../src/auth/password.js';
import { TokenService } from '../../src/auth/tokens.js';
import { pickModel, extractJson } from '../../src/ai/llm.js';
import { MemoryRateLimiter } from '../../src/infra/rateLimiter.js';
import { ordinal } from '../../src/util.js';

describe('rate limiter (sliding window)', () => {
  it('allows 5 per 10s, then reports when to retry', async () => {
    let now = 1_000_000;
    const rl = new MemoryRateLimiter(() => now);
    for (let i = 0; i < 5; i++) expect((await rl.reserve('k', 5, 10_000)).ok).toBe(true);
    const blocked = await rl.reserve('k', 5, 10_000);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.retryAfterMs).toBe(10_000);
    now += 10_001; // the window slides
    expect((await rl.reserve('k', 5, 10_000)).ok).toBe(true);
    rl.close();
  });

  it('gives a slot back on release, and keys are independent', async () => {
    const rl = new MemoryRateLimiter();
    const slots = [];
    for (let i = 0; i < 5; i++) slots.push(await rl.reserve('a', 5, 10_000));
    expect((await rl.reserve('a', 5, 10_000)).ok).toBe(false);
    expect((await rl.reserve('b', 5, 10_000)).ok).toBe(true);
    const first = slots[0]!;
    if (first.ok) await first.release();
    expect((await rl.reserve('a', 5, 10_000)).ok).toBe(true);
    rl.close();
  });
});

describe('passwords', () => {
  it('hashes with a random salt and verifies in constant time', async () => {
    const a = await hashPassword('correct horse battery');
    const b = await hashPassword('correct horse battery');
    expect(a).not.toBe(b);
    expect(a.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('correct horse battery', a)).toBe(true);
    expect(await verifyPassword('wrong', a)).toBe(false);
    expect(await verifyPassword('x', 'garbage')).toBe(false);
    expect(needsRehash(a)).toBe(false);
    expect(needsRehash('scrypt$1024$8$1$aa$bb')).toBe(true);
  });
});

describe('tokens', () => {
  it('round-trips claims and rejects tampering, other secrets and short secrets', async () => {
    const svc = new TokenService('a'.repeat(40), 1);
    const token = await svc.sign({ sub: 'u1', role: 'fan', name: 'Asha' });
    expect(await svc.verify(token)).toEqual({ sub: 'u1', role: 'fan', name: 'Asha' });
    expect(await new TokenService('b'.repeat(40), 1).verify(token)).toBeNull();
    expect(await svc.verify(`${token}x`)).toBeNull();
    expect(() => new TokenService('short', 1)).toThrow();
  });
});

describe('helpers', () => {
  it('picks the newest stable model matching the preference', () => {
    const ids = ['models/gemini-3.1-flash-lite', 'models/gemini-3.5-flash-lite', 'models/gemini-3.9-flash-lite-preview', 'models/gemini-3.8-flash'];
    expect(pickModel(ids, [/flash-lite/, /flash/])).toBe('gemini-3.5-flash-lite');
    expect(pickModel(['openai/gpt-oss-20b', 'whisper-large'], [/gpt-oss-20b/])).toBe('openai/gpt-oss-20b');
    expect(pickModel(['x'], [/y/])).toBeNull();
  });

  it('extracts JSON from fenced or chatty model output', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Sure! {"allow": true} hope that helps')).toEqual({ allow: true });
    expect(extractJson('no json here')).toBeNull();
  });

  it('formats ordinals', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 101].map(ordinal)).toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '101st']);
  });
});
