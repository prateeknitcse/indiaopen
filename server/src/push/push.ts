// Web Push (VAPID) notifications for wickets. Keys come from the environment, or are
// generated once and stored in the database so existing subscriptions survive restarts.
import * as webpush from 'web-push';
import type { Config } from '../config.js';
import { describeDismissal } from '../cricket/scoring.js';
import type { Ball } from '../cricket/types.js';
import type { Repo } from '../db/repo.js';
import { log } from '../log.js';

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export class PushService {
  private sent = 0;
  private failed = 0;

  private constructor(
    private readonly repo: Repo,
    private readonly keys: VapidKeys,
    private readonly subject: string,
  ) {}

  static async create(repo: Repo, config: Config): Promise<PushService> {
    const keys =
      config.VAPID_PUBLIC_KEY && config.VAPID_PRIVATE_KEY
        ? { publicKey: config.VAPID_PUBLIC_KEY, privateKey: config.VAPID_PRIVATE_KEY }
        : await repo.getOrCreateSetting<VapidKeys>('vapid', () => webpush.generateVAPIDKeys());
    return new PushService(repo, keys, config.VAPID_SUBJECT);
  }

  publicKey(): string {
    return this.keys.publicKey;
  }

  subscribe(matchId: string, userId: string | null, sub: PushSubscriptionInput): Promise<void> {
    return this.repo.savePushSubscription({ endpoint: sub.endpoint, matchId, userId, keys: sub.keys });
  }

  unsubscribe(endpoint: string): Promise<void> {
    return this.repo.deletePushSubscription(endpoint);
  }

  stats() {
    return { sent: this.sent, failed: this.failed };
  }

  /** Fire-and-forget: never awaited by the ball loop. */
  async notifyWicket(ball: Ball, matchTitle: string): Promise<void> {
    if (!ball.wicket) return;
    const subs = await this.repo.pushSubscriptions(ball.matchId);
    if (subs.length === 0) return;
    const payload = JSON.stringify({
      title: `WICKET! ${ball.battingTeam} ${ball.score.runs}/${ball.score.wickets} (${ball.score.overs} ov)`,
      body: `${ball.wicket.playerOut} ${describeDismissal(ball.wicket, ball.bowler)}. ${matchTitle}`,
      url: `/match/${ball.matchId}`,
      tag: `wicket-${ball.matchId}`,
      seq: ball.seq,
    });
    const options = { TTL: 120, urgency: 'high' as const, topic: 'wicket', vapidDetails: { subject: this.subject, ...this.keys } };
    const queue = [...subs];
    const worker = async () => {
      for (let sub = queue.shift(); sub; sub = queue.shift()) {
        try {
          await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload, options);
          this.sent += 1;
        } catch (err) {
          this.failed += 1;
          const status = (err as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) await this.repo.deletePushSubscription(sub.endpoint).catch(() => undefined);
          else log.debug('push send failed', { status });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, queue.length) }, worker));
  }
}
