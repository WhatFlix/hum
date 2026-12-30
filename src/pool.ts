// The phone pool: shares a node's mining rewards with the phones that help mine, in proportion to their work.
//
// Alone, a phone finds a block every few hours at best. In the pool:
//   - phones mine blocks that pay this node's mining address, and also send "shares": near misses that are
//     easier than a real block. Each share is checked here (one hash), so nobody can claim work they didn't do.
//   - each phone gets its own share difficulty, set so it sends one about every 20 seconds.
//   - this PC's own miners count too, by the speed they report (they're the owner's, so they're trusted).
//   - every block the pool mines is split by everyone's work in the 10 minutes before it.
//   - a split only counts once the block has CONFIRMS confirmations (half an hour, so a block lost in a fork pays
//     nobody), and a phone is paid in an ordinary payment from the mining address once it's owed PAYOUT_MIN.
//   - a share only counts on recent work (the last few blocks), and each one only once: phones' templates all pay
//     the pool, so two templates can be byte-for-byte the same, and shares are told apart by the header itself.
// The owner's own share simply stays at the mining address. Everything is saved so a power cut loses nothing.
import { powHashAsync, bitsToTarget, type BlockHeader } from './block.ts';
import { COIN } from './config.ts';
import type { Chain } from './chain.ts';
import { readJsonSafe, writeFileAtomic } from './safefile.ts';

export const WINDOW_MS = 10 * 60_000;
export const CONFIRMS = 360; // 30 minutes: deep enough that a fork can't take back a block the pool paid out for
export const PAYOUT_MIN = COIN / 20; // 0.05
export const PAYOUT_FEE = 10_000; // 0.0001, taken from the payout
export const PAYOUT_MEMO = 'pool payout';
export const SHARE_SECONDS = 20;
export const MIN_SHARE_WORK = 32; // easiest share: about 32 hashes (each check costs the node one hash)
const MAX_PAYOUTS_PER_ROUND = 10;
/** Most members one block is split between (the biggest contributors); the rest of the work stays with the owner. */
export const MAX_SPLIT_MEMBERS = 50;
/** Shares on work from the tip or the few blocks before it count; older work is stale. Phones fetch work every 4 s. */
export const STALE_TIPS = 4;
/** A new phone's assumed speed. What phones report isn't used: anyone can ask for work in anyone's name. */
const DEFAULT_SHARE_RATE = 30;
const MAX_SHARE_WORK = 2 ** 52;
const MAX_SEEN_SHARES = 500_000;
/** Saves are spaced out (pool.json can be large); payouts are always saved at once, so nobody is paid twice. */
const SAVE_EVERY_MS = 20_000;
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
  /** Whether payments can be sent right now (false while the wallet waits for its password). */
  ready?: () => boolean;
  log?: (msg: string) => void;
}

export class Pool {
  readonly state: State;
  private readonly d: PoolDeps;
  /** The 10-minute window of work, oldest first from `head`, with running totals so reading it is cheap. */
  private work: { address: string; work: number; at: number }[] = [];
  private head = 0;
  private newest = 0;
  private totals = new Map<string, number>();
  private all = 0;
  private diff = new Map<string, { work: number; since: number; shares: number }>();
  /** Shares already counted, by the block they build on. Shares on blocks no longer recent are refused as stale. */
  private seen = new Map<string, { keys: Set<string>; lastRecent: number }>();
  private seenCount = 0;
  private lastTip = '';
  private lastTick = Date.now();
  private lastSave = 0;
  private unsaved = false;
  private payAgain = 0; // after a payout that couldn't be sent: when to try the next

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

  /** Saves now if `now` is set or it's been a while; otherwise marks the state for the next save. */
  private save(now = true) {
    this.unsaved = true;
    const since = Date.now() - this.lastSave;
    if (!now && since >= 0 && since < SAVE_EVERY_MS) return; // (below 0: the clock was put back)
    writeFileAtomic(this.d.file, JSON.stringify(this.state), { backup: true });
    this.lastSave = Date.now();
    this.unsaved = false;
  }

  /** Writes anything not yet saved (call before shutting down). */
  flush() {
    if (this.unsaved) this.save();
  }

  /** Adds `work` (expected hashes) for `address` to the 10-minute window. */
  credit(address: string, work: number, when?: number) {
    const at = when ?? Date.now();
    if (!(work > 0) || !Number.isFinite(work)) return;
    if (at < this.newest - WINDOW_MS) {
      if (when !== undefined) return; // old work: already outside the window
      // The PC's clock was ahead and has been put right: work noted under the wrong time would shut out all new work.
      this.forget(at);
    }
    this.newest = Math.max(this.newest, at);
    this.work.push({ address, work, at });
    this.totals.set(address, (this.totals.get(address) ?? 0) + work);
    this.all += work;
    this.prune(at);
    while (this.work.length - this.head > 200_000) this.drop();
  }

  private forget(at: number) {
    this.work = []; this.head = 0; this.totals.clear(); this.all = 0;
    this.newest = at;
  }

  private drop() {
    const w = this.work[this.head++];
    const left = (this.totals.get(w.address) ?? 0) - w.work;
    if (left > 1e-9) this.totals.set(w.address, left);
    else this.totals.delete(w.address);
    this.all = Math.max(0, this.all - w.work);
  }

  /** Forgets work older than the window. */
  private prune(at: number) {
    while (this.head < this.work.length && this.work[this.head].at < at - WINDOW_MS) this.drop();
    if (this.head > 50_000 || (this.head && this.head === this.work.length)) {
      this.work = this.work.slice(this.head);
      this.head = 0;
      // Start the running totals afresh now and then, so rounding can't build up.
      this.totals.clear();
      this.all = 0;
      for (const w of this.work) {
        this.totals.set(w.address, (this.totals.get(w.address) ?? 0) + w.work);
        this.all += w.work;
      }
    }
  }

  /** Each address's part of the work in the window ending `at` (now), as fractions that add up to 1. */
  shares(at = Date.now()): Map<string, number> {
    this.prune(at);
    const out = new Map<string, number>();
    if (this.all > 0) for (const [a, v] of this.totals) out.set(a, v / this.all);
    return out;
  }

  // ---- shares from phones --------------------------------------------------------------

  /**
   * The share target for a phone (hex, 64 chars), never harder than a block. It starts at a slow phone's and is
   * retuned from the shares that actually arrive. The speed a phone reports is ignored: anyone can ask for work in
   * anyone's name, and a made-up speed could otherwise lock a phone out with an impossible target.
   */
  shareTarget(address: string, _reportedRate: number, blockBits: number): string {
    const now = Date.now();
    let d = this.diff.get(address);
    if (!d) {
      if (this.diff.size >= 5000) this.diff.delete(this.diff.keys().next().value!);
      d = { work: Math.max(MIN_SHARE_WORK, DEFAULT_SHARE_RATE * SHARE_SECONDS), since: now, shares: 0 };
      this.diff.set(address, d);
    } else if (now - d.since >= 60_000 || (now - d.since >= 10_000 && d.shares >= 6)) {
      // Every minute, or sooner when shares pour in much faster than planned.
      // Retune from what actually arrived: aim for one share every SHARE_SECONDS.
      const elapsed = (now - d.since) / 1000;
      const measured = (d.shares * d.work) / elapsed;
      d.work = Math.min(MAX_SHARE_WORK, Math.max(MIN_SHARE_WORK, Math.round(d.shares ? measured * SHARE_SECONDS : d.work / 2)));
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
  async share(address: string, header: BlockHeader, target: string): Promise<'share' | 'block' | { stale: true } | { error: string }> {
    const chain = this.d.chain;
    const recent = new Set<string>();
    for (let h = chain.height; h >= 0 && h > chain.height - STALE_TIPS; h--) recent.add(chain.blocks[h].hash);
    if (!recent.has(header.prevHash)) return { stale: true };
    const now = Date.now();
    for (const [prev, s] of this.seen) {
      if (recent.has(prev)) s.lastRecent = now;
      // Kept a while after it stops being recent, in case a fork brings that block back.
      else if (now - s.lastRecent > 15 * 60_000) { this.seenCount -= s.keys.size; this.seen.delete(prev); }
    }
    let seen = this.seen.get(header.prevHash);
    if (!seen) this.seen.set(header.prevHash, (seen = { keys: new Set(), lastRecent: now }));
    const key = `${header.merkleRoot}${header.time}:${header.nonce}`;
    if (seen.keys.has(key)) return { error: 'share already counted' };
    if (this.seenCount >= MAX_SEEN_SHARES) return { error: 'too many shares right now; try again in a minute' };
    // Claim it before checking, so the same share sent twice at once is only counted once.
    seen.keys.add(key);
    this.seenCount++;
    const h = await powHashAsync(header);
    const value = BigInt('0x' + h.toString('hex'));
    const t = BigInt('0x' + target);
    if (value > t) {
      if (seen.keys.delete(key)) this.seenCount--;
      return { error: 'share does not meet its target' };
    }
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
    if (now < this.lastTick - WINDOW_MS) { this.forget(now); this.payAgain = 0; this.diff.clear(); } // the clock was ahead and has been put right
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
        const members = [...this.shares(now)].filter(([a]) => a !== pool).sort((x, y) => y[1] - x[1]).slice(0, MAX_SPLIT_MEMBERS);
        for (const [a, f] of members) {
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
    // Payouts sent or settled are saved at once (they're rare); the rest can wait a few seconds.
    const settled = this.watchPayouts(now);
    const paid = this.payOut(now);
    if (changed || settled || paid || this.unsaved) this.save(settled || paid);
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
    if (this.d.ready && !this.d.ready()) return false; // what's owed is kept, and paid once it can be
    let changed = false;
    let sent = 0;
    const unconfirmed = new Set(this.state.payouts.filter((p) => p.status === 'sent').map((p) => p.to));
    for (const [to, owed] of Object.entries(this.state.owed)) {
      // One payout per phone at a time: the next one waits until this one is confirmed, and covers everything since.
      if (owed < PAYOUT_MIN || unconfirmed.has(to) || sent + unconfirmed.size >= MAX_PAYOUTS_PER_ROUND) continue;
      // Paying without being able to write it down (a full disk) would pay everyone again after a restart.
      if (!sent) {
        if (now < this.payAgain) return false;
        try { this.save(); } catch (e: any) {
          this.d.log?.(`Pool payouts wait until ${this.d.file} can be saved: ${e?.message ?? e}`);
          this.payAgain = now + SAVE_EVERY_MS;
          return false;
        }
      }
      const amount = owed - PAYOUT_FEE;
      try {
        const txid = this.d.pay(to, amount, PAYOUT_FEE, PAYOUT_MEMO);
        delete this.state.owed[to];
        this.state.payouts.push({ txid, to, amount, at: now, status: 'sent' });
        sent++;
        changed = true;
      } catch (e: any) {
        this.d.log?.(`Pool payout to ...${to.slice(-6)} not sent yet: ${e?.message ?? e}`);
        this.payAgain = now + SAVE_EVERY_MS;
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
      sending: this.state.payouts.reduce((s, p) => s + (p.to === address && p.status === 'sent' ? p.amount : 0), 0), // paid, not yet confirmed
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

