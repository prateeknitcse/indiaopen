import { Fragment, useRef } from 'react';
import { chipClass, symbolLabel } from '../format';
import type { Ball, Summary } from '../types';
import { Empty } from './States';

function SummaryCard({ s }: { s: Summary }) {
  return (
    <li className="feed-summary">
      <p className="feed-summary-title">
        Innings {s.innings} summary {s.source === 'ai' && <span className="ai-badge">AI · checked against match data</span>}
      </p>
      <p>{s.summary}</p>
      <ul>
        {s.highlights.map((h, i) => (
          <li key={i}>{h}</li>
        ))}
      </ul>
    </li>
  );
}

/** Ball-by-ball feed, newest first, with an over summary line after each completed over. */
export function BallFeed({ balls, summaries, game }: { balls: Ball[]; summaries: Summary[]; game: number }) {
  const list = balls.filter((b) => b.game === game).slice(-120).reverse();
  // Only balls that arrive while the feed is open get the entry animation, not the initial batch.
  const firstSeen = useRef<number | null>(null);
  if (firstSeen.current === null && list[0]) firstSeen.current = list[0].seq;
  if (list.length === 0) {
    return <Empty title="No balls bowled yet in this game">The first delivery is moments away. Keep this page open.</Empty>;
  }
  return (
    <ol className="feed" aria-label="Ball by ball commentary">
      {list.map((b) => {
        const summary = b.inningsComplete ? summaries.find((s) => s.game === b.game && s.innings === b.innings) : undefined;
        const overRuns = b.overComplete || b.inningsComplete ? list.filter((x) => x.innings === b.innings && x.over === b.over).reduce((s, x) => s + x.runs, 0) : null;
        return (
          <Fragment key={b.seq}>
            {summary && <SummaryCard s={summary} />}
            {overRuns !== null && (
              <li className="feed-over" aria-label={`End of over ${b.over + 1}`}>
                <span>End of over {b.over + 1}</span>
                <span>
                  {overRuns} run{overRuns === 1 ? '' : 's'} · {b.battingTeam} {b.score.runs}/{b.score.wickets}
                </span>
              </li>
            )}
            <li className={`feed-item${b.isWicket ? ' feed-wicket' : ''}${firstSeen.current !== null && b.seq > firstSeen.current ? ' is-new' : ''}`}>
              <span className="feed-label">{b.label}</span>
              <span className={chipClass(b)}>
                <span aria-hidden="true">{b.symbol}</span>
                <span className="visually-hidden">{symbolLabel(b.symbol)}</span>
              </span>
              <p className="feed-text">
                {b.commentary}
                {b.commentarySource === 'ai' && (
                  <span className="ai-badge" title="Written by AI from this ball's data only">
                    AI
                  </span>
                )}
              </p>
            </li>
          </Fragment>
        );
      })}
    </ol>
  );
}
