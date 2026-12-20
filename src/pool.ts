// The phone pool: shares a node's mining rewards with the phones that help mine, in proportion to their work.
//
// Alone, a phone finds a block every few hours at best. In the pool:
//   - phones mine blocks that pay this node's mining address, and also send "shares": near misses that are
//     easier than a real block. Each share is checked here (one hash), so nobody can claim work they didn't do.
//   - each phone gets its own share difficulty, set so it sends one about every 20 seconds.
//   - this PC's own miners count too, by the speed they report (they're the owner's, so they're trusted).
//   - every block the pool mines is split by everyone's work in the 10 minutes before it.
//   - a split only counts once the block has 12 confirmations (so a block lost in a fork pays nobody), and a
//     phone is paid in an ordinary payment from the mining address once it's owed at least PAYOUT_MIN.
// The owner's own share simply stays at the mining address. Everything is saved so a power cut loses nothing.
import { powHashAsync, bitsToTarget, type BlockHeader } from './block.ts';
import { COIN } from './config.ts';
import type { Chain } from './chain.ts';
import { readJsonSafe, writeFileAtomic } from './safefile.ts';

export const WINDOW_MS = 10 * 60_000;
export const CONFIRMS = 12;
export const PAYOUT_MIN = COIN / 20; // 0.05
export const PAYOUT_FEE = 10_000; // 0.0001, taken from the payout
export const SHARE_SECONDS = 20;
export const MIN_SHARE_WORK = 32; // easiest share: about 32 hashes (each check costs the node one hash)
const MAX_PAYOUTS_PER_ROUND = 10;
const TWO_256 = 1n << 256n;

interface Pending { hash: string; height: number; split: Record<string, number> }
interface Payout { txid: string; to: string; amount: number; at: number; status: 'sent' | 'confirmed' | 'failed' }
interface State {
  enabled: boolean;
  owed: Record<string, number>; // units owed to each phone, not yet paid
  paid: Record<string, number>; // units paid to each phone so far (confirmed)
  pending: Pending[]; // pool blocks waiting for confirmations
  counted: string[]; // pool block hashes already split (recent)
  payouts: Payout[]; // recent payouts
}

export interface PoolDeps {
  chain: Chain;
  file: string;
  /** The address pool blocks pay (this node's mining address), or null if the wallet can't spend from it. */
  address: () => string | null;
  /** Sends a payment from the pool address; returns the txid or throws. */
  pay: (to: string, amount: number, fee: number, memo: string) => string;
  log?: (msg: string) => void;
}

export class Pool {
  readonly state: State;
  private readonly d: PoolDeps;
  private work: { address: string; work: number; at: number }[] = [];
  private diff = new Map<string, { work: number; since: number; shares: number }>();
  private seenShares = new Set<string>();
  private lastTip = '';
  private lastTick = Date.now();

  constructor(d: PoolDeps) {
    this.d = d;
    const { value } = readJsonSafe<Partial<State>>(d.file, {});
    this.state = { enabled: false, owed: {}, paid: {}, pending: [], counted: [], payouts: [], ...value };
  }

  get enabled() {
    return this.state.enabled && this.d.address() !== null;
  }

  setEnabled(on: boolean) {
    if (on && !this.d.address()) throw new Error("the pool needs a mining address this wallet can spend from");
    this.state.enabled = on;
    this.save();
  }

  private save() {
    writeFileAtomic(this.d.file, JSON.stringify(this.state), { backup: true });
  }

  /** Adds `work` (expected hashes) for `address` to the 10-minute window. */
  credit(address: string, work: number, at = Date.now()) {
    if (!(work > 0)) return;
    this.work.push({ address, work, at });
    while (this.work.length && this.work[0].at < at - WINDOW_MS) this.work.shift();
    if (this.work.length > 200_000) this.work.splice(0, this.work.length - 200_000);
  }

  /** Each address's part of the work in the window, as fractions that add up to 1. */
  shares(at = Date.now()): Map<string, number> {
    const totals = new Map<string, number>();
    let all = 0;
    for (const w of this.work) if (w.at >= at - WINDOW_MS && w.at <= at) {
      totals.set(w.address, (totals.get(w.address) ?? 0) + w.work);
      all += w.work;
    }
    for (const [a, v] of totals) totals.set(a, v / all);
    return totals;
  }

  // ---- shares from phones --------------------------------------------------------------

  /** The share target for a phone mining at about `rate` hashes a second (hex, 64 chars), never harder than a block. */
  shareTarget(address: string, rate: number, blockBits: number): string {
    const now = Date.now();
    let d = this.diff.get(address);
    if (!d) {
      if (this.diff.size >= 5000) this.diff.delete(this.diff.keys().next().value!);
      // Before a phone has measured its speed, guess a slow phone's (most are 20-300 guesses a second).
      const guess = Number.isFinite(rate) && rate > 0 ? rate : 30;
      d = { work: Math.max(MIN_SHARE_WORK, Math.round(guess * SHARE_SECONDS)), since: now, shares: 0 };
      this.diff.set(address, d);
    } else if (now - d.since >= 60_000 || (now - d.since >= 10_000 && d.shares >= 6)) {
      // Every minute, or sooner when shares pour in much faster than planned.
      // Retune from what actually arrived: aim for one share every SHARE_SECONDS.
      const elapsed = (now - d.since) / 1000;
      const measured = (d.shares * d.work) / elapsed;
      d.work = Math.max(MIN_SHARE_WORK, Math.round(d.shares ? measured * SHARE_SECONDS : d.work / 2));
      d.since = now;
      d.shares = 0;
    }
    let target = TWO_256 / BigInt(d.work) - 1n;
    const block = bitsToTarget(blockBits);
    if (target < block) target = block;
    return target.toString(16).padStart(64, '0');
  }

  /**
   * Checks a share a phone found for `header` (time and nonce filled in). Credits the phone if it meets the
   * target it was given. Returns 'share', 'block' (also meets the block target) or an error.
   */
  async share(address: string, header: BlockHeader, target: string): Promise<'share' | 'block' | { error: string }> {
    const key = `${header.prevHash}${header.merkleRoot}${header.time}:${header.nonce}`;
    if (this.seenShares.has(key)) return { error: 'share already counted' };
    const h = await powHashAsync(header);
    const value = BigInt('0x' + h.toString('hex'));
    const t = BigInt('0x' + target);
    if (value > t) return { error: 'share does not meet its target' };
    if (this.seenShares.size >= 20_000) this.seenShares.clear();
    this.seenShares.add(key);
    const work = Number(TWO_256 / (t + 1n));
    this.credit(address, work);
    const d = this.diff.get(address);
    if (d) d.shares++;
    return value <= bitsToTarget(header.bits) ? 'block' : 'share';
  }

  // ---- blocks, confirmations and payouts -------------------------------------------------

  /** Called every couple of seconds: counts this PC's miners, splits new pool blocks, matures and pays. */
  tick(localMiners: { hashrate: number; address: string }[], now = Date.now()) {
    const pool = this.d.address();
    const dt = Math.min(30, (now - this.lastTick) / 1000);
    this.lastTick = now;
    if (!this.state.enabled || !pool) return;
    for (const m of localMiners) if (m.address === pool && m.hashrate > 0) this.credit(pool, m.hashrate * dt, now);

    const chain = this.d.chain;
    let changed = false;
    if (chain.tip.hash !== this.lastTip) {
      this.lastTip = chain.tip.hash;
      // New pool blocks among the last few (more than one can arrive between ticks).
      const counted = new Set(this.state.counted);
      for (let h = Math.max(1, chain.height - 10); h <= chain.height; h++) {
        const b = chain.blocks[h];
        if (b.txs[0].to !== pool || counted.has(b.hash)) continue;
        const split: Record<string, number> = {};
        for (const [a, f] of this.shares(now)) if (a !== pool) {
          const units = Math.floor(b.txs[0].amount * f);
          if (units > 0) split[a] = units;
        }
        this.state.pending.push({ hash: b.hash, height: b.height, split });
        this.state.counted.push(b.hash);
        counted.add(b.hash);
        changed = true;
      }
      if (this.state.counted.length > 2000) this.state.counted.splice(0, this.state.counted.length - 2000);
    }
    // Confirmed pool blocks become money owed; blocks lost in a fork are dropped.
    const keep: Pending[] = [];
    for (const p of this.state.pending) {
      if (p.height > chain.height - CONFIRMS) { keep.push(p); continue; }
      changed = true;
      if (chain.blocks[p.height]?.hash !== p.hash) continue;
      for (const [a, units] of Object.entries(p.split)) this.state.owed[a] = (this.state.owed[a] ?? 0) + units;
    }
    this.state.pending = keep;
    if (this.watchPayouts(now)) changed = true;
    if (this.payOut(now)) changed = true;
    if (changed) this.save();
  }

  /** Confirms payouts that made it into the chain; puts back what was owed if one vanished. */
  private watchPayouts(now: number): boolean {
    const chain = this.d.chain;
    let changed = false;
    for (const p of this.state.payouts) {
      const at = chain.txIndex.get(p.txid);
      if (p.status === 'sent') {
        if (at && at.height <= chain.height - CONFIRMS) {
          p.status = 'confirmed';
          this.state.paid[p.to] = (this.state.paid[p.to] ?? 0) + p.amount;
          changed = true;
        } else if (!at && !chain.mempool.has(p.txid) && now - p.at > 3 * 60_000) {
          p.status = 'failed';
          this.state.owed[p.to] = (this.state.owed[p.to] ?? 0) + p.amount + PAYOUT_FEE;
          this.d.log?.(`Pool payout ${p.txid.slice(0, 12)} to ...${p.to.slice(-6)} dropped out; it will be paid again`);
          changed = true;
        }
      } else if (p.status === 'failed' && at && at.height <= chain.height - CONFIRMS) {
        // It made it in after all: don't pay twice.
        p.status = 'confirmed';
        this.state.paid[p.to] = (this.state.paid[p.to] ?? 0) + p.amount;
        this.state.owed[p.to] = (this.state.owed[p.to] ?? 0) - p.amount - PAYOUT_FEE;
        changed = true;
      }
    }
    const cutoff = now - 24 * 3_600_000;
    const before = this.state.payouts.length;
    this.state.payouts = this.state.payouts.filter((p) => p.status === 'sent' || p.at > cutoff).slice(-500);
    return changed || this.state.payouts.length !== before;
  }

  private payOut(now: number): boolean {
    let changed = false;
    let sent = 0;
    const unconfirmed = new Set(this.state.payouts.filter((p) => p.status === 'sent').map((p) => p.to));
    for (const [to, owed] of Object.entries(this.state.owed)) {
      // One payout per phone at a time: the next one waits until this one is confirmed, and covers everything since.
      if (owed < PAYOUT_MIN || unconfirmed.has(to) || sent + unconfirmed.size >= MAX_PAYOUTS_PER_ROUND) continue;
      const amount = owed - PAYOUT_FEE;
      try {
        const txid = this.d.pay(to, amount, PAYOUT_FEE, 'pool payout');
        this.state.owed[to] = 0;
        this.state.payouts.push({ txid, to, amount, at: now, status: 'sent' });
        sent++;
        changed = true;
      } catch (e: any) {
        this.d.log?.(`Pool payout to ...${to.slice(-6)} not sent yet: ${e?.message ?? e}`);
        break; // probably out of spendable coins or too many pending; try again later
      }
    }
    return changed;
  }

  /** What a phone sees: its part of the pool's recent work, money owed and paid. */
  member(address: string) {
    return {
      on: this.enabled,
      part: this.shares().get(address) ?? 0,
      pending: this.state.pending.reduce((s, p) => s + (p.split[address] ?? 0), 0),
      owed: Math.max(0, this.state.owed[address] ?? 0),
      paid: this.state.paid[address] ?? 0,
      payoutMin: PAYOUT_MIN,
    };
  }

  /** The owner's view: everyone in the pool. */
  summary() {
    const parts = this.shares();
    const addrs = new Set([...parts.keys(), ...Object.keys(this.state.owed), ...Object.keys(this.state.paid)]);
    const pool = this.d.address();
    return {
      enabled: this.state.enabled,
      available: pool !== null,
      address: pool,
      payoutMin: PAYOUT_MIN,
      confirms: CONFIRMS,
      members: [...addrs].map((a) => ({
        address: a, you: a === pool, part: parts.get(a) ?? 0,
        pending: this.state.pending.reduce((s, p) => s + (p.split[a] ?? 0), 0),
        owed: Math.max(0, this.state.owed[a] ?? 0), paid: this.state.paid[a] ?? 0,
      })).sort((x, y) => y.part - x.part || y.paid - x.paid),
      payouts: this.state.payouts.slice(-20).reverse(),
    };
  }
}

