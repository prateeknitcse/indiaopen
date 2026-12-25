// Guardrails that check model output against our data before a fan ever sees it.
// Rule: every number in an AI answer must appear in the facts we gave the model.

const WORD_NUMBERS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  hundred: 100, century: 100, ton: 100, 'half-century': 50, 'half century': 50,
  'hat-trick': 3, hattrick: 3,
};

function normalizeNumber(raw: string): string {
  const n = Number(raw.replace(/,/g, ''));
  if (!Number.isFinite(n)) return raw;
  return String(Math.round(n * 100) / 100);
}

/** Numeric claims in free text: digits ("145", "9.46", "145/3" -> 145 and 3, "3rd") and number words. */
export function extractNumbers(text: string): string[] {
  const out: string[] = [];
  const digitRe = /\d[\d,]*(?:\.\d+)?/g;
  for (const m of text.matchAll(digitRe)) {
    const prev = text[m.index! - 1];
    if (prev && /[a-z]/i.test(prev)) continue; // part of an identifier such as "T20"
    out.push(normalizeNumber(m[0]));
  }
  const lower = text.toLowerCase();
  for (const [word, value] of Object.entries(WORD_NUMBERS)) {
    const re = new RegExp(`(?<![a-z-])${word.replace(/[-\s]/g, '[-\\s]')}(?![a-z])`, 'g');
    if (re.test(lower)) out.push(String(value));
  }
  return out;
}

/** Every number that appears anywhere in a facts object, including inside strings like "145/3". */
export function numbersIn(value: unknown, into = new Set<string>()): Set<string> {
  if (value === null || value === undefined) return into;
  if (typeof value === 'number') {
    into.add(normalizeNumber(String(value)));
  } else if (typeof value === 'string') {
    for (const m of value.matchAll(/\d+(?:\.\d+)?/g)) into.add(normalizeNumber(m[0]));
  } else if (Array.isArray(value)) {
    for (const v of value) numbersIn(v, into);
  } else if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) numbersIn(v, into);
  }
  return into;
}

/** Numbers in `text` that are not backed by `allowed`. Empty array means fully grounded. */
export function ungroundedNumbers(text: string, allowed: Set<string>): string[] {
  return extractNumbers(text).filter((n) => !allowed.has(n));
}

/** A dismissal claimed in text, used to check that commentary matches what happened. */
export function mentionsWicket(text: string): boolean {
  // Fielding positions and the keeper contain the word "wicket" but say nothing about a dismissal.
  const t = text.replace(/\b(deep\s+)?mid[- ]?wicket\b/gi, ' ').replace(/\bwicket[- ]?keep(er|ing)?\b/gi, ' ');
  return (
    /\b(wicket|dismiss\w*|bowled him|clean bowled|castled|timber|caught|lbw|stumped|run[- ]out|departs|walks back)\b/i.test(t) ||
    /\bout!|\b(is|he's|she's|that's|and he's)\s+out\b|\bout\s*[.,]?\s*$/i.test(t)
  );
}

export function mentionsSix(text: string): boolean {
  return /\bsix\b|\bmaximum\b|over the rope|into the stands/i.test(text);
}

export function mentionsFour(text: string): boolean {
  return /\bfour\b|\bboundary\b/i.test(text);
}

/** Collapses whitespace, strips wrapping quotes and keeps a single line. */
export function cleanLine(text: string, maxLength: number): string {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .slice(0, maxLength)
    .trim();
}
