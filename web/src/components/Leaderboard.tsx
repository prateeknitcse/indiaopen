import { useEffect, useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import type { LeaderboardEntry } from '../types';
import { Empty, ErrorState, Loading } from './States';

export function Leaderboard({ matchId, live }: { matchId: string; live: LeaderboardEntry[] }) {
  const { user } = useAuth();
  const [rows, setRows] = useState<LeaderboardEntry[] | null>(null);
  const [me, setMe] = useState<LeaderboardEntry | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    setError(null);
    api<{ leaderboard: LeaderboardEntry[]; me: LeaderboardEntry | null }>(`/api/matches/${matchId}/leaderboard?limit=50`)
      .then((r) => {
        setRows(r.leaderboard);
        setMe(r.me);
      })
      .catch((e: Error) => setError(e.message));
  };
  // Reload whenever the live top-10 changes (an over was scored).
  useEffect(load, [matchId, live, user]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error && !rows) return <ErrorState message={error} onRetry={load} />;
  if (!rows) return <Loading label="Loading leaderboard" />;
  if (rows.length === 0) return <Empty title="No predictions scored yet" icon="🏆">Predict the next over to get on the board.</Empty>;

  const meVisible = me && rows.some((r) => r.userId === me.userId);
  return (
    <div className="card">
      <table className="board">
        <caption className="visually-hidden">Prediction leaderboard</caption>
        <thead>
          <tr>
            <th scope="col">#</th>
            <th scope="col">Fan</th>
            <th scope="col" className="num">
              Exact
            </th>
            <th scope="col" className="num">
              Points
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.userId} className={r.userId === user?.id ? 'is-me' : undefined}>
              <td>{r.rank}</td>
              <td>
                {r.name}
                {r.userId === user?.id && <span className="muted"> (you)</span>}
              </td>
              <td className="num">{r.exact}</td>
              <td className="num">
                <strong>{r.points}</strong>
              </td>
            </tr>
          ))}
          {me && !meVisible && (
            <tr className="is-me">
              <td>{me.rank}</td>
              <td>{me.name} (you)</td>
              <td className="num">{me.exact}</td>
              <td className="num">
                <strong>{me.points}</strong>
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
