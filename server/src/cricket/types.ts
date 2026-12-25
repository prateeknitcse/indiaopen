// Core cricket domain types. A match is an append-only log of deliveries (balls);
// every number shown to fans is derived from that log by the reducer in scoring.ts.

export type ExtraType = 'wide' | 'noball' | 'bye' | 'legbye';
export type WicketKind = 'bowled' | 'caught' | 'lbw' | 'run out' | 'stumped';
export type Bucket = '0-5' | '6-10' | '11+';
export type BallEvent = 'dot' | 'run' | 'four' | 'six' | 'wicket' | 'wide' | 'noball' | 'bye' | 'legbye';

export interface Player {
  name: string;
  role: 'bat' | 'wk' | 'all' | 'bowl';
  /** Batting quality 0..1 (simulator only). */
  bat: number;
  /** Present for players who bowl. */
  bowl?: { skill: number; type: 'pace' | 'spin' };
}

export interface Team {
  code: string;
  name: string;
  color: string;
  players: Player[];
}

export interface MatchConfig {
  id: string;
  title: string;
  venue: string;
  format: string;
  oversPerInnings: number;
  teams: [Team, Team];
  simulated: boolean;
}

export interface GameSetup {
  game: number;
  toss: { winner: string; decision: 'bat' | 'bowl' };
  battingFirst: string;
}

/** Colour the simulator adds so commentary can be grounded in data instead of invented. */
export interface DeliveryDetail {
  length: string;
  line: string;
  shot: string;
  direction: string | null;
  speedKph: number | null;
}

export interface WicketInfo {
  kind: WicketKind;
  playerOut: string;
  fielder: string | null;
}

/** What happened on one delivery, before any derived numbers are attached. */
export interface Delivery {
  batter: string;
  nonStriker: string;
  bowler: string;
  batterRuns: number;
  extraType: ExtraType | null;
  /** Extra runs on this delivery. Wides and no-balls include the one-run penalty. */
  extras: number;
  wicket: WicketInfo | null;
  detail: DeliveryDetail;
  freeHit: boolean;
}

export interface PlayerLine {
  name: string;
  runs: number;
  balls: number;
}

export interface ScoreSnapshot {
  battingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  target: number | null;
  requiredRuns: number | null;
  ballsRemaining: number | null;
  requiredRate: number | null;
  striker: PlayerLine | null;
  nonStriker: PlayerLine | null;
  bowler: { name: string; overs: string; runs: number; wickets: number } | null;
}

/** A stored, sequenced delivery. This is the exact shape sent over the WebSocket. */
export interface Ball extends Delivery {
  type: 'ball';
  matchId: string;
  seq: number;
  game: number;
  innings: 1 | 2;
  /** 0-based over index: ball 15.2 has over = 15. */
  over: number;
  /** Legal-ball number inside the over (1-6). Extras carry the number of the ball they precede. */
  ball: number;
  label: string;
  isLegal: boolean;
  isWicket: boolean;
  /** Total runs from this delivery (batter runs + extras). */
  runs: number;
  event: BallEvent;
  battingTeam: string;
  bowlingTeam: string;
  score: ScoreSnapshot;
  overComplete: boolean;
  inningsComplete: boolean;
  matchComplete: boolean;
  /** Short symbol for the over strip ("4", "W", "wd", "•"). */
  symbol: string;
  /** The over fans can predict after this ball (the next one that has not started). */
  next: { innings: 1 | 2; over: number } | null;
  commentary: string;
  commentarySource: 'ai' | 'template';
  /** Server time (ms since epoch) when the ball was bowled. */
  ts: number;
}

export interface BatterStats {
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  out: boolean;
  howOut: string | null;
  order: number;
}

export interface BowlerStats {
  name: string;
  legalBalls: number;
  runs: number;
  wickets: number;
  maidens: number;
  wides: number;
  noballs: number;
  dots: number;
}

export interface OverSummary {
  over: number;
  runs: number;
  wickets: number;
  bowler: string;
  complete: boolean;
}

export interface FallOfWicket {
  wicket: number;
  runs: number;
  overs: string;
  player: string;
}

export interface Partnership {
  batters: [string, string];
  runs: number;
  balls: number;
}

export interface InningsState {
  number: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  extras: { wides: number; noballs: number; byes: number; legbyes: number; total: number };
  fours: number;
  sixes: number;
  batters: BatterStats[];
  bowlers: BowlerStats[];
  striker: string | null;
  nonStriker: string | null;
  lastOverBowler: string | null;
  currentOver: { index: number; deliveries: number; legalBalls: number; runs: number; wickets: number; conceded: number; bowler: string | null; symbols: string[] };
  overs: OverSummary[];
  fallOfWickets: FallOfWicket[];
  partnership: Partnership;
  partnerships: Partnership[];
  target: number | null;
  freeHitNext: boolean;
  complete: boolean;
}

export interface MatchResult {
  winner: string | null;
  text: string;
}

export interface MatchState {
  matchId: string;
  game: number;
  setup: GameSetup;
  innings: InningsState[];
  status: 'live' | 'complete';
  result: MatchResult | null;
  lastSeq: number;
}

export interface OverResult {
  game: number;
  innings: 1 | 2;
  over: number;
  runs: number;
  bucket: Bucket;
  complete: boolean;
}

export interface ApplyResult {
  overEnded: OverResult | null;
  inningsEnded: 1 | 2 | null;
  matchEnded: boolean;
}
