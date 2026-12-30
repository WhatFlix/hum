// Pots: coins that obey rules. Only on the test chain (GROAT_TEST=1) for now.
//
// A pot holds coins that belong to nobody's key. It opens with fixed terms: who may put coins in, until when, and a short
// list of "ways out", each saying who may use it, where the coins go and what has to be true. Nothing can change the
// terms, and every way out empties the pot. There are no programs in here: every pot is judged by `applyPot`.
import { type Moment, type Now, waited } from './clock.ts';
import { STEP_TEXT_MAX } from './config.ts';
import { isValidAddress } from './crypto.ts';
import { checkSafeStep, type SafeStep } from './safe.ts';

export const MAX_WAYS = 8;
export const MAX_NAMED = 8;
/** People a pot can have to pay back. */
export const MAX_GIVERS = 64;
const MAX_WAIT = 20 * 365 * 86_400;

export interface Way {
  /** who may use it */
  by: string[] | 'anyone';
  /** an address, or 'back': everyone gets back what they put in */
  to: string;
  /** seconds since the pot opened */
  wait?: number;
  /** only when the pot has reached its goal, or only when it hasn't */
  when?: 'full' | 'short';
}
export interface Terms {
  kind: string;
  note: string;
  /** who may put coins in */
  from: string[] | 'anyone';
  /** the smallest amount someone may put in */
  least: number;
  /** each person puts in exactly `least`, once */
  even?: true;
  goal?: number;
  /** seconds after which nothing more can be put in */
  until?: number;
  ways: Way[];
}
export interface Pot {
  terms: Terms;
  balance: number;
  /** [address, how much], in the order they first paid */
  given: [string, number][];
  opened: Moment;
  closed?: { at: Moment; way: number };
}
export type PotStep = { do: 'open'; terms: Terms } | { do: 'put'; pot: string } | { do: 'take'; pot: string; way: number };
export type Step = PotStep | SafeStep;

const units = (n: unknown, min = 1): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= min;
const people = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= MAX_NAMED && v.every(isValidAddress) && new Set(v).size === v.length;
const onlyKeys = (o: object, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
const plain = (o: unknown): o is Record<string, any> => typeof o === 'object' && o !== null && !Array.isArray(o);
const seconds = (n: unknown) => units(n) && n <= MAX_WAIT;

export function checkTerms(t: any): string | null {
  if (!plain(t) || !onlyKeys(t, ['kind', 'note', 'from', 'least', 'even', 'goal', 'until', 'ways'])) return 'malformed terms';
  if (typeof t.kind !== 'string' || !/^[a-z]{1,16}$/.test(t.kind)) return 'bad kind';
  if (typeof t.note !== 'string' || t.note.length > 80) return 'the note must be at most 80 characters';
  if (t.from !== 'anyone' && !people(t.from)) return 'bad list of who may put coins in';
  if (!units(t.least)) return 'bad smallest amount';
  if (t.goal !== undefined && !units(t.goal)) return 'bad goal';
  if (t.until !== undefined && !seconds(t.until)) return 'bad end for putting coins in';
  if (t.even !== undefined && (t.even !== true || t.from === 'anyone' || t.goal !== t.least * t.from.length)) return 'even stakes must add up to the goal';
  if (!Array.isArray(t.ways) || t.ways.length < 1 || t.ways.length > MAX_WAYS) return `a pot needs 1 to ${MAX_WAYS} ways out`;
  for (const w of t.ways) {
    if (!plain(w) || !onlyKeys(w, ['by', 'to', 'wait', 'when'])) return 'malformed way out';
    if (w.by !== 'anyone' && !people(w.by)) return 'bad list of who may use a way out';
    if (w.to !== 'back' && !isValidAddress(w.to)) return 'bad destination';
    if (w.wait !== undefined && !seconds(w.wait)) return 'bad wait';
    if (w.when !== undefined && ((w.when !== 'full' && w.when !== 'short') || t.goal === undefined)) return 'bad condition';
  }
  // Nobody may use up the places with tiny amounts.
  if (t.from === 'anyone' && t.ways.some((w: Way) => w.to === 'back') && !(t.goal !== undefined && t.least * MAX_GIVERS >= t.goal)) {
    return `the smallest amount must be at least 1/${MAX_GIVERS} of the goal`;
  }
  return null;
}

/** Reads the `step` text of a transaction. There is exactly one way to write each step. */
export function parseStep(text: unknown): Step | string {
  if (typeof text !== 'string' || text.length > STEP_TEXT_MAX) return 'malformed step';
  let s: any;
  try { s = JSON.parse(text); } catch { return 'malformed step'; }
  if (!plain(s) || JSON.stringify(s) !== text) return 'malformed step';
  const safe = checkSafeStep(s);
  if (safe !== undefined) return safe ?? (s as Step);
  if (s.do === 'open') return onlyKeys(s, ['do', 'terms']) ? checkTerms(s.terms) ?? (s as Step) : 'malformed step';
  if (s.do !== 'put' && s.do !== 'take') return 'unknown step';
  if (typeof s.pot !== 'string' || !/^[0-9a-f]{64}$/.test(s.pot)) return 'bad pot id';
  if (s.do === 'put') return onlyKeys(s, ['do', 'pot']) ? (s as Step) : 'malformed step';
  return onlyKeys(s, ['do', 'pot', 'way']) && units(s.way, 0) ? (s as Step) : 'malformed step';
}

export const isPotStep = (s: Step): s is PotStep => s.do === 'open' || s.do === 'put' || s.do === 'take';

/** Why `by` can't use way `i` of the pot right now, or null. */
export function wayBlocked(p: Pot, i: number, by: string, now: Now): string | null {
  const w = p.terms.ways[i];
  if (!w) return 'no such way out';
  if (p.closed) return 'this pot is closed';
  if (w.by !== 'anyone' && !w.by.includes(by)) return 'this address may not use that way out';
  if (w.when === 'full' && p.balance < p.terms.goal!) return 'the pot has not reached its goal';
  if (w.when === 'short' && p.balance >= p.terms.goal!) return 'the pot has reached its goal';
  if (w.wait !== undefined && !waited(p.opened, now, w.wait)) return 'it is too early for that';
  return null;
}

/**
 * Whether it's too late to put coins in. Judged by the block before this one (`before`): a rule that says "only until"
 * must not depend on the time a miner is still writing, or moving that time a little could spoil a good block.
 */
export const tooLate = (p: Pot, before: Now): boolean => p.terms.until !== undefined && waited(p.opened, before, p.terms.until);

/**
 * The rules. `pot` is the pot the step is about (undefined when opening), `amount` the coins coming in with it.
 * Returns the pot afterwards and who gets paid, or an error. Never changes `pot` itself.
 */
export function applyPot(step: PotStep, by: string, amount: number, pot: Pot | undefined, now: Now, before: Now): { pot: Pot; pay: [string, number][] } | string {
  if (step.do === 'open') return putIn({ terms: step.terms, balance: 0, given: [], opened: { height: now.height, time: now.time } }, by, amount);
  if (!pot) return 'no such pot';
  if (pot.closed) return 'this pot is closed';
  if (step.do === 'put') return tooLate(pot, before) ? 'it is too late to put coins in' : putIn(pot, by, amount);
  if (amount !== 0) return 'this step takes no coins';
  const blocked = wayBlocked(pot, step.way, by, now);
  if (blocked) return blocked;
  const { to } = pot.terms.ways[step.way];
  const pay: [string, number][] = to === 'back' ? pot.given : [[to, pot.balance]];
  // Can't happen. If it ever could, the coins stay where they are.
  if (pay.reduce((s, [, n]) => s + n, 0) !== pot.balance) return 'the pot does not add up';
  return { pot: { ...pot, balance: 0, closed: { at: { height: now.height, time: now.time }, way: step.way } }, pay };
}

function putIn(p: Pot, by: string, amount: number): { pot: Pot; pay: [] } | string {
  const { terms } = p;
  if (terms.from !== 'anyone' && !terms.from.includes(by)) return "this address can't put coins in this pot";
  if (amount < terms.least) return 'that is less than the smallest amount for this pot';
  const i = p.given.findIndex(([a]) => a === by);
  if (terms.even && (i >= 0 || amount !== terms.least)) return 'everyone puts in the same amount, once';
  // Only pots that give coins back need to know who gave what.
  const given: [string, number][] = p.given.map(([a, n]) => [a, n]);
  if (terms.even || terms.ways.some((w) => w.to === 'back')) {
    if (i >= 0) given[i][1] += amount;
    else if (given.length >= MAX_GIVERS) return 'this pot has no room for more people';
    else given.push([by, amount]);
  }
  return { pot: { ...p, balance: p.balance + amount, given }, pay: [] };
}

// ---- ready-made terms: times in seconds --------------------------------------------------------------------------

/**
 * A bet between two people. The second one has to join before `join`, so not after the result is known. The referee picks
 * the winner and can do nothing else; either can give in; undecided by `end` = back.
 */
export function betTerms(o: { a: string; b: string; referee: string; stake: number; join: number; end: number; note?: string }): Terms {
  return { kind: 'bet', note: o.note ?? '', from: [o.a, o.b], least: o.stake, even: true, goal: 2 * o.stake, until: o.join, ways: [
    { by: [o.referee, o.b], to: o.a, when: 'full' },
    { by: [o.referee, o.a], to: o.b, when: 'full' },
    { by: [o.a, o.b], to: 'back', when: 'short' },
    { by: 'anyone', to: 'back', wait: o.end },
  ] };
}

/**
 * Paying for something: the buyer releases it, the seller refunds it, a referee can do either. If nobody does, it ends
 * with the seller when there is a referee to complain to, and otherwise with the buyer.
 */
export function dealTerms(o: { buyer: string; seller: string; referee?: string; end: number; note?: string }): Terms {
  const ref = o.referee ? [o.referee] : [];
  return { kind: 'deal', note: o.note ?? '', from: [o.buyer], least: 1, ways: [
    { by: [o.buyer, ...ref], to: o.seller },
    { by: [o.seller, ...ref], to: o.buyer },
    { by: 'anyone', to: o.referee ? o.seller : o.buyer, wait: o.end },
  ] };
}

/** Chipping in until `end`: pays out if the goal was reached; if it wasn't, everyone gets their coins back. */
export function groupTerms(o: { to: string; goal: number; end: number; note?: string }): Terms {
  return { kind: 'group', note: o.note ?? '', from: 'anyone', least: Math.ceil(o.goal / MAX_GIVERS), goal: o.goal, until: o.end, ways: [
    { by: 'anyone', to: o.to, when: 'full' },
    { by: 'anyone', to: 'back', when: 'short', wait: o.end },
  ] };
}
