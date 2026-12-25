import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { useAuth } from '../auth';
import { Link } from '../router';
import type { Ball, Bucket, LeaderboardEntry, OverEvent, Prediction, Snapshot } from '../types';

const BUCKETS: Array<{ id: Bucket; title: string; hint: string }> = [
  { id: '0-5', title: '0–5', hint: 'Tight over' },
  { id: '6-10', title: '6–10', hint: 'Steady' },
  { id: '11+', title: '11+', hint: 'Big over' },
];

interface Mine {
  predictions: Prediction[];
  standing: LeaderboardEntry | null;
}

export function Predict({ matchId, snapshot, balls, lastOver }: { matchId: string; snapshot: Snapshot; balls: Ball[]; lastOver: OverEvent | null }) {
  const { user } = useAuth();
  const last = balls[balls.length - 1];
  const game = Math.max(snapshot.game, last?.game ?? 0);
  const next = last && last.game === game ? last.next : snapshot.next;
  const [mine, setMine] = useState<Mine | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!user) {
      setMine(null);
      return;
    }
    let cancelled = false;
    api<Mine>(`/api/matches/${matchId}/predictions`)
      .then((r) => !cancelled && setMine(r))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [user, matchId, game, lastOver?.innings, lastOver?.over]);

  useEffect(() => setMessage(null), [next?.innings, next?.over]);

  if (!next) {
    return <p className="muted">This game is over. Predictions open again when the next game starts, in a moment.</p>;
  }

  const picked = mine?.predictions.find((p) => p.game === game && p.innings === next.innings && p.over === next.over);
  const inProgress = last && last.game === game && !last.overComplete && !last.inningsComplete ? last : null;
  const ballsLeft = inProgress ? 6 - (inProgress.score.legalBalls % 6) : 0;

  async function choose(bucket: Bucket) {
    if (!next) return;
    setBusy(true);
    setMessage(null);
    try {
      const r = await api<{ prediction: Prediction }>(`/api/matches/${matchId}/predictions`, {
        method: 'POST',
        body: { innings: next.innings, over: next.over, bucket },
      });
      setMine((m) => ({ standing: m?.standing ?? null, predictions: [r.prediction, ...(m?.predictions ?? [])] }));
      setMessage({ kind: 'ok', text: `Locked in: ${bucket} runs in over ${next.over + 1}.` });
    } catch (err) {
      const e = err as ApiError;
      setMessage({
        kind: 'error',
        text:
          e.code === 'PREDICTION_LOCKED'
            ? 'Too late, that over has started. Try the next one.'
            : e.code === 'ALREADY_PREDICTED'
              ? 'You have already predicted this over.'
              : e.message,
      });
    } finally {
      setBusy(false);
    }
  }

  const lastResult = lastOver && mine?.predictions.find((p) => p.game === lastOver.game && p.innings === lastOver.innings && p.over === lastOver.over);

  return (
    <div className="predict">
      <div className="card">
        <h3 className="card-title">
          Runs in over {next.over + 1}
          <span className="muted"> · {next.innings === 1 ? '1st' : '2nd'} innings</span>
        </h3>
        <p className="muted small">
          {inProgress
            ? `Over ${inProgress.over + 1} is on: ${ballsLeft} legal ball${ballsLeft === 1 ? '' : 's'} left. Your pick locks when over ${next.over + 1} starts.`
            : `Over ${next.over + 1} starts with the next ball. Pick fast!`}
        </p>

        {!user ? (
          <p className="cta">
            <Link href={`/login?next=/match/${matchId}`}>Sign in</Link> or <Link href={`/signup?next=/match/${matchId}`}>create an account</Link> to predict and climb the leaderboard.
          </p>
        ) : (
          <div className="buckets" role="group" aria-label={`Runs in over ${next.over + 1}`}>
            {BUCKETS.map((b) => (
              <button
                key={b.id}
                type="button"
                className={`bucket-btn${picked?.bucket === b.id ? ' is-picked' : ''}`}
                aria-pressed={picked?.bucket === b.id}
                disabled={busy || !!picked}
                onClick={() => void choose(b.id)}
              >
                <span className="bucket-title">{b.title}</span>
                <span className="bucket-hint">{b.hint}</span>
              </button>
            ))}
          </div>
        )}
        <p className={`form-msg ${message?.kind === 'error' ? 'is-error' : 'is-ok'}`} role="status" aria-live="polite">
          {message?.text ?? (picked ? `Your pick for over ${next.over + 1}: ${picked.bucket}. Good luck!` : '')}
        </p>
      </div>

      {lastOver && (
        <div className="card card-compact" aria-live="polite">
          <p>
            Over {lastOver.over + 1} ({lastOver.innings === 1 ? '1st' : '2nd'} inns) went for <strong>{lastOver.runs}</strong> runs, bucket <strong>{lastOver.bucket}</strong>.
            {lastResult && lastResult.status === 'scored' && <span className="points"> You scored +{lastResult.points}</span>}
          </p>
        </div>
      )}

      {user && mine && (
        <div className="card">
          <h3 className="card-title">Your predictions</h3>
          {mine.standing && (
            <p className="standing">
              Rank <strong>#{mine.standing.rank}</strong> · <strong>{mine.standing.points}</strong> pts · {mine.standing.exact} exact
            </p>
          )}
          {mine.predictions.length === 0 ? (
            <p className="muted">No predictions yet. Pick a bucket above.</p>
          ) : (
            <ul className="history">
              {mine.predictions.slice(0, 8).map((p) => (
                <li key={p.id}>
                  <span>
                    Over {p.over + 1} · inns {p.innings} · picked <strong>{p.bucket}</strong>
                  </span>
                  <span className={`pill pill-${p.status}`}>
                    {p.status === 'pending' ? 'pending' : p.status === 'void' ? 'void' : `+${p.points} (${p.actualRuns} runs)`}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <p className="muted small">Scoring: 10 points for the right bucket, 3 if you are one bucket away. One prediction per over.</p>
    </div>
  );
}
