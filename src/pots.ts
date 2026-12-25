// Pots: coins that obey rules. Only on the test chain (GROAT_TEST=1) for now.
//
// A pot holds coins that belong to nobody's key. It opens with fixed terms: who may put coins in, and a short list of
// "ways out", each saying who may use it, where the coins go and how long it takes. Nothing can change the terms.
// There are no programs in here: every pot, whatever it's for, is judged by the one function `applyPot`.
//
// No rule ever says "only before": waiting longer never makes an allowed step forbidden by the clock. So a miner who
// moves a block's time forward a little can't turn a good block into a bad one.
import { isValidAddress } from './crypto.ts';
import { TARGET_BLOCK_TIME } from './config.ts';

export const POT_TEXT_MAX = 4_000;
export const MAX_WAYS = 8;
export const MAX_NAMED = 8;
/** People a pot can have to pay back. */
export const MAX_GIVERS = 64;
const MAX_WAIT = 20 * 365 * 86_400;

export interface Way {
  /** who may use it */
  by: string[] | 'anyone';
  /** an address, 'any' (whoever uses it chooses) or 'back' (everyone gets back what they put in) */
  to: string;
  /** seconds since the pot opened, or since its owner last showed up */
  wait?: number;
  since?: 'open' | 'seen';
  /** seconds between asking and taking; meanwhile the guards can stop it */
  ask?: number;
  /** may take only part of it */
  part?: true;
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
  ways: Way[];
  /** who can stop a withdrawal that was asked for */
  guards?: string[];
  /** anything these people do counts as being seen */
  owners?: string[];
}
export interface Moment { height: number; time: number }
export interface Pot {
  terms: Terms;
  balance: number;
  /** [address, how much], in the order they first paid */
  given: [string, number][];
  opened: Moment;
  seen: Moment;
  asked?: { way: number; to: string; amount: number; at: Moment };
  closed?: { at: Moment; how: string };
}
export type Step =
  | { do: 'open'; terms: Terms }
  | { do: 'put'; pot: string }
  | { do: 'ask' | 'take'; pot: string; way: number; to?: string; amount?: number }
  | { do: 'stop' | 'seen'; pot: string };

/**
 * A wait is over when the time has passed and at least half the blocks that belong to it were mined. The time alone isn't
 * enough: after a night without mining, a miner could date a request to the evening before and use it at once.
 */
export function waited(from: Moment, now: Moment, seconds: number): boolean {
  return now.time - from.time >= seconds && now.height - from.height >= Math.floor(seconds / (2 * TARGET_BLOCK_TIME));
}

const units = (n: unknown, min = 1): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= min;
const people = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= MAX_NAMED && v.every(isValidAddress) && new Set(v).size === v.length;
const onlyKeys = (o: object, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
const plain = (o: unknown): o is Record<string, any> => typeof o === 'object' && o !== null && !Array.isArray(o);

export function checkTerms(t: any): string | null {
  if (!plain(t) || !onlyKeys(t, ['kind', 'note', 'from', 'least', 'even', 'goal', 'ways', 'guards', 'owners'])) return 'malformed terms';
  if (typeof t.kind !== 'string' || !/^[a-z]{1,16}$/.test(t.kind)) return 'bad kind';
  if (typeof t.note !== 'string' || t.note.length > 80) return 'the note must be at most 80 characters';
  if (t.from !== 'anyone' && !people(t.from)) return 'bad list of who may put coins in';
  if (!units(t.least)) return 'bad smallest amount';
  if (t.goal !== undefined && !units(t.goal)) return 'bad goal';
  if (t.even !== undefined && (t.even !== true || t.from === 'anyone' || t.goal !== t.least * t.from.length)) return 'even stakes must add up to the goal';
  for (const k of ['guards', 'owners'] as const) if (t[k] !== undefined && !people(t[k])) return `bad ${k}`;
  if (!Array.isArray(t.ways) || t.ways.length < 1 || t.ways.length > MAX_WAYS) return `a pot needs 1 to ${MAX_WAYS} ways out`;
  for (const w of t.ways) {
    if (!plain(w) || !onlyKeys(w, ['by', 'to', 'wait', 'since', 'ask', 'part', 'when'])) return 'malformed way out';
    if (w.by !== 'anyone' && !people(w.by)) return 'bad list of who may use a way out';
    if (w.to !== 'any' && w.to !== 'back' && !isValidAddress(w.to)) return 'bad destination';
    if (w.by === 'anyone' && w.to === 'any') return 'anyone could empty this pot';
    if (w.wait !== undefined && !(units(w.wait) && w.wait <= MAX_WAIT)) return 'bad wait';
    if (w.since !== undefined && (w.wait === undefined || (w.since !== 'open' && !(w.since === 'seen' && t.owners)))) return 'bad start of a wait';
    if (w.ask !== undefined && !(units(w.ask) && w.ask <= MAX_WAIT)) return 'bad delay';
    if (w.part !== undefined && (w.part !== true || w.to === 'back')) return 'bad part';
    if (w.when !== undefined && ((w.when !== 'full' && w.when !== 'short') || t.goal === undefined)) return 'bad condition';
  }
  if (t.ways.some((w: Way) => w.to === 'back')) {
    // What was put in must still be there to be given back, and nobody may use up the places with tiny amounts.
    if (t.ways.some((w: Way) => w.part)) return "a pot that gives coins back can't be emptied in parts";
    if (t.from === 'anyone' && !(t.goal !== undefined && t.least * MAX_GIVERS >= t.goal)) return `the smallest amount must be at least 1/${MAX_GIVERS} of the goal`;
  }
  return null;
}

/** Reads the `pot` text of a transaction. There is exactly one way to write each step. */
export function parseStep(text: unknown): Step | string {
  if (typeof text !== 'string' || text.length > POT_TEXT_MAX) return 'malformed pot step';
  let s: any;
  try { s = JSON.parse(text); } catch { return 'malformed pot step'; }
  if (!plain(s) || JSON.stringify(s) !== text) return 'malformed pot step';
  if (s.do === 'open') return onlyKeys(s, ['do', 'terms']) ? checkTerms(s.terms) ?? (s as Step) : 'malformed pot step';
  if (typeof s.pot !== 'string' || !/^[0-9a-f]{64}$/.test(s.pot)) return 'bad pot id';
  if (s.do === 'put' || s.do === 'stop' || s.do === 'seen') return onlyKeys(s, ['do', 'pot']) ? (s as Step) : 'malformed pot step';
  if (s.do !== 'ask' && s.do !== 'take') return 'unknown pot step';
  if (!onlyKeys(s, ['do', 'pot', 'way', 'to', 'amount']) || !units(s.way, 0)) return 'malformed pot step';
  if (s.to !== undefined && !isValidAddress(s.to)) return 'bad destination';
  if (s.amount !== undefined && !units(s.amount)) return 'bad amount';
  return s as Step;
}

/** Why `by` can't use way `i` of the pot right now, or null. `asking`: about to ask for it rather than take it. */
export function wayBlocked(p: Pot, i: number, by: string, now: Moment, asking = false): string | null {
  const w = p.terms.ways[i];
  if (!w) return 'no such way out';
  if (p.closed) return 'this pot is closed';
  if (w.by !== 'anyone' && !w.by.includes(by)) return "this address may not use that way out";
  if (w.when === 'full' && p.balance < p.terms.goal!) return 'the pot has not reached its goal';
  if (w.when === 'short' && p.balance >= p.terms.goal!) return 'the pot has reached its goal';
  if (w.wait !== undefined && !waited(w.since === 'seen' ? p.seen : p.opened, now, w.wait)) return 'it is too early for that';
  if (asking) return w.ask === undefined ? "that way out doesn't need asking" : null;
  if (w.ask !== undefined && (p.asked?.way !== i || !waited(p.asked.at, now, w.ask))) return p.asked?.way === i ? 'the waiting time is not over' : 'ask for it first';
  return null;
}

/**
 * The rules. `pot` is the pot the step is about (undefined when opening), `amount` the coins coming in with it.
 * Returns the pot afterwards and who gets paid, or an error. Never changes `pot` itself.
 */
export function applyPot(step: Step, by: string, amount: number, pot: Pot | undefined, now: Moment): { pot: Pot; pay: [string, number][] } | string {
  if (step.do === 'open') return putIn({ terms: step.terms, balance: 0, given: [], opened: now, seen: now }, by, amount);
  if (!pot) return 'no such pot';
  if (pot.closed) return 'this pot is closed';
  const owner = pot.terms.owners?.includes(by);
  const next: Pot = owner ? { ...pot, seen: now } : { ...pot };
  if (step.do === 'put') return putIn(next, by, amount);
  if (amount !== 0) return 'this step takes no coins';
  if (step.do === 'seen') return owner ? { pot: next, pay: [] } : 'only its owner can do that';
  if (step.do === 'stop') {
    if (!pot.asked) return 'nothing was asked for';
    if (!pot.terms.guards?.includes(by) && !owner) return 'only a guard can stop that';
    delete next.asked;
    return { pot: next, pay: [] };
  }

  const blocked = wayBlocked(pot, step.way, by, now, step.do === 'ask');
  if (blocked) return blocked;
  const w = pot.terms.ways[step.way];
  let to = w.to;
  let sum = pot.balance;
  if (step.do === 'take' && w.ask !== undefined) {
    // Exactly what was asked for: the guards agreed to that and nothing else.
    if (step.to !== undefined || step.amount !== undefined) return 'that was settled when it was asked for';
    to = pot.asked!.to;
    sum = pot.asked!.amount;
  } else {
    if (w.to === 'any') {
      if (step.to === undefined) return 'say where the coins go';
      to = step.to;
    } else if (step.to !== undefined) return "that way out's destination is fixed";
    if (step.amount !== undefined) {
      if (!w.part) return 'that way out takes everything';
      sum = step.amount;
    }
  }
  if (sum > pot.balance) return 'there is not that much in the pot';
  if (step.do === 'ask') return { pot: { ...next, asked: { way: step.way, to, amount: sum, at: now } }, pay: [] };

  delete next.asked;
  next.balance -= sum;
  if (next.balance === 0) next.closed = { at: now, how: `way ${step.way}` };
  return { pot: next, pay: to === 'back' ? pot.given : [[to, sum]] };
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

// ---- ready-made terms ----------------------------------------------------------------------------------------------

const DAY = 86_400;
const clean = (t: Terms): Terms => JSON.parse(JSON.stringify(t)); // leaves out what's undefined

/**
 * A safe account. Taking coins out has to be asked for and then takes `delay`. Meanwhile any guard can stop it, or send
 * everything to `refuge`, chosen now; a guard can do nothing else. If the owner isn't seen for `heirAfter`, the heir may
 * take over.
 */
export function safeTerms(o: { owner: string; guards?: string[]; refuge?: string; heir?: string; heirAfter?: number; delay?: number; note?: string }): Terms {
  const ways: Way[] = [{ by: [o.owner], to: 'any', ask: o.delay ?? DAY, part: true }];
  if (o.guards?.length && o.refuge) ways.push({ by: o.guards, to: o.refuge });
  if (o.heir) ways.push({ by: [o.heir], to: o.heir, wait: o.heirAfter ?? 365 * DAY, since: 'seen' });
  return clean({ kind: 'safe', note: o.note ?? '', from: 'anyone', least: 1, ways, guards: o.guards?.length ? o.guards : undefined, owners: [o.owner] });
}

/** A bet between two people. The referee picks the winner and can do nothing else; either can give in; undecided = back. */
export function betTerms(o: { a: string; b: string; referee: string; stake: number; days: number; note?: string }): Terms {
  return { kind: 'bet', note: o.note ?? '', from: [o.a, o.b], least: o.stake, even: true, goal: 2 * o.stake, ways: [
    { by: [o.referee, o.b], to: o.a, when: 'full' },
    { by: [o.referee, o.a], to: o.b, when: 'full' },
    { by: [o.a, o.b], to: 'back', when: 'short' },
    { by: 'anyone', to: 'back', wait: Math.round(o.days * DAY) },
  ] };
}

/** Paying for something: the buyer releases it, the seller refunds it, a referee can do either. Then it goes to `end`. */
export function dealTerms(o: { buyer: string; seller: string; referee?: string; days: number; end: 'buyer' | 'seller'; note?: string }): Terms {
  const ref = o.referee ? [o.referee] : [];
  return { kind: 'deal', note: o.note ?? '', from: [o.buyer], least: 1, ways: [
    { by: [o.buyer, ...ref], to: o.seller },
    { by: [o.seller, ...ref], to: o.buyer },
    { by: 'anyone', to: o.end === 'buyer' ? o.buyer : o.seller, wait: Math.round(o.days * DAY) },
  ] };
}

/** Chipping in: pays out once the goal is reached; if it isn't by the end, everyone gets their coins back. */
export function groupTerms(o: { to: string; goal: number; days: number; note?: string }): Terms {
  return { kind: 'group', note: o.note ?? '', from: 'anyone', least: Math.ceil(o.goal / MAX_GIVERS), goal: o.goal, ways: [
    { by: 'anyone', to: o.to, when: 'full' },
    { by: 'anyone', to: 'back', when: 'short', wait: Math.round(o.days * DAY) },
  ] };
}
