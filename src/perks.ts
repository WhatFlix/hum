// Perks: stamp cards that shops run on the chain ("buy 5 coffees, get one free").
//
// They are ordinary payments with special notes, so every node works out the same cards and no new chain is needed:
//   offer  shop -> shop      "perk new <stamps> <min> <reward>"   e.g. "perk new 5 1.5 Free coffee"
//   end    shop -> shop      "perk end <id>"
//   use    customer -> shop  "perk use <id>"
// <id> is the first 12 hex characters of the offer's payment id.
// A stamp is a payment of at least <min> to the shop, after the offer, that isn't itself a perk note.
// A use counts only if the customer has enough stamps at that point in the chain; it spends them.
// Everything is public, like every payment on the chain.
import type { Block } from './block.ts';
import type { Chain } from './chain.ts';
import { Follower } from './follow.ts';
import { COIN } from './config.ts';
import { addressFromPublicKey } from './crypto.ts';
import { COINBASE, txId, type Tx } from './tx.ts';

export const MAX_ACTIVE_PERKS = 5;
/** A payment earns a stamp only from this much (0.01), whatever a perk's minimum says: stamps can't be farmed with dust. */
export const MIN_STAMP_SPEND = COIN / 100;

/**
 * Blocks a till waits for before showing "Paid". Small payments count straight away, like cash; bigger ones wait
 * a little so that a payer can't take the payment back by mining a competing branch. `deepest`: the most blocks the
 * chain replaced at once in the last day; anything but small change then waits for that many more (see watch.ts).
 */
export function confirmationsFor(amount: number, deepest = 0): number {
  if (amount <= COIN) return 1;
  const extra = Math.min(MAX_EXTRA_CONFIRMATIONS, deepest);
  if (amount <= 10 * COIN) return 6 + extra; // about 30 seconds
  if (amount <= 100 * COIN) return 30 + extra; // about 2½ minutes
  if (amount <= 1_000 * COIN) return 120 + extra; // about 10 minutes
  return 360 + extra; // about half an hour: a switch that undoes more than that stops everything (see DEEP_SWITCH in watch.ts)
}
/** The same as a table, for the wallet's pages: up to this amount (null: any), wait for this many blocks. */
export const waitTable = (deepest = 0) => [COIN, 10 * COIN, 100 * COIN, 1_000 * COIN, null].map((upTo) => ({ upTo, blocks: confirmationsFor(upTo ?? Infinity, deepest) }));
/** At most half an hour more: beyond that a shop is better off reading the warning than waiting. */
const MAX_EXTRA_CONFIRMATIONS = 360;
export const PERK_ID_LEN = 12;
const NEW_RE = /^perk new (\d{1,2}) (\d{1,9}(?:\.\d{1,8})?) (\S.{0,39})$/;
const END_RE = /^perk end ([0-9a-f]{12})$/;
const USE_RE = /^perk use ([0-9a-f]{12})$/;

export interface Perk {
  id: string; shop: string; stamps: number; min: number; reward: string;
  height: number; ended: number | null; stampsGiven: number; uses: number;
}
export interface PerkUse { id: string; shop: string; customer: string; txid: string; height: number; reward: string }

export function offerMemo(stamps: number, min: number, reward: string): string {
  return `perk new ${stamps} ${(min / COIN).toFixed(8).replace(/\.?0+$/, '')} ${reward}`;
}
export const endMemo = (id: string) => `perk end ${id}`;
export const useMemo = (id: string) => `perk use ${id}`;
export const isPerkMemo = (memo: string) => memo.startsWith('perk ');

/** Checks an offer before a shop sends it. Returns an error message or null. */
export function checkOffer(stamps: number, min: number, reward: string): string | null {
  if (!Number.isInteger(stamps) || stamps < 2 || stamps > 20) return 'a card needs 2 to 20 stamps';
  if (!Number.isSafeInteger(min) || min < MIN_STAMP_SPEND) return 'enter a minimum spend of at least 0.01, like 1.5';
  if (reward.trim() !== reward || reward.length < 1 || reward.length > 40) return 'describe the reward in 1-40 characters';
  if (!NEW_RE.test(offerMemo(stamps, min, reward))) return 'that reward text has characters a perk note cannot hold';
  return null;
}

function parseUnits(s: string): number {
  const [w, f = ''] = s.split('.');
  return Number(w) * COIN + Number(f.padEnd(8, '0'));
}

/** Every perk on the chain, kept in step with the tip (see follow.ts). */
export class PerkIndex {
  private perks = new Map<string, Perk>(); // by id
  private stamps = new Map<string, number>(); // `${id} ${customer}` -> stamps held now
  private paidShops = new Map<string, Set<string>>(); // customer -> shops they have paid since a perk began
  private uses: PerkUse[] = [];
  private readonly chain: Chain;
  private readonly follower: Follower<{ perks: Map<string, Perk>; stamps: Map<string, number>; paidShops: Map<string, Set<string>>; uses: PerkUse[] }>;

  constructor(chain: Chain) {
    this.chain = chain;
    this.follower = new Follower(chain, {
      fresh: () => ({ perks: new Map(), stamps: new Map(), paidShops: new Map(), uses: [] }),
      get: () => ({ perks: this.perks, stamps: this.stamps, paidShops: this.paidShops, uses: this.uses }),
      set: (s) => { this.perks = s.perks; this.stamps = s.stamps; this.paidShops = s.paidShops; this.uses = s.uses; },
      apply: (b) => this.apply(b),
    });
  }

  private sync() {
    this.follower.sync();
  }

  private active(shop: string): Perk[] {
    return [...this.perks.values()].filter((p) => p.shop === shop && p.ended === null);
  }

  private apply(block: Block) {
    for (const tx of block.txs) {
      if (tx.from === COINBASE) continue;
      const from = addressFromPublicKey(tx.from);
      const id = txId(tx);
      if (from === tx.to) {
        const n = NEW_RE.exec(tx.memo);
        if (n && this.active(from).length < MAX_ACTIVE_PERKS) {
          const pid = id.slice(0, PERK_ID_LEN);
          if (!this.perks.has(pid)) this.perks.set(pid, { id: pid, shop: from, stamps: Number(n[1]), min: parseUnits(n[2]), reward: n[3], height: block.height, ended: null, stampsGiven: 0, uses: 0 });
        }
        const e = END_RE.exec(tx.memo);
        const p = e && this.perks.get(e[1]);
        if (p && p.shop === from && p.ended === null) p.ended = block.height;
        continue;
      }
      const u = USE_RE.exec(tx.memo);
      if (u) {
        const p = this.perks.get(u[1]);
        if (!p || p.shop !== tx.to || p.ended !== null) continue;
        const key = `${p.id} ${from}`;
        const have = this.stamps.get(key) ?? 0;
        if (have < p.stamps) continue; // not enough stamps: the note is ignored
        this.stamps.set(key, have - p.stamps);
        p.uses++;
        this.uses.push({ id: p.id, shop: p.shop, customer: from, txid: id, height: block.height, reward: p.reward });
        continue;
      }
      if (isPerkMemo(tx.memo)) continue;
      for (const p of this.active(tx.to)) {
        if (tx.amount < Math.max(p.min, MIN_STAMP_SPEND)) continue;
        const key = `${p.id} ${from}`;
        this.stamps.set(key, (this.stamps.get(key) ?? 0) + 1);
        p.stampsGiven++;
        let shops = this.paidShops.get(from);
        if (!shops) this.paidShops.set(from, (shops = new Set()));
        shops.add(p.shop);
      }
    }
  }

  get(id: string): Perk | undefined {
    this.sync();
    return this.perks.get(id);
  }

  /** A shop's perks, newest first; ended ones too unless `activeOnly`. */
  forShop(shop: string, activeOnly = false): Perk[] {
    this.sync();
    return [...this.perks.values()].filter((p) => p.shop === shop && (!activeOnly || p.ended === null)).sort((a, b) => b.height - a.height);
  }

  stampsOf(id: string, customer: string): number {
    this.sync();
    return this.stamps.get(`${id} ${customer}`) ?? 0;
  }

  /** The customer's cards: every running perk of a shop they have earned a stamp from. */
  cardsFor(customer: string): { perk: Perk; have: number }[] {
    this.sync();
    const out: { perk: Perk; have: number }[] = [];
    for (const shop of this.paidShops.get(customer) ?? []) {
      for (const perk of this.active(shop)) out.push({ perk, have: this.stamps.get(`${perk.id} ${customer}`) ?? 0 });
    }
    return out.sort((a, b) => b.have / b.perk.stamps - a.have / a.perk.stamps);
  }

  /** Perks used at a shop, newest first. */
  usesAt(shop: string, limit = 20): PerkUse[] {
    this.sync();
    const out: PerkUse[] = [];
    for (let i = this.uses.length - 1; i >= 0 && out.length < limit; i--) if (this.uses[i].shop === shop) out.push(this.uses[i]);
    return out;
  }

  /** What a perk note waiting in the mempool would do, judged against the chain so far. */
  pendingUse(tx: Tx): { perk: Perk; ok: boolean; reason?: string } | null {
    const u = USE_RE.exec(tx.memo);
    if (!u) return null;
    const perk = this.get(u[1]);
    if (!perk || perk.shop !== tx.to) return null;
    if (perk.ended !== null) return { perk, ok: false, reason: 'this perk has ended' };
    const have = this.stampsOf(perk.id, addressFromPublicKey(tx.from));
    return have >= perk.stamps ? { perk, ok: true } : { perk, ok: false, reason: `only ${have} of ${perk.stamps} stamps` };
  }
}
