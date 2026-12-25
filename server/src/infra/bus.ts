// The message bus between the ball producer and the WebSocket hubs.
// One process: an in-memory bus. Several processes: Redis pub/sub, so a ball produced by the
// leader instance reaches fans connected to any instance.
import { Redis } from 'ioredis';
import type { Ball, GameSetup, MatchResult } from '../cricket/types.js';
import { errorFields, log } from '../log.js';

/** Messages pushed to fans over the WebSocket (besides balls). None of them carries a "seq" field. */
export type FanEvent = { type: string; [key: string]: unknown };

export type BusMessage =
  | { kind: 'ball'; ball: Ball }
  | { kind: 'commentary'; matchId: string; seq: number; text: string; source: Ball['commentarySource'] }
  | { kind: 'game'; matchId: string; setup: GameSetup; previousResult: MatchResult | null }
  | { kind: 'fan-event'; matchId: string; event: FanEvent }
  /** Admin commands are executed by whichever instance currently runs the simulator. */
  | { kind: 'command'; matchId: string; command: SimulateCommand };

export type SimulateCommand =
  | { action: 'step'; balls: number }
  | { action: 'speed'; intervalMs: number }
  | { action: 'pause'; seconds: number }
  | { action: 'resume' }
  | { action: 'new-game' };

export interface Bus {
  readonly kind: 'local' | 'redis';
  publish(msg: BusMessage): Promise<void>;
  subscribe(handler: (msg: BusMessage) => void): void;
  close(): Promise<void>;
}

export class LocalBus implements Bus {
  readonly kind = 'local' as const;
  private handlers: Array<(msg: BusMessage) => void> = [];

  async publish(msg: BusMessage): Promise<void> {
    for (const h of this.handlers) {
      try {
        h(msg);
      } catch (err) {
        log.error('bus handler failed', errorFields(err));
      }
    }
  }

  subscribe(handler: (msg: BusMessage) => void): void {
    this.handlers.push(handler);
  }

  async close(): Promise<void> {
    this.handlers = [];
  }
}

const CHANNEL = 'krikbuzz:bus';

export class RedisBus implements Bus {
  readonly kind = 'redis' as const;
  private readonly sub: Redis;
  private handlers: Array<(msg: BusMessage) => void> = [];

  constructor(private readonly pub: Redis) {
    this.sub = pub.duplicate();
    this.sub.on('message', (_channel: string, raw: string) => {
      let msg: BusMessage;
      try {
        msg = JSON.parse(raw) as BusMessage;
      } catch {
        return;
      }
      for (const h of this.handlers) {
        try {
          h(msg);
        } catch (err) {
          log.error('bus handler failed', errorFields(err));
        }
      }
    });
  }

  async connect(): Promise<void> {
    await this.sub.subscribe(CHANNEL);
  }

  async publish(msg: BusMessage): Promise<void> {
    await this.pub.publish(CHANNEL, JSON.stringify(msg));
  }

  subscribe(handler: (msg: BusMessage) => void): void {
    this.handlers.push(handler);
  }

  async close(): Promise<void> {
    this.handlers = [];
    await this.sub.quit().catch(() => undefined);
  }
}

export function createRedis(url: string): Redis {
  const redis = new Redis(url, { maxRetriesPerRequest: 3, enableAutoPipelining: true, lazyConnect: false });
  redis.on('error', (err) => log.warn('redis error', { error: err.message }));
  return redis;
}
