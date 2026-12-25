// WebSocket hub: /ws?matchId=<id>&since=<seq>
//
// Reconnect contract: a client that sends since=N first receives every ball with seq > N, in
// order, and only then live balls. Replay and registration happen in one synchronous block
// (the replay comes from the in-memory cache), so no live ball can slip in between, and each
// client's lastSeq guarantees it never gets the same ball twice.
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Redis } from 'ioredis';
import { WebSocket, WebSocketServer } from 'ws';
import type { Ball } from '../cricket/types.js';
import type { FanEvent } from '../infra/bus.js';
import { log } from '../log.js';
import type { FanOut, MatchService } from './matchService.js';

interface Client {
  ws: WebSocket;
  matchId: string;
  lastSeq: number;
  alive: boolean;
  ip: string;
}

export interface HubOptions {
  heartbeatMs?: number;
  maxBufferedBytes?: number;
  maxConnectionsPerIp?: number;
  trustProxy?: boolean;
  /** With Redis, viewer counts are shared so every instance reports the global number. */
  redis?: Redis | null;
  instanceId?: string;
}

export class Hub implements FanOut {
  private readonly rooms = new Map<string, Set<Client>>();
  private readonly perIp = new Map<string, number>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly globalViewers = new Map<string, number>();
  private readonly lastPresence = new Map<string, number>();
  private resolve: (matchId: string) => MatchService | undefined = () => undefined;
  private delivered = 0;

  constructor(private readonly opts: HubOptions = {}) {}

  setResolver(resolve: (matchId: string) => MatchService | undefined): void {
    this.resolve = resolve;
  }

  attach(server: Server): void {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, req, url));
    });
    this.timers.push(setInterval(() => this.heartbeat(), this.opts.heartbeatMs ?? 25_000));
    this.timers.push(setInterval(() => void this.presence(), 5_000));
  }

  private clientIp(req: IncomingMessage): string {
    if (this.opts.trustProxy) {
      const fwd = req.headers['x-forwarded-for'];
      const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim();
      if (first) return first;
    }
    return req.socket.remoteAddress ?? 'unknown';
  }

  private onConnection(ws: WebSocket, req: IncomingMessage, url: URL): void {
    const matchId = url.searchParams.get('matchId') ?? '';
    const match = this.resolve(matchId);
    if (!match) {
      ws.close(4404, 'Unknown matchId');
      return;
    }
    const sinceRaw = url.searchParams.get('since');
    const since = sinceRaw === null || sinceRaw === '' ? null : Number(sinceRaw);
    if (since !== null && (!Number.isInteger(since) || since < 0)) {
      ws.close(4400, 'since must be a non-negative integer');
      return;
    }
    const ip = this.clientIp(req);
    const count = (this.perIp.get(ip) ?? 0) + 1;
    if (count > (this.opts.maxConnectionsPerIp ?? 500)) {
      ws.close(4429, 'Too many connections');
      return;
    }
    this.perIp.set(ip, count);

    const client: Client = { ws, matchId, lastSeq: 0, alive: true, ip };
    // --- replay + register: one synchronous block, so ordering is guaranteed ---
    const latest = match.latestSeq();
    if (since === null) {
      client.lastSeq = latest; // fresh client: live balls only (the page loads state over HTTP)
    } else if (since > latest) {
      // The client knows a seq we never produced (e.g. its data is from before a reset).
      this.send(client, JSON.stringify({ type: 'reset', latestSeq: latest, game: match.currentGame() }));
      client.lastSeq = latest;
    } else {
      client.lastSeq = since;
      for (const ball of match.ballsSince(since)) this.sendBall(client, ball, JSON.stringify(ball));
    }
    let room = this.rooms.get(matchId);
    if (!room) {
      room = new Set();
      this.rooms.set(matchId, room);
    }
    room.add(client);
    // --- end of synchronous block ---

    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('message', (data) => {
      client.alive = true;
      // Clients send small pings to keep idle proxies from closing the socket.
      if (data.toString().includes('"ping"')) this.send(client, '{"type":"pong"}');
    });
    const cleanup = () => {
      if (room!.delete(client)) {
        const n = (this.perIp.get(ip) ?? 1) - 1;
        if (n <= 0) this.perIp.delete(ip);
        else this.perIp.set(ip, n);
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  private send(client: Client, data: string): void {
    const ws = client.ws;
    if (ws.readyState !== WebSocket.OPEN) return;
    // A client that cannot keep up is dropped; it reconnects with since= and replays.
    if (ws.bufferedAmount > (this.opts.maxBufferedBytes ?? 4 * 1024 * 1024)) {
      ws.terminate();
      return;
    }
    ws.send(data);
  }

  private sendBall(client: Client, ball: Ball, data: string): void {
    if (ball.seq <= client.lastSeq) return;
    this.send(client, data);
    client.lastSeq = ball.seq;
    this.delivered += 1;
  }

  /** Serialises once and writes the same string to every socket in the room. */
  broadcastBall(ball: Ball): void {
    const room = this.rooms.get(ball.matchId);
    if (!room) return;
    const data = JSON.stringify(ball);
    for (const client of room) this.sendBall(client, ball, data);
  }

  broadcast(matchId: string, event: FanEvent): void {
    const room = this.rooms.get(matchId);
    if (!room) return;
    const data = JSON.stringify(event);
    for (const client of room) this.send(client, data);
  }

  localViewers(matchId: string): number {
    return this.rooms.get(matchId)?.size ?? 0;
  }

  viewers(matchId: string): number {
    return Math.max(this.localViewers(matchId), this.globalViewers.get(matchId) ?? 0);
  }

  stats() {
    return {
      connections: [...this.rooms.values()].reduce((s, r) => s + r.size, 0),
      rooms: Object.fromEntries([...this.rooms].map(([id, r]) => [id, r.size])),
      ballsDelivered: this.delivered,
    };
  }

  private heartbeat(): void {
    for (const room of this.rooms.values()) {
      for (const client of room) {
        if (!client.alive) {
          client.ws.terminate();
          continue;
        }
        client.alive = false;
        client.ws.ping();
      }
    }
  }

  private async presence(): Promise<void> {
    const redis = this.opts.redis;
    for (const [matchId, room] of this.rooms) {
      let total = room.size;
      if (redis && this.opts.instanceId) {
        try {
          const key = `presence:${matchId}`;
          const now = Date.now();
          await redis.hset(key, this.opts.instanceId, `${room.size}:${now}`);
          await redis.pexpire(key, 60_000);
          const all = await redis.hgetall(key);
          total = Object.values(all).reduce((sum, v) => {
            const [n, at] = v.split(':').map(Number);
            return now - (at ?? 0) < 15_000 ? sum + (n ?? 0) : sum;
          }, 0);
        } catch (err) {
          log.debug('presence update failed', { error: (err as Error).message });
        }
      }
      this.globalViewers.set(matchId, total);
      if (this.lastPresence.get(matchId) !== total) {
        this.lastPresence.set(matchId, total);
        this.broadcast(matchId, { type: 'presence', watching: total });
      }
    }
  }

  async close(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    for (const room of this.rooms.values()) for (const c of room) c.ws.terminate();
    this.rooms.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
