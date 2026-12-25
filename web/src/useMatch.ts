import { useCallback, useEffect, useReducer, useRef } from 'react';
import { api } from './api';
import { LiveConnection, type ConnectionStatus } from './live';
import type { Ball, ChatMessage, LeaderboardEntry, OverEvent, Snapshot, Summary } from './types';

const MAX_BALLS = 300;

export interface MatchData {
  status: 'loading' | 'ready' | 'error';
  error: string | null;
  snapshot: Snapshot | null;
  balls: Ball[];
  lastSeq: number;
  connection: ConnectionStatus;
  watching: number;
  chat: ChatMessage[];
  leaderboard: LeaderboardEntry[];
  summaries: Summary[];
  lastOver: OverEvent | null;
  newGame: { game: number; previousResult: { text: string } | null } | null;
  cachedAt: number | null;
  tick: number;
}

type Action =
  | { type: 'loaded'; snapshot: Snapshot; balls: Ball[]; chat: ChatMessage[]; leaderboard: LeaderboardEntry[]; summaries: Summary[] }
  | { type: 'fromCache'; snapshot: Snapshot; balls: Ball[]; savedAt: number }
  | { type: 'snapshot'; snapshot: Snapshot }
  | { type: 'ball'; ball: Ball }
  | { type: 'balls'; balls: Ball[] }
  | { type: 'commentary'; ballSeq: number; text: string; source: Ball['commentarySource'] }
  | { type: 'chat'; message: ChatMessage }
  | { type: 'leaderboard'; top: LeaderboardEntry[] }
  | { type: 'over'; event: OverEvent }
  | { type: 'summary'; summary: Summary }
  | { type: 'game'; game: number; previousResult: { text: string } | null }
  | { type: 'presence'; watching: number }
  | { type: 'connection'; status: ConnectionStatus }
  | { type: 'error'; message: string };

const initial: MatchData = {
  status: 'loading',
  error: null,
  snapshot: null,
  balls: [],
  lastSeq: 0,
  connection: 'connecting',
  watching: 0,
  chat: [],
  leaderboard: [],
  summaries: [],
  lastOver: null,
  newGame: null,
  cachedAt: null,
  tick: 0,
};

function mergeBalls(existing: Ball[], incoming: Ball[]): Ball[] {
  const bySeq = new Map(existing.map((b) => [b.seq, b]));
  for (const b of incoming) bySeq.set(b.seq, b);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_BALLS);
}

function reducer(state: MatchData, action: Action): MatchData {
  switch (action.type) {
    case 'loaded': {
      const balls = mergeBalls(state.balls, action.balls);
      return {
        ...state,
        status: 'ready',
        error: null,
        snapshot: action.snapshot,
        balls,
        lastSeq: Math.max(state.lastSeq, balls[balls.length - 1]?.seq ?? action.snapshot.lastSeq),
        chat: action.chat,
        leaderboard: action.leaderboard,
        summaries: action.summaries,
        cachedAt: null,
      };
    }
    case 'fromCache':
      if (state.status === 'ready') return state;
      return { ...state, status: 'ready', snapshot: action.snapshot, balls: action.balls, lastSeq: action.balls[action.balls.length - 1]?.seq ?? 0, cachedAt: action.savedAt };
    case 'snapshot':
      return { ...state, snapshot: action.snapshot, cachedAt: null };
    case 'ball': {
      if (action.ball.seq <= state.lastSeq) return state; // duplicate after a reconnect
      return { ...state, balls: mergeBalls(state.balls, [action.ball]), lastSeq: action.ball.seq, cachedAt: null, tick: state.tick + 1 };
    }
    case 'balls': {
      const balls = mergeBalls(state.balls, action.balls);
      return { ...state, balls, lastSeq: Math.max(state.lastSeq, balls[balls.length - 1]?.seq ?? 0) };
    }
    case 'commentary':
      return {
        ...state,
        balls: state.balls.map((b) => (b.seq === action.ballSeq ? { ...b, commentary: action.text, commentarySource: action.source } : b)),
      };
    case 'chat':
      if (state.chat.some((m) => m.id === action.message.id)) return state;
      return { ...state, chat: [...state.chat, action.message].slice(-200) };
    case 'leaderboard':
      return { ...state, leaderboard: action.top };
    case 'over':
      return { ...state, lastOver: action.event, tick: state.tick + 1 };
    case 'summary':
      return {
        ...state,
        summaries: [action.summary, ...state.summaries.filter((s) => !(s.game === action.summary.game && s.innings === action.summary.innings))],
      };
    case 'game':
      return { ...state, newGame: { game: action.game, previousResult: action.previousResult } };
    case 'presence':
      return { ...state, watching: action.watching };
    case 'connection':
      return { ...state, connection: action.status };
    case 'error':
      return state.status === 'ready' ? state : { ...state, status: 'error', error: action.message };
  }
}

const cacheKey = (id: string) => `kb.cache.${id}`;

export function useMatch(matchId: string) {
  const [state, dispatch] = useReducer(reducer, initial);
  const lastSeq = useRef(0);
  lastSeq.current = state.lastSeq;
  const latest = useRef(state);
  latest.current = state;

  const refreshSnapshot = useCallback(async () => {
    try {
      dispatch({ type: 'snapshot', snapshot: await api<Snapshot>(`/api/matches/${matchId}`) });
    } catch {
      /* keep the last snapshot */
    }
  }, [matchId]);

  const load = useCallback(async () => {
    try {
      const snapshot = await api<Snapshot>(`/api/matches/${matchId}`);
      const since = Math.max(0, snapshot.lastSeq - 150);
      const [balls, chat, board, summaries] = await Promise.all([
        api<{ balls: Ball[] }>(`/api/matches/${matchId}/balls?since=${since}`),
        api<{ messages: ChatMessage[] }>(`/api/matches/${matchId}/chat?limit=60`).catch(() => ({ messages: [] })),
        api<{ leaderboard: LeaderboardEntry[] }>(`/api/matches/${matchId}/leaderboard?limit=10`).catch(() => ({ leaderboard: [] })),
        api<{ summaries: Summary[] }>(`/api/matches/${matchId}/summaries`).catch(() => ({ summaries: [] })),
      ]);
      dispatch({ type: 'loaded', snapshot, balls: balls.balls, chat: chat.messages, leaderboard: board.leaderboard, summaries: summaries.summaries });
    } catch (err) {
      // Offline: fall back to the last scorecard we saw (PWA offline mode).
      const raw = localStorage.getItem(cacheKey(matchId));
      if (raw) {
        try {
          const cached = JSON.parse(raw) as { snapshot: Snapshot; balls: Ball[]; savedAt: number };
          dispatch({ type: 'fromCache', ...cached });
          return;
        } catch {
          /* fall through */
        }
      }
      dispatch({ type: 'error', message: (err as Error).message || 'Could not load the match' });
    }
  }, [matchId]);

  // Initial load and the live connection.
  useEffect(() => {
    void load();
    const conn = new LiveConnection(matchId, {
      since: () => (lastSeq.current > 0 ? lastSeq.current : null),
      onStatus: (status) => {
        dispatch({ type: 'connection', status });
        // After coming back, make sure the snapshot (scorecards, next over) is fresh too.
        if (status === 'live' && latest.current.status !== 'loading') void load();
      },
      onMessage: (msg) => {
        switch (msg.type) {
          case 'ball': {
            const ball = msg as unknown as Ball;
            // Should never happen (the server replays in order), but if a gap appears, fill it over HTTP.
            if (lastSeq.current > 0 && ball.seq > lastSeq.current + 1) {
              void api<{ balls: Ball[] }>(`/api/matches/${matchId}/balls?since=${lastSeq.current}`)
                .then((r) => dispatch({ type: 'balls', balls: r.balls }))
                .catch(() => undefined);
            }
            dispatch({ type: 'ball', ball });
            break;
          }
          case 'commentary':
            dispatch({ type: 'commentary', ballSeq: Number(msg.ballSeq), text: String(msg.text), source: msg.source as Ball['commentarySource'] });
            break;
          case 'chat':
            dispatch({ type: 'chat', message: msg.message as ChatMessage });
            break;
          case 'leaderboard':
            dispatch({ type: 'leaderboard', top: msg.top as LeaderboardEntry[] });
            break;
          case 'over':
            dispatch({ type: 'over', event: msg as unknown as OverEvent });
            break;
          case 'summary':
            dispatch({ type: 'summary', summary: msg as unknown as Summary });
            break;
          case 'game':
            dispatch({ type: 'game', game: Number(msg.game), previousResult: (msg.previousResult as { text: string } | null) ?? null });
            break;
          case 'presence':
            dispatch({ type: 'presence', watching: Number(msg.watching) });
            break;
          case 'reset':
            void load();
            break;
        }
      },
    });
    conn.start();
    return () => conn.stop();
  }, [matchId, load]);

  // Keep scorecards current: refresh after every over and at innings/game boundaries.
  const lastBall = state.balls[state.balls.length - 1];
  useEffect(() => {
    if (!lastBall) return;
    if (lastBall.overComplete || lastBall.inningsComplete || (state.snapshot && lastBall.game !== state.snapshot.game)) void refreshSnapshot();
  }, [lastBall?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (state.newGame) void refreshSnapshot();
  }, [state.newGame, refreshSnapshot]);

  // Save the latest scorecard for offline use, at most every few seconds.
  const savedAt = useRef(0);
  useEffect(() => {
    if (!state.snapshot || state.cachedAt !== null || Date.now() - savedAt.current < 4000) return;
    savedAt.current = Date.now();
    try {
      localStorage.setItem(cacheKey(matchId), JSON.stringify({ snapshot: state.snapshot, balls: state.balls.slice(-40), savedAt: Date.now() }));
    } catch {
      /* storage full or disabled */
    }
  }, [state.snapshot, state.balls, state.cachedAt, matchId]);

  return { state, reload: load, refreshSnapshot };
}
