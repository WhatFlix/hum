// Safe by default: every account is protected by the chain's own rules, without its owner doing anything. Only on the
// test chain (GROAT_TEST=1) for now.
//
//   - An account can spend up to its limit at once, fees and coins put into pots included.
//   - Anything more has to be asked for, and leaves after the wait. Until then the owner or a guard can stop it.
//   - A guard, if there is one, can also send everything to the refuge: an address the owner chose beforehand.
//   - An heir, if there is one, can take over when the account hasn't been used for a long time.
//   - Changing these rules is something to ask for too. Otherwise a thief would simply change them.
//
// So a stolen key gets a thief one small limit at a time, and everything else announces itself before it leaves.
//
// Stopping has to work whatever a thief with the same key does. So each thing asked for sets STOP_FEE aside, which pays for
// what ends it, whether that's `stop` or `finish`. Those two need no coins, no room in the limit and no turn in the
// account's order of payments (nonce): they name what they end, which can only happen once. `rescue` and `inherit` are paid
// from the coins they move, for the same reason. Miners put `stop` and `rescue` first (Chain.createTemplate).
import { type Moment, type Now, waited } from './clock.ts';
import { COIN, TEST_CHAIN } from './config.ts';
import { isValidAddress } from './crypto.ts';

export interface Rules {
  /** how much may leave without asking, per `wait` */
  limit: number;
  /** seconds before anything bigger leaves */
  wait: number;
  guards: string[];
  /** where a guard can send everything; '' = no guards */
  refuge: string;
  /** '' = none */
  heir: string;
  /** seconds without a sign of the owner before the heir may take over; 0 = no heir */
  heirAfter: number;
}
export interface Asked { id: string; at: Moment; wait: number; to?: string; amount?: number; rules?: Rules }
export interface Safe {
  /** missing = the default */
  rules?: Rules;
  /** spent without asking since `from` */
  used: number;
  from: Moment;
  seen?: Moment;
  asked: Asked[];
}
export interface Holder { balance: number; nonce: number; safe?: Safe }

export type SafeStep =
  | { do: 'rules'; rules: Rules }
  | { do: 'ask'; to: string; amount: number }
  | { do: 'finish' | 'stop'; of: string; id: string }
  | { do: 'rescue' | 'inherit'; of: string }
  | { do: 'here' };

const DAY = 86_400;
export const DEFAULT_RULES: Rules = { limit: 10 * COIN, wait: TEST_CHAIN ? 300 : DAY, guards: [], refuge: '', heir: '', heirAfter: 0 };
export const MIN_LIMIT = COIN / 10;
const MIN_WAIT = 60;
const MAX_WAIT = 90 * DAY;
export const MAX_ASKED = 8;
/** Set aside with everything asked for, to pay for stopping or finishing it. Also the most `rescue` and `inherit` may cost. */
export const STOP_FEE = 10_000;
/** Steps that send nothing may go this far over the limit, so that there's always something left to ask with. */
export const STEP_ROOM = 20 * STOP_FEE;
export const OVER_LIMIT = "that's more than this account can send at once";

export const rulesOf = (a: Holder | undefined): Rules => a?.safe?.rules ?? DEFAULT_RULES;
/** Coins on their way out, with what's set aside to end each: still the account's, but no longer part of its balance. */
export const leaving = (a: Holder | undefined): number => (a?.safe?.asked ?? []).reduce((s, x) => s + (x.amount ?? 0) + STOP_FEE, 0);
export const roomLeft = (a: Holder | undefined, now: Now): number => {
  const r = rulesOf(a);
  return !a?.safe || waited(a.safe.from, now, r.wait) ? r.limit : Math.max(0, r.limit - a.safe.used);
};

const int = (n: unknown, min: number, max = Number.MAX_SAFE_INTEGER): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max;
const keys = (o: any, want: string) => typeof o === 'object' && o !== null && !Array.isArray(o) && Object.keys(o).join() === want;

export function checkRules(r: any, owner?: string): string | null {
  if (!keys(r, 'limit,wait,guards,refuge,heir,heirAfter')) return 'malformed rules';
  if (!int(r.limit, MIN_LIMIT)) return `the limit must be at least ${MIN_LIMIT / COIN}`;
  if (!int(r.wait, MIN_WAIT, MAX_WAIT)) return 'the wait must be between a minute and 90 days';
  if (!Array.isArray(r.guards) || r.guards.length > 4 || !r.guards.every(isValidAddress) || new Set(r.guards).size !== r.guards.length) return 'bad guards';
  if (r.guards.length ? !isValidAddress(r.refuge) : r.refuge !== '') return 'guards and a safe place go together';
  if (r.guards.includes(r.refuge)) return "the safe place can't belong to a guard";
  if (r.heir === '' ? r.heirAfter !== 0 : !isValidAddress(r.heir) || !int(r.heirAfter, 2 * r.wait, 20 * 365 * DAY)) return "the heir's wait must be at least twice as long as the one for big payments";
  if (owner && (r.guards.includes(owner) || r.refuge === owner || r.heir === owner)) return 'the guard, the safe place and the heir must be other addresses than this one';
  return null;
}

/** Checks a step's form. Returns undefined if it isn't one of these at all. */
export function checkSafeStep(s: any): string | null | undefined {
  switch (s.do) {
    case 'rules': return keys(s, 'do,rules') ? checkRules(s.rules) : 'malformed step';
    case 'ask': return keys(s, 'do,to,amount') && isValidAddress(s.to) && int(s.amount, 1) ? null : 'malformed step';
    case 'finish': case 'stop': return keys(s, 'do,of,id') && isValidAddress(s.of) && typeof s.id === 'string' && /^[0-9a-f]{64}$/.test(s.id) ? null : 'malformed step';
    case 'rescue': case 'inherit': return keys(s, 'do,of') && isValidAddress(s.of) ? null : 'malformed step';
    case 'here': return keys(s, 'do') ? null : 'malformed step';
    default: return undefined;
  }
}

/** Counts `cost` against the account's limit. Changes `a` (a copy), or returns why not. */
export function spend(a: Holder, cost: number, now: Now, sendsNothing = false): string | null {
  const old = a.safe, { limit, wait } = rulesOf(a);
  const fresh = !old || waited(old.from, now, wait);
  if ((fresh ? 0 : old.used) + cost > limit + (sendsNothing ? STEP_ROOM : 0)) return OVER_LIMIT;
  a.safe = { ...old, asked: old?.asked ?? [], used: (fresh ? 0 : old.used) + cost, from: fresh ? { height: now.height, time: now.time } : old.from };
  return null;
}

/** Whether a step ends one thing that was asked for: see above. */
export const settles = (s: { do: string }): boolean => s.do === 'stop' || s.do === 'finish';
/** Whether a step is paid from the coins it's about, not by whoever signs it. */
export const paysItself = (s: { do: string }): boolean => settles(s) || s.do === 'rescue' || s.do === 'inherit';
/** What a step costs its signer besides the fee. An account's very first step may set the rules at once: nothing waits. */
export const setAside = (s: { do: string }, nonce: number): number => (s.do === 'ask' || (s.do === 'rules' && nonce > 1) ? STOP_FEE : 0);

/** Anything an account signs shows that its owner is there. Changes `a` (a copy). */
export function seenNow(a: Holder, now: Now): void {
  if (a.safe?.rules?.heir) a.safe = { ...a.safe, seen: { height: now.height, time: now.time } };
}

/**
 * Carries out a step that `by` signed as transaction `id`. `fee` is what it still has to pay: 0 unless it `paysItself`.
 * `get` gives a copy of an account that may be changed, and has to give the same copy when asked again. Returns why not, or
 * null.
 */
export function applySafe(step: SafeStep, by: string, id: string, fee: number, now: Now, get: (address: string) => Holder, maturing: (address: string) => number): string | null {
  const at: Moment = { height: now.height, time: now.time };
  const set = (a: Holder, rules: Rules) => { a.safe = { ...a.safe!, rules, ...(rules.heir ? { seen: at } : {}) }; if (!rules.heir) delete a.safe.seen; };
  const me = get(by);

  if (step.do === 'here') return rulesOf(me).heir ? null : 'this account has no heir'; // `seenNow` has noted it
  if (step.do === 'ask' || step.do === 'rules') {
    if (step.do === 'rules') {
      const bad = checkRules(step.rules, by);
      if (bad) return bad;
      // The very first thing an account does: nobody has had a chance to steal its key from anywhere yet.
      if (me.nonce === 1) { set(me, step.rules); return null; }
    }
    if (me.safe!.asked.length >= MAX_ASKED) return `at most ${MAX_ASKED} things can wait at once: stop them or let them finish first`;
    const ask: Asked = { id, at, wait: rulesOf(me).wait };
    if (step.do === 'rules') ask.rules = step.rules;
    else {
      me.balance -= step.amount;
      ask.to = step.to;
      ask.amount = step.amount;
    }
    me.balance -= STOP_FEE;
    if (me.balance < maturing(by)) return 'insufficient funds';
    me.safe = { ...me.safe!, asked: [...me.safe!.asked, ask] };
    return null;
  }

  const it = get(step.of);
  const rules = rulesOf(it);
  const guard = rules.guards.includes(by);
  if (step.do === 'finish' || step.do === 'stop') {
    const ask = it.safe?.asked.find((x) => x.id === step.id);
    if (!ask) return 'that is not waiting: it was stopped, or has already happened';
    if (step.do === 'stop' && by !== step.of && !guard) return 'only the owner or a guard can stop that';
    if (step.do === 'finish' && !waited(ask.at, now, ask.wait)) return 'the wait is not over';
    it.safe = { ...it.safe!, asked: it.safe!.asked.filter((x) => x !== ask) };
    it.balance += STOP_FEE - fee;
    if (step.do === 'stop') it.balance += ask.amount ?? 0;
    else if (ask.rules) set(it, ask.rules);
    else get(ask.to!).balance += ask.amount!;
    return null;
  }
  if (step.do === 'rescue' && !guard) return 'only a guard can do that';
  if (step.do === 'inherit') {
    if (rules.heir !== by) return 'only the heir can do that';
    if (!waited(it.safe!.seen!, now, rules.heirAfter)) return 'it is too early for that';
  }
  const sum = it.balance - maturing(step.of) + leaving(it);
  if (sum <= fee) return 'there is nothing there';
  it.balance -= it.balance - maturing(step.of);
  it.safe = { ...it.safe!, asked: [] };
  get(step.do === 'rescue' ? rules.refuge : by).balance += sum - fee;
  return null;
}
