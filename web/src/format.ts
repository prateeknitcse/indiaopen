import type { Ball, Snapshot } from './types';

export function ordinal(n: number): string {
  const v = n % 100;
  if (v >= 11 && v <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
}

export function teamLookup(snapshot: Snapshot) {
  const teams = new Map(snapshot.match.teams.map((t) => [t.code, t]));
  return {
    name: (code: string) => teams.get(code)?.name ?? code,
    color: (code: string) => teams.get(code)?.color ?? 'var(--accent)',
  };
}

/** Class for the coloured chip of a ball symbol. */
export function chipClass(b: Pick<Ball, 'isWicket' | 'batterRuns' | 'extraType' | 'runs'>): string {
  if (b.isWicket) return 'chip chip-w';
  if (b.batterRuns === 6) return 'chip chip-6';
  if (b.batterRuns === 4) return 'chip chip-4';
  if (b.extraType) return 'chip chip-x';
  if (b.runs === 0) return 'chip chip-0';
  return 'chip';
}

export function symbolClass(symbol: string): string {
  if (symbol === 'W') return 'chip chip-w';
  if (symbol === '6') return 'chip chip-6';
  if (symbol === '4') return 'chip chip-4';
  if (/wd|nb|lb|b$/.test(symbol)) return 'chip chip-x';
  if (symbol === '•') return 'chip chip-0';
  return 'chip';
}

export function symbolLabel(symbol: string): string {
  if (symbol === 'W') return 'wicket';
  if (symbol === '•') return 'dot ball';
  if (symbol === 'wd') return 'wide';
  if (symbol.endsWith('wd')) return `${parseInt(symbol, 10)} wides`;
  if (symbol.startsWith('nb')) return symbol === 'nb' ? 'no-ball' : `no-ball and ${symbol.slice(2)} runs`;
  if (symbol.endsWith('lb')) return `${parseInt(symbol, 10)} leg byes`;
  if (symbol.endsWith('b')) return `${parseInt(symbol, 10)} byes`;
  return `${symbol} run${symbol === '1' ? '' : 's'}`;
}

export function timeAgo(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
