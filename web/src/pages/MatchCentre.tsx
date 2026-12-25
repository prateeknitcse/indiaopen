import { useEffect, useRef, useState } from 'react';
import { Announcer } from '../components/Announcer';
import { Ask } from '../components/Ask';
import { BallFeed } from '../components/BallFeed';
import { Chat } from '../components/Chat';
import { Header } from '../components/Header';
import { Leaderboard } from '../components/Leaderboard';
import { Predict } from '../components/Predict';
import { PushToggle } from '../components/PushToggle';
import { Scoreboard } from '../components/Scoreboard';
import { Scorecard } from '../components/Scorecard';
import { ErrorState, Loading } from '../components/States';
import { Tabs, type TabDef } from '../components/Tabs';
import { teamLookup } from '../format';
import { useMatch } from '../useMatch';

function useWide(): boolean {
  const query = '(min-width: 960px)';
  const [wide, setWide] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setWide(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return wide;
}

export function MatchCentre({ matchId }: { matchId: string }) {
  const { state, reload } = useMatch(matchId);
  const wide = useWide();
  const [tab, setTab] = useState('live');
  const [sideTab, setSideTab] = useState('predict');
  const [unread, setUnread] = useState(0);
  const { snapshot, balls } = state;

  useEffect(() => {
    if (snapshot) document.title = `${snapshot.match.title} · Krikbuzz Live`;
  }, [snapshot]);

  // Unread badge: messages that arrived after the fan last had the chat open.
  const chatOpen = wide ? sideTab === 'chat' : tab === 'chat';
  const lastSeenChatId = useRef<number | null>(null);
  const newestChatId = state.chat[state.chat.length - 1]?.id ?? 0;
  useEffect(() => {
    if (state.status !== 'ready') return;
    if (lastSeenChatId.current === null || chatOpen) {
      lastSeenChatId.current = newestChatId;
      setUnread(0);
      return;
    }
    const seen = lastSeenChatId.current;
    setUnread(state.chat.filter((m) => m.id > seen).length);
  }, [newestChatId, chatOpen, state.status]); // eslint-disable-line react-hooks/exhaustive-deps

  if (state.status === 'loading') {
    return (
      <>
        <Header connection={state.connection} />
        <main id="main" className="container">
          <Loading label="Loading the match centre" lines={5} />
        </main>
      </>
    );
  }
  if (state.status === 'error' || !snapshot) {
    return (
      <>
        <Header connection={state.connection} />
        <main id="main" className="container">
          <ErrorState message={state.error ?? 'The match could not be loaded.'} onRetry={() => void reload()} />
        </main>
      </>
    );
  }

  const game = Math.max(snapshot.game, balls[balls.length - 1]?.game ?? 0);
  const team = teamLookup(snapshot);
  const feed = <BallFeed balls={balls} summaries={state.summaries} game={game} />;
  const panels: Record<string, TabDef> = {
    live: { id: 'live', label: 'Live', content: feed },
    predict: { id: 'predict', label: 'Predict', content: <Predict matchId={matchId} snapshot={snapshot} balls={balls} lastOver={state.lastOver} /> },
    chat: { id: 'chat', label: 'Chat', badge: unread > 0 ? (unread > 9 ? '9+' : unread) : null, content: <Chat matchId={matchId} messages={state.chat} /> },
    ask: { id: 'ask', label: 'Ask', content: <Ask matchId={matchId} /> },
    scorecard: { id: 'scorecard', label: 'Scorecard', content: <Scorecard snapshot={snapshot} /> },
    leaders: { id: 'leaders', label: 'Leaders', content: <Leaderboard matchId={matchId} live={state.leaderboard} /> },
  };

  return (
    <>
      <Header connection={state.connection} watching={state.watching} />
      <Announcer ball={balls[balls.length - 1]} teamName={team.name} />
      <main id="main" className={`container match${wide ? ' is-wide' : ''}`}>
        {state.cachedAt && (
          <p className="banner banner-offline" role="status">
            You are offline. Showing the scorecard saved at {new Date(state.cachedAt).toLocaleTimeString()}. It updates as soon as you reconnect.
          </p>
        )}
        {state.connection === 'reconnecting' && !state.cachedAt && (
          <p className="banner" role="status">
            Connection lost. Reconnecting, and you will not miss a ball.
          </p>
        )}
        <div className="match-main">
          <Scoreboard snapshot={snapshot} balls={balls} result={state.newGame?.previousResult?.text} />
          <div className="match-tools">
            <PushToggle matchId={matchId} />
          </div>
          {wide ? (
            <Tabs label="Match views" active={tab === 'scorecard' ? 'scorecard' : 'live'} onChange={setTab} tabs={[panels.live!, panels.scorecard!]} />
          ) : (
            <Tabs label="Match centre" active={tab} onChange={setTab} tabs={['live', 'predict', 'chat', 'ask', 'scorecard', 'leaders'].map((id) => panels[id]!)} />
          )}
        </div>
        {wide && (
          <aside className="match-side" aria-label="Fan zone">
            <Tabs label="Fan zone" active={sideTab} onChange={setSideTab} tabs={['predict', 'chat', 'ask', 'leaders'].map((id) => panels[id]!)} />
          </aside>
        )}
      </main>
    </>
  );
}
