import { useEffect, useState } from 'react';
import type { Ball } from '../types';

/**
 * Screen-reader announcements for the moments that matter (wickets, boundaries, end of over),
 * instead of reading out every ball every few seconds.
 */
export function Announcer({ ball, teamName }: { ball: Ball | undefined; teamName: (code: string) => string }) {
  const [text, setText] = useState('');
  useEffect(() => {
    if (!ball) return;
    const score = `${teamName(ball.battingTeam)} ${ball.score.runs} for ${ball.score.wickets} after ${ball.score.overs} overs.`;
    if (ball.isWicket) setText(`Wicket! ${ball.wicket?.playerOut} is out. ${score}`);
    else if (ball.batterRuns === 6) setText(`Six by ${ball.batter}. ${score}`);
    else if (ball.batterRuns === 4) setText(`Four by ${ball.batter}. ${score}`);
    else if (ball.overComplete) setText(`End of over ${ball.over + 1}. ${score}`);
  }, [ball?.seq]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="visually-hidden" aria-live="polite" aria-atomic="true">
      {text}
    </div>
  );
}
