import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { useAuth } from '../auth';
import { timeAgo } from '../format';
import { Link } from '../router';
import type { ChatMessage } from '../types';
import { Empty } from './States';

const MAX = 280;

export function Chat({ matchId, messages }: { matchId: string; messages: ChatMessage[] }) {
  const { user } = useAuth();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const log = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  // Keep the newest message in view unless the fan has scrolled up to read.
  useEffect(() => {
    const el = log.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  async function send(e: FormEvent) {
    e.preventDefault();
    const value = text.trim();
    if (!value || sending) return;
    setSending(true);
    setError(null);
    try {
      await api(`/api/matches/${matchId}/chat`, { method: 'POST', body: { text: value } });
      setText('');
      stick.current = true;
    } catch (err) {
      const e2 = err as ApiError;
      if (e2.status === 429) {
        setCooldown(e2.retryAfter ?? 5);
        setError(`Slow down: 5 messages per 10 seconds. Try again in ${e2.retryAfter ?? 5}s.`);
      } else if (e2.status === 422) {
        setError(`Message blocked${e2.body.reason ? ` (${String(e2.body.reason)})` : ''}. Keep the chat friendly.`);
      } else {
        setError(e2.message);
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="chat">
      <div
        ref={log}
        className="chat-log"
        role="log"
        aria-live="polite"
        aria-label="Fan chat"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {messages.length === 0 ? (
          <Empty title="No messages yet" icon="💬">
            Be the first to say something about this game.
          </Empty>
        ) : (
          messages.map((m) => (
            <p key={m.id} className={`chat-msg${m.user.id === user?.id ? ' is-me' : ''}`}>
              <span className="chat-name">{m.user.name}</span>
              <time className="chat-time" dateTime={m.createdAt}>
                {timeAgo(m.createdAt)}
              </time>
              <span className="chat-text">{m.text}</span>
            </p>
          ))
        )}
      </div>
      {user ? (
        <form className="chat-form" onSubmit={send}>
          <label htmlFor="chat-input" className="visually-hidden">
            Message
          </label>
          <input
            id="chat-input"
            value={text}
            maxLength={MAX}
            onChange={(e) => setText(e.target.value)}
            placeholder="Say something about the game…"
            autoComplete="off"
            aria-describedby="chat-help"
            aria-invalid={!!error}
          />
          <button type="submit" className="btn btn-primary" disabled={sending || !text.trim() || cooldown > 0}>
            {cooldown > 0 ? `${cooldown}s` : 'Send'}
          </button>
          <p id="chat-help" className={`form-msg ${error ? 'is-error' : 'muted'}`} role={error ? 'alert' : undefined}>
            {error ?? `${MAX - text.length} characters left · messages are moderated`}
          </p>
        </form>
      ) : (
        <p className="cta">
          <Link href={`/login?next=/match/${matchId}`}>Sign in</Link> to join the chat.
        </p>
      )}
    </div>
  );
}
