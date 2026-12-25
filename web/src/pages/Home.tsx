import { useEffect, useState } from 'react';
import { api } from '../api';
import { Header } from '../components/Header';
import { Empty, ErrorState, Loading } from '../components/States';
import { Link } from '../router';
import type { MatchCard } from '../types';

export function Home() {
  const [matches, setMatches] = useState<MatchCard[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    setError(null);
    api<{ matches: MatchCard[] }>('/api/matches')
      .then((r) => setMatches(r.matches))
      .catch((e: Error) => setError(e.message));
  };
  useEffect(() => {
    document.title = 'Krikbuzz Live · live cricket match centre';
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, []);

  return (
    <>
      <Header />
      <main id="main" className="container home">
        <section className="hero">
          <h1>Every ball, the moment it happens.</h1>
          <p>Live scores in under a second, AI commentary on every delivery, over-by-over predictions, fan chat and answers straight from the match data.</p>
        </section>
        <h2 className="section-title">Live now</h2>
        {error && !matches ? (
          <ErrorState message={error} onRetry={load} />
        ) : !matches ? (
          <Loading label="Loading matches" />
        ) : matches.length === 0 ? (
          <Empty title="No live matches right now" />
        ) : (
          <ul className="match-list">
            {matches.map((m) => {
              const batting = m.teams.find((t) => t.code === m.score.battingTeam);
              return (
                <li key={m.id}>
                  <Link href={`/match/${m.id}`} className="match-card" aria-label={`Open ${m.title}`}>
                    <span className="live-pill">● LIVE</span>
                    <span className="match-card-title">{m.title}</span>
                    <span className="match-card-score">
                      {batting?.name ?? m.score.battingTeam} {m.score.runs}/{m.score.wickets} <span className="muted">({m.score.overs} ov)</span>
                    </span>
                    <span className="muted small">
                      {m.format} · {m.venue} · game {m.game}
                      {m.viewers > 0 ? ` · ${m.viewers} watching` : ''}
                    </span>
                    <span className="match-card-cta">Open match centre →</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
        <p className="muted small home-note">
          The demo match is simulated and never stops: a new delivery at least every 3 seconds, and a new game starts as soon as one ends.
        </p>
      </main>
    </>
  );
}
