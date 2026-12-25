import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createApp, type App } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { setLogLevel } from '../src/log.js';

export interface TestServer {
  app: App;
  base: string;
  wsBase: string;
  close(): Promise<void>;
}

export const ADMIN = { email: 'admin@krikbuzz.test', password: 'admin-password-123' };

/** Starts a real server on a random port with an in-memory Postgres (PGlite) and a fast simulator. */
export async function startServer(env: Record<string, string> = {}): Promise<TestServer> {
  setLogLevel('silent');
  // An explicit env object: API keys on the developer machine must never leak into tests.
  const config = loadConfig({
    NODE_ENV: 'test',
    DATA_DIR: 'memory',
    PORT: '0',
    HOST: '127.0.0.1',
    BALL_INTERVAL_MS: '120',
    SIM_SEED: '20261225',
    ADMIN_EMAIL: ADMIN.email,
    ADMIN_PASSWORD: ADMIN.password,
    LOG_LEVEL: 'silent',
    WEB_DIST: 'does-not-exist',
    ...env,
  });
  const app = await createApp(config);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = app.server.address() as AddressInfo;
  return {
    app,
    base: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    close: () => app.close(),
  };
}

export async function api<T = any>(
  srv: TestServer,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<{ status: number; body: T; headers: Headers }> {
  const res = await fetch(`${srv.base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: res.status, body: parsed as T, headers: res.headers };
}

let counter = 0;
export async function signup(srv: TestServer, name = 'Fan'): Promise<{ token: string; user: { id: string; name: string; role: string } }> {
  counter += 1;
  const email = `fan${Date.now()}${counter}${Math.floor(Math.random() * 1e6)}@example.com`;
  const res = await api(srv, 'POST', '/api/auth/signup', { email, password: 'correct-horse-9', name: `${name} ${counter}` });
  if (res.status !== 201) throw new Error(`signup failed ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function adminToken(srv: TestServer): Promise<string> {
  const res = await api(srv, 'POST', '/api/auth/login', ADMIN);
  if (res.status !== 200) throw new Error(`admin login failed ${res.status}`);
  return res.body.token;
}

export interface Received {
  msg: any;
  at: number;
}

/** A WebSocket client that records every message with its arrival time. */
export class TestSocket {
  readonly messages: Received[] = [];
  closeCode: number | null = null;
  private readonly ws: WebSocket;
  readonly opened: Promise<void>;
  private waiters: Array<() => void> = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.opened = new Promise((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
      this.ws.once('close', () => resolve());
    });
    this.ws.on('message', (data) => {
      this.messages.push({ msg: JSON.parse(data.toString()), at: Date.now() });
      for (const w of this.waiters) w();
    });
    this.ws.on('close', (code) => {
      this.closeCode = code;
      for (const w of this.waiters) w();
    });
  }

  balls(): any[] {
    return this.messages.filter((m) => m.msg.type === 'ball').map((m) => m.msg);
  }

  async waitFor(predicate: (msgs: Received[]) => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(this.messages)) {
      if (this.closeCode !== null) throw new Error(`socket closed with ${this.closeCode}`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('timed out waiting for websocket messages');
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.min(left, 200));
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
      this.waiters = [];
    }
  }

  async waitForClose(timeoutMs = 5000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    while (this.closeCode === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    return this.closeCode ?? -1;
  }

  close(): void {
    this.ws.close();
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
