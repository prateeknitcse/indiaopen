// Resilient WebSocket connection to /ws. On every (re)connect it sends the last seq it has,
// so the server replays every missed ball, in order, before live ones.
export type ConnectionStatus = 'connecting' | 'live' | 'reconnecting' | 'offline';

export interface LiveHandlers {
  onMessage(msg: { type: string; [key: string]: unknown }): void;
  onStatus(status: ConnectionStatus): void;
  /** Called right before connecting: the seq to resume from (null = live only). */
  since(): number | null;
}

export class LiveConnection {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private retryTimer: number | undefined;
  private pingTimer: number | undefined;
  private watchdog: number | undefined;
  private stopped = false;
  private lastMessageAt = Date.now();

  constructor(
    private readonly matchId: string,
    private readonly handlers: LiveHandlers,
  ) {}

  start(): void {
    this.stopped = false;
    window.addEventListener('online', this.onOnline);
    window.addEventListener('offline', this.onOffline);
    document.addEventListener('visibilitychange', this.onVisible);
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    window.removeEventListener('online', this.onOnline);
    window.removeEventListener('offline', this.onOffline);
    document.removeEventListener('visibilitychange', this.onVisible);
    this.clearTimers();
    this.ws?.close();
    this.ws = null;
  }

  private readonly onOnline = () => this.reconnectNow();
  private readonly onOffline = () => {
    this.handlers.onStatus('offline');
    this.ws?.close();
  };
  private readonly onVisible = () => {
    if (document.visibilityState === 'visible' && Date.now() - this.lastMessageAt > 8000) this.reconnectNow();
  };

  private reconnectNow(): void {
    if (this.stopped) return;
    this.attempt = 0;
    window.clearTimeout(this.retryTimer);
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close();
    else this.connect();
  }

  private clearTimers(): void {
    window.clearTimeout(this.retryTimer);
    window.clearInterval(this.pingTimer);
    window.clearInterval(this.watchdog);
  }

  private connect(): void {
    if (this.stopped) return;
    if (!navigator.onLine) {
      this.handlers.onStatus('offline');
      return;
    }
    this.handlers.onStatus(this.attempt === 0 ? 'connecting' : 'reconnecting');
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const since = this.handlers.since();
    const query = new URLSearchParams({ matchId: this.matchId });
    if (since !== null) query.set('since', String(since));
    const ws = new WebSocket(`${proto}//${location.host}/ws?${query}`);
    this.ws = ws;

    ws.onopen = () => {
      this.attempt = 0;
      this.lastMessageAt = Date.now();
      this.handlers.onStatus('live');
      // Small pings keep proxies from closing the socket; the watchdog catches silent drops.
      this.pingTimer = window.setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('{"type":"ping"}'), 20_000);
      this.watchdog = window.setInterval(() => {
        if (Date.now() - this.lastMessageAt > 12_000) ws.close();
      }, 4000);
    };
    ws.onmessage = (event) => {
      this.lastMessageAt = Date.now();
      try {
        this.handlers.onMessage(JSON.parse(String(event.data)));
      } catch {
        /* ignore malformed frames */
      }
    };
    ws.onclose = () => {
      this.clearTimers();
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.stopped) return;
      if (!navigator.onLine) {
        this.handlers.onStatus('offline');
        return;
      }
      this.handlers.onStatus('reconnecting');
      // Exponential backoff with jitter so a server restart does not cause a reconnect stampede.
      const delay = Math.min(10_000, 400 * 2 ** this.attempt) * (0.5 + Math.random());
      this.attempt += 1;
      this.retryTimer = window.setTimeout(() => this.connect(), delay);
    };
  }
}
