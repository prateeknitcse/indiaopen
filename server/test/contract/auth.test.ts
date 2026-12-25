import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, signup, startServer, type TestServer } from '../helpers.js';

let srv: TestServer;
beforeAll(async () => {
  srv = await startServer({ SIMULATOR: 'false' });
});
afterAll(async () => {
  await srv.close();
});

describe('GET /api/health', () => {
  it('returns exactly { status: "ok" }', async () => {
    const res = await api(srv, 'GET', '/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });
});

describe('auth', () => {
  const email = `Mixed.Case${Date.now()}@Example.com`;

  it('signs up a fan and returns a token and the public user', async () => {
    const res = await api(srv, 'POST', '/api/auth/signup', { email, password: 'super-secret-1', name: 'Asha' });
    expect(res.status).toBe(201);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.user).toMatchObject({ email: email.toLowerCase(), name: 'Asha', role: 'fan' });
    expect(res.body.user.id).toBeTruthy();
    expect(JSON.stringify(res.body)).not.toMatch(/password|scrypt/i);
  });

  it('rejects a duplicate email regardless of case', async () => {
    const res = await api(srv, 'POST', '/api/auth/signup', { email: email.toUpperCase(), password: 'another-pass-2', name: 'Dup' });
    expect(res.status).toBe(409);
  });

  it('never lets the client choose its role', async () => {
    const res = await api(srv, 'POST', '/api/auth/signup', {
      email: `sneaky${Date.now()}@example.com`,
      password: 'super-secret-1',
      name: 'Sneaky',
      role: 'admin',
    });
    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe('fan');
  });

  it('validates input', async () => {
    expect((await api(srv, 'POST', '/api/auth/signup', { email: 'not-an-email', password: 'super-secret-1', name: 'X' })).status).toBe(400);
    expect((await api(srv, 'POST', '/api/auth/signup', { email: 'a@b.co', password: 'short', name: 'X' })).status).toBe(400);
    expect((await api(srv, 'POST', '/api/auth/signup', { email: 'a2@b.co', password: 'super-secret-1', name: '' })).status).toBe(400);
    expect((await api(srv, 'POST', '/api/auth/signup', { email: 'a3@b.co', password: 'super-secret-1', name: '<script>' })).status).toBe(400);
    expect((await api(srv, 'POST', '/api/auth/login', {})).status).toBe(400);
  });

  it('logs in with the right password only, with one message for wrong password and unknown email', async () => {
    const ok = await api(srv, 'POST', '/api/auth/login', { email, password: 'super-secret-1' });
    expect(ok.status).toBe(200);
    expect(ok.body.user.email).toBe(email.toLowerCase());
    expect(typeof ok.body.token).toBe('string');

    const wrong = await api(srv, 'POST', '/api/auth/login', { email, password: 'wrong-password' });
    const unknown = await api(srv, 'POST', '/api/auth/login', { email: 'nobody@example.com', password: 'wrong-password' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error).toBe(unknown.body.error);
  });

  it('accepts the bearer token and rejects missing or tampered tokens', async () => {
    const { token, user } = await signup(srv);
    const me = await api(srv, 'GET', '/api/auth/me', undefined, token);
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(user.id);

    expect((await api(srv, 'GET', '/api/auth/me')).status).toBe(401);
    const [h, p, s] = token.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), role: 'admin' })).toString('base64url');
    expect((await api(srv, 'GET', '/api/auth/me', undefined, `${h}.${forgedPayload}.${s}`)).status).toBe(401);
    expect((await api(srv, 'GET', '/api/auth/me', undefined, 'garbage')).status).toBe(401);
  });

  it('locks out repeated failed logins', async () => {
    const target = `brute${Date.now()}@example.com`;
    await api(srv, 'POST', '/api/auth/signup', { email: target, password: 'super-secret-1', name: 'Target' });
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await api(srv, 'POST', '/api/auth/login', { email: target, password: `nope-${i}` })).status);
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});

describe('roles are enforced on the server', () => {
  it('only admins can call simulate', async () => {
    const fan = await signup(srv);
    expect((await api(srv, 'POST', '/api/matches/demo/simulate', {})).status).toBe(401);
    expect((await api(srv, 'POST', '/api/matches/demo/simulate', {}, fan.token)).status).toBe(403);
    const admin = await api(srv, 'POST', '/api/auth/login', ADMIN);
    expect(admin.body.user.role).toBe('admin');
    const res = await api(srv, 'POST', '/api/matches/demo/simulate', { action: 'status' }, admin.body.token);
    expect(res.status).toBe(200);
  });
});
