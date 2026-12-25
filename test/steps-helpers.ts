// For the tests of what only the test chain has. A test file must set GROAT_TEST=1 before importing this.
import assert from 'node:assert/strict';
import type { Chain } from '../src/chain.ts';
import type { Step } from '../src/pots.ts';
import { leaving, settles } from '../src/safe.ts';
import { addressFromPublicKey } from '../src/crypto.ts';
import { signTx, txId, type Tx } from '../src/tx.ts';
import { add, FEE, grow, makeBlock, tempChain, who, type Who } from './helpers.ts';

export const miner = who();
export const bal = (c: Chain, a: string) => c.accounts.get(a)?.balance ?? 0;
export const nonce = (c: Chain, a: string) => c.accounts.get(a)?.nonce ?? 0;
export const total = (c: Chain) => [...c.accounts.values()].reduce((s, a) => s + a.balance + leaving(a), 0) + [...c.pots.values()].reduce((s, p) => s + p.balance, 0);
export function step(c: Chain, w: Who, s: Step, amount = 0, o: { nonce?: number; fee?: number } = {}): Tx {
  return signTx({ from: w.kp.publicKey, to: w.addr, amount, fee: o.fee ?? FEE, nonce: o.nonce ?? (settles(s) ? 0 : nonce(c, w.addr)), memo: '', step: JSON.stringify(s) }, w.kp);
}
/** Mines the transactions into one block; returns the error or null. No block may ever make or lose coins. */
export function mine(c: Chain, txs: Tx[], time?: number): string | null {
  const err = add(c, makeBlock(c, miner.addr, txs, time ? { time } : {}));
  assert.equal(total(c), c.supply, 'coins were made or lost');
  return err;
}
export const ok = (c: Chain, ...txs: Tx[]) => assert.equal(mine(c, txs), null);
export const no = (c: Chain, why: RegExp, tx: Tx) => assert.match(mine(c, [tx]) ?? 'accepted', why);
/** Lets `seconds` pass the ordinary way, a block every 5 seconds. */
export const pass = (c: Chain, seconds: number) => { grow(c, miner.addr, Math.ceil(seconds / 5), 5); };
/** Lets a wait of `seconds` end: its clock runs about 6 blocks behind. */
export const waitOut = (c: Chain, seconds: number) => pass(c, seconds + 35);
/** Stops the thing asked for in `ask`. */
export const stop = (c: Chain, w: Who, ask: Tx, o: { nonce?: number; fee?: number } = {}) => step(c, w, { do: 'stop', of: addressFromPublicKey(ask.from), id: txId(ask) }, 0, o);
/** A chain where each of `n` people has mined `blocks` blocks (half a coin each) that can be spent. */
export function setup(n: number, blocks = 2): { c: Chain; people: Who[] } {
  const c = tempChain(), people = Array.from({ length: n }, who);
  for (const p of people) grow(c, p.addr, blocks);
  grow(c, miner.addr, 12);
  return { c, people };
}
/** The same small random numbers every time (mulberry32). */
export function random(seed: number): (n: number) => number {
  return (n) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  };
}
