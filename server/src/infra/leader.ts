// Exactly one instance may run the ball simulator for a match, otherwise two instances
// would race for the same sequence numbers. With Redis we elect a leader using a lease
// (SET NX PX + renewals). The database primary key on (match_id, seq) is the final guard.
import type { Redis } from 'ioredis';
import { errorFields, log } from '../log.js';

export interface LeaderElector {
  start(onChange: (isLeader: boolean) => void): void;
  isLeader(): boolean;
  stop(): Promise<void>;
}

export class AlwaysLeader implements LeaderElector {
  start(onChange: (isLeader: boolean) => void): void {
    onChange(true);
  }
  isLeader(): boolean {
    return true;
  }
  async stop(): Promise<void> {}
}

const RENEW = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) else return 0 end`;
const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;

export class RedisLeader implements LeaderElector {
  private leader = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly redis: Redis,
    private readonly key: string,
    private readonly instanceId: string,
    private readonly ttlMs = 9000,
  ) {}

  start(onChange: (isLeader: boolean) => void): void {
    const tick = async () => {
      let next = this.leader;
      try {
        if (this.leader) {
          next = (await this.redis.eval(RENEW, 1, this.key, this.instanceId, this.ttlMs)) === 1;
        } else {
          next = (await this.redis.set(this.key, this.instanceId, 'PX', this.ttlMs, 'NX')) === 'OK';
        }
      } catch (err) {
        // If we cannot reach Redis we cannot prove we still hold the lease, so step down.
        log.warn('leader election error', errorFields(err));
        next = false;
      }
      if (next !== this.leader) {
        this.leader = next;
        log.info(next ? 'became leader' : 'lost leadership', { key: this.key, instance: this.instanceId });
        onChange(next);
      }
    };
    void tick();
    this.timer = setInterval(() => void tick(), Math.floor(this.ttlMs / 3));
  }

  isLeader(): boolean {
    return this.leader;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.leader) await this.redis.eval(RELEASE, 1, this.key, this.instanceId).catch(() => undefined);
    this.leader = false;
  }
}
