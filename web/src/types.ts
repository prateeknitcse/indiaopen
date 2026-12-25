export type Bucket = '0-5' | '6-10' | '11+';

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

export interface Ball {
  type: 'ball';
  matchId: string;
  seq: number;
  game: number;
  innings: 1 | 2;
  over: number;
  ball: number;
  label: string;
  batter: string;
  nonStriker: string;
  bowler: string;
  batterRuns: number;
  extraType: 'wide' | 'noball' | 'bye' | 'legbye' | null;
  extras: number;
  wicket: { kind: string; playerOut: string; fielder: string | null } | null;
  isLegal: boolean;
  isWicket: boolean;
  runs: number;
  event: string;
  symbol: string;
  battingTeam: string;
  bowlingTeam: string;
  score: ScoreSnapshot;
  overComplete: boolean;
  inningsComplete: boolean;
  matchComplete: boolean;
  next: { innings: 1 | 2; over: number } | null;
  commentary: string;
  commentarySource: 'ai' | 'template';
  ts: number;
}

export interface TeamInfo {
  code: string;
  name: string;
  color: string;
  players?: string[];
}

export interface BatterRow {
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  out: boolean;
  howOut: string | null;
  strikeRate: number;
}

export interface BowlerRow {
  name: string;
  overs: string;
  maidens: number;
  runs: number;
  wickets: number;
  economy: number;
  wides: number;
  noballs: number;
}

export interface InningsView {
  number: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  overs: string;
  legalBalls: number;
  runRate: number;
  target: number | null;
  complete: boolean;
  extras: { wides: number; noballs: number; byes: number; legbyes: number; total: number };
  fours: number;
  sixes: number;
  striker: string | null;
  nonStriker: string | null;
  batters: BatterRow[];
  bowlers: BowlerRow[];
  fallOfWickets: Array<{ wicket: number; runs: number; overs: string; player: string }>;
  partnership: { batters: [string, string]; runs: number; balls: number };
  thisOver: { over: number; runs: number; symbols: string[] };
  oversPerInnings: number;
}

export interface MatchCard {
  id: string;
  title: string;
  venue: string;
  format: string;
  status: 'live';
  game: number;
  teams: TeamInfo[];
  score: { battingTeam: string; runs: number; wickets: number; overs: string; target: number | null };
  lastSeq: number;
  viewers: number;
}

export interface Snapshot {
  match: MatchCard & { oversPerInnings: number; teams: TeamInfo[] };
  game: number;
  status: 'live' | 'complete';
  toss: { winner: string; decision: 'bat' | 'bowl' };
  result: { winner: string | null; text: string } | null;
  innings: InningsView[];
  next: { innings: 1 | 2; over: number } | null;
  lastSeq: number;
  previousGame: { game: number; result: { text: string } | null } | null;
  intervalMs: number;
}

export interface User {
  id: string;
  email: string;
  name: string;
  role: 'fan' | 'admin';
}

export interface ChatMessage {
  id: number;
  matchId: string;
  text: string;
  createdAt: string;
  user: { id: string; name: string };
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  predictions: number;
  scored: number;
  exact: number;
}

export interface Prediction {
  id: number;
  game: number;
  innings: number;
  over: number;
  bucket: Bucket;
  status: 'pending' | 'scored' | 'void';
  points: number | null;
  actualRuns: number | null;
}

export interface Summary {
  game: number;
  innings: number;
  summary: string;
  highlights: string[];
  source: 'ai' | 'template';
}

export interface OverEvent {
  type: 'over';
  game: number;
  innings: number;
  over: number;
  runs: number;
  bucket: Bucket;
  complete: boolean;
}

export interface AskAnswer {
  answer: string;
  source: 'data' | 'ai' | 'refusal';
  grounded: boolean;
  refused: boolean;
}
