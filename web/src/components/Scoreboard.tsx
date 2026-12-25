import { chipClass, ordinal, symbolLabel, teamLookup } from '../format';
import type { Ball, Snapshot } from '../types';

interface Props {
  snapshot: Snapshot;
  balls: Ball[];
  /** Result of the game that just ended (from the "game" event), shown until the next game's first ball. */
  result?: string | null;
}

/** Score header. Numbers come from the newest ball's post-ball snapshot, so it is correct to the ball. */
export function Scoreboard({ snapshot, balls, result }: Props) {
  const team = teamLookup(snapshot);
  const last = balls[balls.length - 1];
  const game = Math.max(snapshot.game, last?.game ?? 0);
  const gameBalls = balls.filter((b) => b.game === game);
  const latest = gameBalls[gameBalls.length - 1];
  const first = snapshot.game === game ? snapshot.innings[0] : undefined;

  if (!latest) {
    const toss = snapshot.toss;
    return (
      <section className="scoreboard" aria-label="Scoreboard">
        <p className="sb-kicker">Game {game} · {snapshot.match.format}</p>
        <h2 className="sb-title">{snapshot.match.title}</h2>
        <p className="sb-meta">
          {team.name(toss.winner)} won the toss and chose to {toss.decision}. First ball any second now.
        </p>
      </section>
    );
  }

  const s = latest.score;
  const overBalls = gameBalls.filter((b) => b.innings === latest.innings && b.over === latest.over);
  const overRuns = overBalls.reduce((sum, b) => sum + b.runs, 0);
  const inningsBreak = latest.inningsComplete && latest.innings === 1;
  const finished = latest.matchComplete;
  const firstInnings = latest.innings === 2 ? (first ?? null) : null;

  return (
    <section className="scoreboard" aria-label="Scoreboard" style={{ ['--team' as string]: team.color(s.battingTeam) }}>
      <div className="sb-top">
        <p className="sb-kicker">
          Game {game} · {latest.innings === 1 ? '1st' : '2nd'} innings · {snapshot.match.venue}
        </p>
      </div>

      <div className="sb-main">
        <div>
          <h2 className="sb-team">{team.name(s.battingTeam)}</h2>
          <p className="sb-score">
            <span className="sb-runs">
              {s.runs}/{s.wickets}
            </span>
            <span className="sb-overs">({s.overs} ov)</span>
          </p>
        </div>
        <dl className="sb-rates">
          <div>
            <dt>CRR</dt>
            <dd>{s.runRate.toFixed(2)}</dd>
          </div>
          {s.requiredRate !== null && (
            <div>
              <dt>RRR</dt>
              <dd>{s.requiredRate.toFixed(2)}</dd>
            </div>
          )}
        </dl>
      </div>

      {firstInnings && (
        <p className="sb-meta">
          {team.name(firstInnings.battingTeam)} {firstInnings.runs}/{firstInnings.wickets} ({firstInnings.overs})
        </p>
      )}

      {finished ? (
        <p className="sb-banner sb-banner-result" role="status">
          <span aria-hidden="true">🏆 </span>
          {result ?? snapshot.result?.text ?? 'Match complete'}. The next game starts in a moment.
        </p>
      ) : inningsBreak ? (
        <p className="sb-banner" role="status">
          Innings break · {team.name(latest.bowlingTeam)} need {s.runs + 1} to win
        </p>
      ) : s.target !== null && s.requiredRuns !== null ? (
        <p className="sb-banner">
          Need <strong>{s.requiredRuns}</strong> from <strong>{s.ballsRemaining}</strong> balls · target {s.target}
        </p>
      ) : null}

      {!inningsBreak && !finished && (
        <div className="sb-players">
          <p>
            <span className="sb-label">Batting</span>
            {s.striker && (
              <span>
                <strong>{s.striker.name}*</strong> {s.striker.runs} ({s.striker.balls})
              </span>
            )}
            {s.nonStriker && (
              <span>
                {s.nonStriker.name} {s.nonStriker.runs} ({s.nonStriker.balls})
              </span>
            )}
          </p>
          {s.bowler && (
            <p>
              <span className="sb-label">Bowling</span>
              <span>
                <strong>{s.bowler.name}</strong> {s.bowler.overs}-{s.bowler.runs}-{s.bowler.wickets}
              </span>
            </p>
          )}
        </div>
      )}

      <div className="over-strip" aria-label={`${ordinal(latest.over + 1)} over`}>
        <span className="sb-label">{latest.overComplete ? `End of over ${latest.over + 1}` : `Over ${latest.over + 1}`}</span>
        <ol className="chips">
          {overBalls.map((b) => (
            <li key={b.seq} className={chipClass(b)} title={b.commentary}>
              <span aria-hidden="true">{b.symbol}</span>
              <span className="visually-hidden">{symbolLabel(b.symbol)}</span>
            </li>
          ))}
        </ol>
        <span className="over-runs">
          {overRuns} run{overRuns === 1 ? '' : 's'}
        </span>
      </div>
    </section>
  );
}
