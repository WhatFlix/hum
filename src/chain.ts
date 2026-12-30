import { closeSync, copyFileSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync } from 'node:fs';
import { appendDurable } from './safefile.ts';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BLOCK_VERSION, CHECKPOINTS, COINBASE_MATURITY, EMA_HALFLIFE, EMA_MAX_GAP, MAX_REORG_DEPTH, UPGRADE_HEIGHT,
  CHAIN_ID, GENESIS_MESSAGE, GENESIS_TIME, TICKER, STEPS, HALVING_INTERVAL, INITIAL_REWARD, MAX_ADJUST, MAX_FUTURE_DRIFT,
  MAX_MEMO_LENGTH, MAX_MEMPOOL, MAX_PENDING_PER_SENDER, MAX_TARGET, MIN_RELAY_FEE, RETARGET_FIX_HEIGHT, MAX_TXS_PER_BLOCK, RETARGET_INTERVAL, START_DIFFICULTY, TARGET_BLOCK_TIME, TEST_CHAIN,
} from './config.ts';
import { addressFromPublicKey, BURN_ADDRESS, isValidAddress } from './crypto.ts';
import {
  bitsToTarget, hashHeader, meetsTarget, powHash, merkleRoot, serializeHeader, targetHex, targetToBits, workForBits, ZERO_HASH,
  type Block, type BlockHeader,
} from './block.ts';
import { BlockStore, IdIndex, LocList, OldBlock, type Loc } from './compact.ts';
import type { Now } from './clock.ts';
import { applyPot, isPotStep, parseStep, type Pot, type Step } from './pots.ts';
import { applySafe, leaving, paysItself, type Safe, seenNow, setAside, settles, spend, STOP_FEE } from './safe.ts';
import { checkTx, COINBASE, normalizeTx, txId, type Tx } from './tx.ts';

export interface Account {
  balance: number;
  nonce: number;
  /** test chain only: how the account is protected. Never changed in place, always replaced. */
  safe?: Safe;
}

/** Accounts and pots as they are after some transactions that aren't in the chain yet. */
class Overlay extends Map<string, Account> {
  /** What each step did to whose balance: its payouts go to others than its sender. */
  readonly moves = new Map<Tx, Moves>();
  readonly pots = new Map<string, Pot>();
}
export type Moves = [address: string, by: number][];
/** What a block changed, as it was before (null: wasn't there). */
class Undo extends Map<string, Account | null> {
  readonly pots = new Map<string, Pot | null>();
}

export const MAX_BITS = targetToBits(MAX_TARGET);
/** Difficulty of the genesis block and the first retarget window. */
export const START_BITS = targetToBits(MAX_TARGET / BigInt(START_DIFFICULTY));

const isU32 = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const isHash = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const now = () => Math.floor(Date.now() / 1000);
export const FUTURE_BLOCK = 'timestamp too far in the future';
/** The block is fine but this computer couldn't save it. Never the sender's fault. */
export const SAVE_FAILED = 'this node could not save the block (is its disk full?)';

export function blockReward(height: number): number {
  const halvings = Math.floor(height / HALVING_INTERVAL);
  return halvings >= 52 ? 0 : Math.floor(INITIAL_REWARD / 2 ** halvings);
}

// ---- genesis ------------------------------------------------------------------
// genesis.json (next to package.json) defines the first block, including balances carried
// over from the v1 chain. It is part of the consensus rules: every node on the network
// needs the identical file, or it will be on a different chain.

export interface GenesisSpec {
  chainId: string;
  time: number;
  message: string;
  allocations: { to: string; amount: number; memo?: string }[];
}

export const GENESIS_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'genesis.json');

function loadGenesisSpec(): GenesisSpec {
  if (TEST_CHAIN || !existsSync(GENESIS_FILE)) return { chainId: CHAIN_ID, time: GENESIS_TIME, message: GENESIS_MESSAGE, allocations: [] };
  const spec = JSON.parse(readFileSync(GENESIS_FILE, 'utf8')) as GenesisSpec;
  if (spec.chainId !== CHAIN_ID) throw new Error(`genesis.json is for chain "${spec.chainId}", but this code runs "${CHAIN_ID}"`);
  if (!isU32(spec.time) || typeof spec.message !== 'string' || !Array.isArray(spec.allocations)) throw new Error('genesis.json is malformed');
  for (const a of spec.allocations) {
    if (!isValidAddress(a?.to) || !Number.isSafeInteger(a?.amount) || a.amount <= 0) throw new Error('genesis.json has a bad allocation');
  }
  return spec;
}

function makeGenesis(spec: GenesisSpec): { block: Block; overlay: Overlay } {
  const txs: Tx[] = [
    { from: COINBASE, to: BURN_ADDRESS, amount: 0, fee: 0, nonce: 0, memo: spec.message, sig: '' },
    ...spec.allocations.map((a, i) => ({ from: COINBASE, to: a.to, amount: a.amount, fee: 0, nonce: i + 1, memo: a.memo ?? '', sig: '' })),
  ];
  const overlay: Overlay = new Overlay();
  for (const tx of txs.slice(1)) {
    const prev = overlay.get(tx.to)?.balance ?? 0;
    overlay.set(tx.to, { balance: prev + tx.amount, nonce: 0 });
  }
  const header: BlockHeader = {
    version: BLOCK_VERSION,
    prevHash: ZERO_HASH,
    merkleRoot: merkleRoot(txs.map(txId)),
    time: spec.time,
    bits: START_BITS,
    nonce: 0,
  };
  return { block: { height: 0, hash: hashHeader(header), header, txs }, overlay };
}

export interface MiningTemplate {
  id: string;
  height: number;
  prevHash: string;
  header: string; // 80-byte header as hex, nonce = 0
  bits: number;
  target: string;
  reward: number;
  txCount: number;
}

interface MinerReport {
  device: string;
  hashrate: number;
  address: string;
  gpu?: string; // name of a graphics card this miner can use, if any
  updated: number;
}

/** How long a mining template can be worked on. */
const TEMPLATE_TTL_MS = 10 * 60_000;
/**
 * Blocks more than this far behind the tip keep only their header and mining reward in memory: their payments
 * stay on disk and are read back when something asks for them. A chain stuffed with payments can then fill the
 * disk slowly, but can't run every node out of memory. (About an hour of blocks.)
 */
export const KEEP_BODIES = 720;
/** Old blocks are packed this many at a time. */
const PACK_EVERY = 256;
const SHED = Symbol('payments on disk');
interface Shed { coinbase: Tx; count: number }

/**
 * The difficulty block `height` must carry, from the headers before it (`headerAt`). A block rule: also used to check a
 * peer's branch header by header before downloading it.
 */
export function retargetBits(height: number, headerAt: (h: number) => { time: number; bits: number }, upgradeHeight = UPGRADE_HEIGHT): number {
  const prev = headerAt(height - 1);
  if (height >= upgradeHeight && height >= 2) return emaBits(prev.bits, prev.time - headerAt(height - 2).time);
  if (height % RETARGET_INTERVAL !== 0 || height < 2 * RETARGET_INTERVAL) return prev.bits;
  // Time the last RETARGET_INTERVAL blocks took (skips genesis, whose timestamp is arbitrary).
  // From RETARGET_FIX_HEIGHT on, the window starts one block earlier so the gap between windows is
  // measured too and timestamps can't be gamed to keep lowering difficulty.
  const span = height >= RETARGET_FIX_HEIGHT ? RETARGET_INTERVAL : RETARGET_INTERVAL - 1;
  const first = headerAt(height - 1 - span);
  const expected = span * TARGET_BLOCK_TIME;
  let actual = prev.time - first.time;
  actual = Math.max(Math.floor(expected / MAX_ADJUST), Math.min(expected * MAX_ADJUST, actual));
  let target = (bitsToTarget(prev.bits) * BigInt(actual)) / BigInt(expected);
  if (target > MAX_TARGET) target = MAX_TARGET;
  return targetToBits(target);
}

/**
 * Difficulty from the upgrade on: the last block's target, nudged by how long that block took.
 *   next target = last target x 2^((gap - 5 s) / EMA_HALFLIFE)
 * If a big miner leaves, each slow block makes the next up to 4x easier, so blocks are back to normal in minutes
 * rather than hours; if one joins, every fast block makes the next about 2% harder. It only looks at real gaps, not at a
 * schedule since some fixed date, so a chain that was off for a night doesn't race to make up the missing blocks.
 * Gaps can't be negative (a block may not be dated before its parent), so the easing a miner can get by lying about the
 * time never adds up to more than the time that really passed, plus the 2 minutes a clock may run ahead.
 * Whole-number arithmetic only, so every computer gets the same answer (2^x by the cubic used in Bitcoin Cash's ASERT).
 */
export function emaBits(bits: number, gap: number): number {
  const seconds = Math.min(EMA_MAX_GAP, Math.max(0, gap)) - TARGET_BLOCK_TIME;
  const exponent = Math.floor((seconds * 65_536) / EMA_HALFLIFE);
  const whole = Math.floor(exponent / 65_536);
  const f = BigInt(exponent - whole * 65_536);
  const factor = 65_536n + ((195_766_423_245_049n * f + 971_821_376n * f * f + 5_127n * f * f * f + (1n << 47n)) >> 48n);
  let target = bitsToTarget(bits) * factor;
  target = whole >= 0 ? target << BigInt(whole) : target >> BigInt(-whole);
  target >>= 16n;
  if (target > MAX_TARGET) target = MAX_TARGET;
  if (target < 1n) target = 1n;
  return targetToBits(target);
}

/** What a switch to another branch did (see Chain.onReorg). */
export interface Reorg {
  /** height of the last block both branches share */
  fork: number;
  /** how many of our blocks were undone */
  depth: number;
  /** payments that were in our chain and are now neither in the new one nor waiting: usually spent twice */
  reversed: { tx: Tx; height: number }[];
}

export class Chain {
  readonly blocks: Block[] = [];
  private readonly store = new BlockStore({ blocks: this.blocks, bodyFromDisk: (h) => this.readBody(this.fileEnd[h - 1], this.fileEnd[h], this.store.hash(h)) });
  readonly accounts = new Map<string, Account>();
  /** pot id (the transaction that opened it) → the pot */
  readonly pots = new Map<string, Pot>();
  readonly mempool = new Map<string, Tx>();
  /** txid → where it was mined */
  readonly txIndex = new IdIndex<Loc>((l) => l, (l) => l, (l) => (this.blocks[l.height] instanceof OldBlock ? this.store.idAt(l) : txId(this.txAt(l.height, l.index)!)));
  /** address → txs that touch it */
  readonly addressIndex = new Map<string, LocList>();
  /** What the steps in the chain did to balances, by transaction (test chain only). */
  readonly moves = new Map<string, Moves>();
  /** block hash → height, for blocks on the current chain */
  readonly heightOf = new IdIndex<number>((height) => ({ height, index: 0 }), (l) => l.height, (l) => this.blocks[l.height].hash);
  /** cumulative expected hashes up to each height; the chain with the most work wins */
  readonly work: bigint[] = [];
  /** per block: the accounts it changed and their values before it, so it can be undone */
  private readonly undo: (Undo | undefined)[] = [];
  /** Undo records below this height are freed: we never go back further than maxReorgDepth. */
  private undoFrom = 0;
  /** Blocks below this height, which can never be undone any more, are kept in compact form (see compact.ts). */
  private packedTo = 1;
  private readonly packEvery: number;
  /** True while switching branches, when every undo record may still be needed to put things back. */
  private switching = false;
  /** Set if blocks.jsonl was damaged when it was read, so only the blocks before the damage were kept. */
  damaged = false;
  supply = 0;

  private readonly templates = new Map<string, { block: Block; created: number }>();
  /** Work handed to phones (pocket wallet mining), kept apart so they can't push out the PC miner's templates. */
  private readonly phoneTemplates = new Map<string, { block: Block; created: number }>();
  private readonly minerReports = new Map<string, MinerReport>();
  private readonly blocksFile: string;
  /** Transactions whose signature already checked out. Signature checks dominate validation cost. */
  private readonly verified = new WeakSet<Tx>();
  /** What a transaction's step says (or what's wrong with it); null = a plain payment. */
  private readonly steps = new WeakMap<Tx, Step | string | null>();
  /** Byte offset in blocks.jsonl just after block h's line (genesis isn't in the file, so [0] = 0). */
  private readonly fileEnd: number[] = [];
  /** Old blocks' payments recently read back from disk (by block hash). */
  private readonly bodyCache = new Map<string, Tx[]>();
  /** Single payments recently read back from disk, by "block hash:index": a wallet's history is spread over many blocks. */
  private readonly txCache = new Map<string, Tx>();
  /** Known-good block hashes by height (see CHECKPOINTS), and how far back we'll undo our own blocks. */
  private readonly checkpoints: Map<number, string>;
  readonly maxReorgDepth: number;
  /** First block under the "steady" rules (see UPGRADE_HEIGHT). */
  readonly upgradeHeight: number;
  /** address -> its mining rewards from the last COINBASE_MATURITY blocks */
  private readonly fresh = new Map<string, number>();
  /** Called after we switched to another branch that undid some of our blocks. */
  onReorg: (r: Reorg) => void = () => {};
  private readonly keepBodies: number;
  /** A failed save may have left part of a line at the end of blocks.jsonl, to be cut off before the next one. */
  private tornEnd = false;
  private saveLogged = 0;

  /** `opts` is for tests: other checkpoints or rewrite limit than the real ones. */
  constructor(dataDir: string, opts: { checkpoints?: ReadonlyArray<readonly [number, string]>; maxReorgDepth?: number; keepBodies?: number; upgradeHeight?: number; packEvery?: number } = {}) {
    this.upgradeHeight = opts.upgradeHeight ?? UPGRADE_HEIGHT;
    this.checkpoints = new Map(opts.checkpoints ?? CHECKPOINTS);
    this.maxReorgDepth = opts.maxReorgDepth ?? MAX_REORG_DEPTH;
    this.keepBodies = opts.keepBodies ?? KEEP_BODIES;
    this.packEvery = opts.packEvery ?? PACK_EVERY;
    mkdirSync(dataDir, { recursive: true });
    this.blocksFile = join(dataDir, 'blocks.jsonl');
    const genesis = makeGenesis(loadGenesisSpec());
    this.commit(genesis.block, genesis.overlay, 0);
    this.load();
  }

  get tip(): Block {
    return this.blocks[this.blocks.length - 1];
  }

  get height(): number {
    return this.tip.height;
  }

  // ---- loading & persistence -------------------------------------------------

  private load() {
    if (!existsSync(this.blocksFile)) return;
    let problem = '';
    let badLine = 0;
    let line = 0;
    const take = (bytes: Buffer, end: number): boolean => {
      line++;
      const text = bytes.toString('utf8');
      if (text === '' || text === '\r') {
        this.fileEnd[this.height] = end; // counted, or every later block would be looked for in the wrong place
        return true;
      }
      // A power cut while a block was being saved leaves a cut-off line or a run of zero bytes.
      if (!text.replace(/\u0000+/g, '').trim()) { problem = 'blank (zero bytes)'; badLine = line; return false; }
      let block: Block;
      try { block = JSON.parse(text); } catch { problem = 'cut off or garbled'; badLine = line; return false; }
      // Replaying re-checks every link, difficulty, balance and signature. Proof of work was checked
      // when this node accepted the block, so it is skipped here to keep start-up fast.
      const err = this.addBlock(block, { persist: false, checkClock: false, checkPow: false });
      if (err) { problem = err; badLine = line; return false; }
      this.fileEnd[this.height] = end;
      return true;
    };
    // Read in pieces: the whole file can be far bigger than the largest string Node can hold.
    const fd = openSync(this.blocksFile, 'r');
    let carry = Buffer.alloc(0);
    let pos = 0;
    let ok = true;
    try {
      const chunk = Buffer.alloc(4 * 1024 * 1024);
      for (let n; ok && (n = readSync(fd, chunk, 0, chunk.length, pos)) > 0; pos += n) {
        let buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
        const base = pos + n - buf.length;
        let start = 0;
        for (let nl; ok && (nl = buf.indexOf(10, start)) !== -1; start = nl + 1) ok = take(buf.subarray(start, nl), base + nl + 1);
        carry = Buffer.from(buf.subarray(start));
      }
    } finally {
      closeSync(fd);
    }
    // A power cut can save a whole block but not the newline after it; the next block would then be glued
    // onto the same line and both would be lost at the following start. Add the missing newline now.
    if (ok && carry.length) {
      appendDurable(this.blocksFile, '\n');
      ok = take(carry, pos + 1);
    }
    if (problem) {
      this.damaged = true;
      // Keep every block before the damage and carry on: the rest is downloaded again from other
      // nodes, or mined again. The damaged file is kept next to it, untouched, just in case.
      const kept = `${this.blocksFile}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      copyFileSync(this.blocksFile, kept);
      this.truncateFile(this.fileEnd[this.height]);
      console.log(`Chain file was damaged at line ${badLine} (${problem}), probably by a power cut. Kept blocks up to #${this.height}; the damaged file is saved as ${kept}`);
    }
  }

  /** Cuts blocks.jsonl back to `bytes` long (dropping blocks after a fork point) and waits until that is on the disk. */
  private truncateFile(bytes: number) {
    if (!existsSync(this.blocksFile)) return;
    const fd = openSync(this.blocksFile, 'r+');
    try {
      ftruncateSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  // ---- consensus rules --------------------------------------------------------

  /** The bits a block at `height` must carry. */
  expectedBits(height: number): number {
    return retargetBits(height, (h) => this.blocks[h].header, this.upgradeHeight);
  }

  /** The earliest time the next block may carry. */
  earliestTime(): number {
    const past = this.medianTimePast() + 1;
    return this.height + 1 >= this.upgradeHeight ? Math.max(past, this.tip.header.time) : past;
  }

  /** Mining rewards of `address` that the next block may not spend yet (always 0 before the upgrade). */
  maturing(address: string): number {
    return this.height + 1 >= this.upgradeHeight ? this.fresh.get(address) ?? 0 : 0;
  }

  /** Keeps `fresh` in step as block `h` arrives (sign 1) or is undone (sign -1; the block is still in place). */
  private countFresh(h: number, sign: 1 | -1) {
    const add = (height: number, by: number) => {
      if (height < 1) return;
      const cb = this.coinbaseAt(height);
      const left = (this.fresh.get(cb.to) ?? 0) + by * cb.amount;
      if (left) this.fresh.set(cb.to, left);
      else this.fresh.delete(cb.to);
    };
    add(h, sign);
    add(h - COINBASE_MATURITY, -sign);
  }

  /** Median timestamp of the 11 blocks before `height` (the next block, if not given), which must be later than this. */
  medianTimePast(height = this.height + 1): number {
    const times = this.blocks.slice(Math.max(0, height - 11), height).map((b) => b.header.time).sort((a, b) => a - b);
    return times[Math.floor(times.length / 2)];
  }

  private account(address: string, overlay: Overlay): Account {
    return overlay.get(address) ?? this.accounts.get(address) ?? { balance: 0, nonce: 0 };
  }

  /** When a transaction accepted now would count as happening: in the next block. */
  nextMoment(): Now {
    return this.moment(this.height + 1, Math.max(now(), this.earliestTime()));
  }

  private moment(height: number, time: number): Now {
    return { height, time, clock: () => this.medianTimePast(height), work: (h) => this.work[h] };
  }

  /** Applies a normal (non-coinbase) tx to the overlay. Returns an error or null. */
  private applyTx(tx: Tx, overlay: Overlay, at: Now = this.nextMoment()): string | null {
    if (tx.from === COINBASE) return 'coinbase not allowed here';
    if (!this.verified.has(tx)) {
      const err = checkTx(tx);
      if (err) return err;
      this.verified.add(tx);
    }
    const fromAddr = addressFromPublicKey(tx.from);
    const step = this.stepOf(tx);
    if (typeof step === 'string') return step;
    if (step && tx.to !== fromAddr) return 'a step must be addressed to its sender';
    const sender = { ...this.account(fromAddr, overlay) };
    if (step && paysItself(step)) {
      if (tx.amount !== 0) return 'this step takes no coins';
      if (tx.fee > STOP_FEE) return `the fee of this step can be at most ${STOP_FEE}`;
      if (tx.nonce !== (settles(step) ? 0 : sender.nonce)) return `bad nonce (expected ${settles(step) ? 0 : sender.nonce}, got ${tx.nonce})`;
      if (!settles(step)) sender.nonce += 1;
      return this.applyStep(tx, step, fromAddr, sender, overlay, at);
    }
    if (tx.nonce !== sender.nonce) return `bad nonce (expected ${sender.nonce}, got ${tx.nonce})`;
    const cost = tx.amount + tx.fee;
    if (!Number.isSafeInteger(cost) || sender.balance < cost) return 'insufficient funds';
    if (sender.balance - this.maturing(fromAddr) < cost) return `freshly mined coins can't be spent for ${COINBASE_MATURITY} blocks (about ${Math.round(COINBASE_MATURITY * TARGET_BLOCK_TIME / 60)} minutes)`;
    sender.balance -= cost;
    sender.nonce += 1;
    if (STEPS) {
      const err = spend(sender, cost + (step ? setAside(step, sender.nonce) : 0), at, step !== null && tx.amount === 0);
      return err ?? this.applyStep(tx, step, fromAddr, sender, overlay, at);
    }
    overlay.set(fromAddr, sender);
    const recipient = { ...this.account(tx.to, overlay) };
    recipient.balance += tx.amount;
    overlay.set(tx.to, recipient);
    return null;
  }

  /** What a transaction's step says, or what's wrong with it; null = a plain payment. */
  private stepOf(tx: Tx): Step | string | null {
    // Read once: every waiting transaction is gone through again for each new one.
    let step = this.steps.get(tx);
    if (step === undefined) this.steps.set(tx, step = tx.step === undefined ? null : parseStep(tx.step));
    return step;
  }
  private does(tx: Tx): Step | null {
    const step = this.stepOf(tx);
    return typeof step === 'string' ? null : step;
  }

  /** The rest of applyTx where accounts are protected (safe.ts) and there are pots (pots.ts). `sender` has paid what it has to. */
  private applyStep(tx: Tx, step: Step | null, from: string, sender: Account, overlay: Overlay, at: Now): string | null {
    seenNow(sender, at);
    // Everything happens to copies, which only count if all of it is allowed.
    const changed = new Map<string, Account>([[from, sender]]);
    const get = (address: string): Account => {
      let a = changed.get(address);
      if (!a) changed.set(address, a = { ...this.account(address, overlay) });
      return a;
    };
    let pot: [string, Pot] | null = null;
    if (!step) get(tx.to).balance += tx.amount;
    else if (isPotStep(step)) {
      const id = step.do === 'open' ? txId(tx) : step.pot;
      const done = applyPot(step, from, tx.amount, overlay.pots.get(id) ?? this.pots.get(id), at, this.moment(this.height, this.tip.header.time));
      if (typeof done === 'string') return done;
      pot = [id, done.pot];
      for (const [to, amount] of done.pay) get(to).balance += amount;
    } else {
      if (tx.amount !== 0) return 'this step takes no coins';
      const err = applySafe(step, from, txId(tx), paysItself(step) ? tx.fee : 0, at, get, (a) => this.maturing(a));
      if (err) return err;
    }
    if (step) overlay.moves.set(tx, [...changed].map(([a, now]): Moves[number] => [a, now.balance - this.account(a, overlay).balance]));
    for (const [address, account] of changed) overlay.set(address, account);
    if (pot) overlay.pots.set(...pot);
    return null;
  }

  /** Validates `block` against the current tip and appends it. Returns an error message or null. */
  addBlock(raw: any, opts: { persist: boolean; checkClock: boolean; checkPow?: boolean } = { persist: true, checkClock: true }): string | null {
    const h = raw?.header;
    if (!h || !Array.isArray(raw.txs)) return 'malformed block';
    const header: BlockHeader = {
      version: h.version, prevHash: h.prevHash, merkleRoot: h.merkleRoot, time: h.time, bits: h.bits, nonce: h.nonce,
    };
    if (header.version !== BLOCK_VERSION) return 'unsupported version';
    if (!isHash(header.prevHash) || !isHash(header.merkleRoot)) return 'malformed header hashes';
    if (![header.time, header.bits, header.nonce].every(isU32)) return 'malformed header fields';

    const height = this.height + 1;
    if (header.prevHash !== this.tip.hash) return 'block does not build on the current tip (stale)';
    if (header.bits !== this.expectedBits(height)) return 'wrong difficulty';
    const hash = hashHeader(header);
    const checkpoint = this.checkpoints.get(height);
    if (checkpoint !== undefined && checkpoint !== hash) return `block ${height} does not match the checkpoint`;
    if (opts.checkPow !== false && !meetsTarget(powHash(header), header.bits)) return 'proof of work does not meet the target';
    if (header.time < this.earliestTime()) return 'timestamp too early';
    if (opts.checkClock && header.time > now() + MAX_FUTURE_DRIFT) return FUTURE_BLOCK;

    const txs: Tx[] = raw.txs.map(normalizeTx);
    if (txs.length < 1 || txs.length > MAX_TXS_PER_BLOCK) return 'bad transaction count';
    const ids = txs.map(txId);
    if (new Set(ids).size !== ids.length) return 'duplicate transaction';
    if (merkleRoot(ids) !== header.merkleRoot) return 'merkle root mismatch';

    const [coinbase, ...rest] = txs;
    if (coinbase.from !== COINBASE || checkTx(coinbase)) return 'first transaction must be a valid coinbase';
    if (coinbase.nonce !== height) return 'coinbase nonce must equal block height';

    const overlay: Overlay = new Overlay();
    let fees = 0;
    for (const [i, tx] of rest.entries()) {
      const err = this.applyTx(tx, overlay, this.moment(height, header.time));
      if (err) return `transaction ${i + 1}: ${err}`;
      fees += tx.fee;
    }
    if (coinbase.amount !== blockReward(height) + fees) return 'coinbase pays the wrong amount';
    const miner = { ...this.account(coinbase.to, overlay) };
    miner.balance += coinbase.amount;
    overlay.set(coinbase.to, miner);

    // Saved before it counts: a block that is in memory but not in the file would leave a hole there, and every
    // block after it would be lost at the next start.
    const block: Block = { height, hash, header, txs };
    const bytes = opts.persist ? this.saveBlock(block) : 0;
    if (bytes === null) return SAVE_FAILED;
    this.commit(block, overlay, bytes);
    return null;
  }

  /** Adds the block to the end of blocks.jsonl. Returns the bytes added, or null (file as before) if it can't be saved. */
  private saveBlock(block: Block): number | null {
    const line = JSON.stringify(block) + '\n';
    const end = this.fileEnd.at(-1) ?? 0;
    try {
      if (this.tornEnd) this.truncateFile(end);
      this.tornEnd = false;
      appendDurable(this.blocksFile, line);
      return Buffer.byteLength(line);
    } catch (e: any) {
      this.tornEnd = true;
      try { this.truncateFile(end); this.tornEnd = false; } catch { /* tried again before the next save */ }
      if (Date.now() - this.saveLogged > 60_000) {
        this.saveLogged = Date.now();
        console.error(`Block #${block.height} could not be saved (${e?.message ?? e}). The chain stays at #${this.height} until there is room on the disk.`);
      }
      return null;
    }
  }

  /** `saved`: how many bytes the block takes in blocks.jsonl (0 for genesis and while loading). */
  private commit(block: Block, overlay: Overlay, saved: number) {
    const undo = new Undo();
    for (const [address, account] of overlay) {
      undo.set(address, this.accounts.get(address) ?? null);
      this.accounts.set(address, account);
    }
    for (const [id, pot] of overlay.pots) {
      undo.pots.set(id, this.pots.get(id) ?? null);
      this.pots.set(id, pot);
    }
    this.undo.push(undo);
    this.freeUndo();
    this.work.push((this.work.at(-1) ?? 0n) + workForBits(block.header.bits));
    this.heightOf.set(block.hash, block.height);
    this.blocks.push(block);
    this.countFresh(block.height, 1);
    this.supply += block.height === 0 ? block.txs.reduce((s, tx) => s + tx.amount, 0) : blockReward(block.height);
    block.txs.forEach((tx, index) => {
      const id = txId(tx);
      this.txIndex.set(id, { height: block.height, index });
      this.mempool.delete(id);
      const moves = overlay.moves.get(tx);
      if (moves) this.moves.set(id, moves);
      const touched = new Set([tx.to, tx.from === COINBASE ? null : addressFromPublicKey(tx.from), ...(moves ?? []).map(([a]) => a)]);
      for (const a of touched) {
        if (!a) continue;
        if (!this.addressIndex.has(a)) this.addressIndex.set(a, new LocList());
        this.addressIndex.get(a)!.push({ height: block.height, index });
      }
    });
    this.fileEnd.push((this.fileEnd.at(-1) ?? 0) + saved); // while loading, load() fills in the real offset
    this.shed(block.height - this.keepBodies);
    this.pack();
    this.pruneMempool();
  }

  private freeUndo() {
    if (this.switching) return;
    while (this.undoFrom < this.undo.length - 1 - this.maxReorgDepth) this.undo[this.undoFrom++] = undefined;
  }

  /** Packs the blocks whose undo records are gone. */
  private pack() {
    if (this.undoFrom - this.packedTo < this.packEvery) return;
    for (let h = this.packedTo; h < this.undoFrom; h++) {
      const b = this.blocks[h];
      // Payments that aren't on disk (possible only in tests, or with a small limit on undoing) have to stay as they are.
      if (this.txCountAt(h) > 1 && !(SHED in b)) continue;
      this.blocks[h] = this.store.add(b, this.coinbaseAt(h), this.txCountAt(h));
    }
    this.packedTo = this.undoFrom;
    this.txIndex.settle(this.packedTo, (id, l) => { if (l.index) this.store.keepId(l.height, l.index, id); });
    this.heightOf.settle(this.packedTo);
  }

  // ---- old blocks' payments live on disk ---------------------------------------

  /** Block h's mining reward, without reading an old block back from disk. */
  coinbaseAt(h: number): Tx {
    const b = this.blocks[h];
    if (b instanceof OldBlock) return this.store.coinbase(h);
    return (b as any)[SHED]?.coinbase ?? b.txs[0];
  }

  /** Who mined block h, and when: for walks over the whole chain, without making a copy of every reward. */
  minerAt(h: number): string {
    return this.blocks[h] instanceof OldBlock ? this.store.miner(h) : this.coinbaseAt(h).to;
  }
  timeAt(h: number): number {
    const b = this.blocks[h];
    return b instanceof OldBlock ? this.store.time(h) : b.header.time;
  }

  /** How many transactions block h has (its reward included), without reading it back from disk. */
  txCountAt(h: number): number {
    const b = this.blocks[h];
    if (b instanceof OldBlock) return this.store.count(h);
    return (b as any)[SHED]?.count ?? b.txs.length;
  }

  /** Transaction `index` of block `h`. */
  txAt(h: number, index: number): Tx | undefined {
    if (!this.blocks[h]) return undefined;
    if (index === 0) return this.coinbaseAt(h);
    if (index >= this.txCountAt(h)) return undefined;
    if (!(SHED in this.blocks[h]) && !(this.blocks[h] instanceof OldBlock)) return this.blocks[h].txs[index];
    const key = `${this.blocks[h].hash}:${index}`;
    const hit = this.txCache.get(key);
    if (hit) return hit;
    const tx = this.blocks[h].txs[index];
    if (tx) this.txCache.set(key, tx);
    if (this.txCache.size > 4_000) this.txCache.delete(this.txCache.keys().next().value!);
    return tx;
  }

  /** Lets go of block h's payments (they're on disk); `block.txs` then reads them back when asked. */
  private shed(h: number) {
    const b = this.blocks[h];
    if (!b || h < 1 || SHED in b || b instanceof OldBlock) return;
    const txs = Object.getOwnPropertyDescriptor(b, 'txs')?.value as Tx[] | undefined;
    if (!txs || txs.length <= 1) return; // a reward on its own costs next to nothing
    const start = this.fileEnd[h - 1];
    const end = this.fileEnd[h];
    if (!(end > start)) return;
    const hash = b.hash;
    Object.defineProperty(b, SHED, { value: { coinbase: txs[0], count: txs.length } satisfies Shed, configurable: true });
    Object.defineProperty(b, 'txs', { enumerable: true, configurable: true, get: () => this.readBody(start, end, hash) });
  }

  /** Brings a block's payments back into memory: done before a fork cuts its place out of the file. */
  private unshed(b: Block) {
    if (!(SHED in b)) return;
    const txs = b.txs;
    Object.defineProperty(b, 'txs', { value: txs, enumerable: true, configurable: true, writable: true });
    delete (b as any)[SHED];
  }

  private readBody(start: number, end: number, hash: string): Tx[] {
    const hit = this.bodyCache.get(hash);
    if (hit) {
      this.bodyCache.delete(hash);
      this.bodyCache.set(hash, hit);
      return hit;
    }
    const buf = Buffer.alloc(end - start);
    const fd = openSync(this.blocksFile, 'r');
    try { readSync(fd, buf, 0, buf.length, start); } finally { closeSync(fd); }
    let b: any = null;
    try { b = JSON.parse(buf.toString('utf8')); } catch { /* checked below */ }
    // The block must be exactly where it was saved; anything else is refused rather than shown as this block.
    if (!b || Chain.hashOf(b) !== hash || !Array.isArray(b.txs)) throw new Error(`block ${hash.slice(0, 16)} could not be read back from the chain file`);
    this.bodyCache.set(hash, b.txs);
    if (this.bodyCache.size > 64) this.bodyCache.delete(this.bodyCache.keys().next().value!);
    return b.txs;
  }

  // ---- forks ------------------------------------------------------------------

  get totalWork(): bigint {
    return this.work[this.height];
  }

  /** Highest checkpoint our chain has passed (0 = none yet). Our blocks up to it are the known-good ones. */
  get lastCheckpoint(): number {
    let best = 0;
    for (const h of this.checkpoints.keys()) if (h <= this.height && h > best) best = h;
    return best;
  }

  /**
   * The checkpoint this chain still has to reach, or 0 once it's past them all. Blocks up to there were mined long
   * ago, so mining before then is wasted: it only makes a private chain that the real one replaces.
   */
  get joiningUntil(): number {
    const last = Math.max(0, ...this.checkpoints.keys());
    return this.height < last ? last : 0;
  }

  /**
   * Why we won't switch to a branch that splits from our chain after block `fork`, or null if we might.
   * `invalid`: the branch breaks a checkpoint, so whoever sent it is on a bad chain.
   */
  reorgRefusal(fork: number): { error: string; invalid: boolean } | null {
    if (fork >= this.height) return null; // only adds blocks: nothing of ours is undone
    if (fork < this.lastCheckpoint) return { error: `branch rewrites history before checkpoint ${this.lastCheckpoint}`, invalid: true };
    if (this.height - fork > this.maxReorgDepth) {
      return { error: `branch would undo ${this.height - fork} of our blocks (the limit is ${this.maxReorgDepth}, about a day); not switching`, invalid: false };
    }
    // After a switch to a shorter branch our own height is lower, but what's needed to go back was already let go of.
    if (fork + 1 < this.undoFrom) return { error: 'branch goes back further than this node can undo; not switching', invalid: false };
    return null;
  }

  /** Removes the tip block and restores the accounts it changed. */
  private disconnectTip(): Block {
    if (this.height === 0) throw new Error('cannot disconnect genesis');
    if (!this.undo.at(-1)) throw new Error('cannot go back that far');
    this.countFresh(this.height, -1);
    const block = this.blocks.pop()!;
    this.unshed(block);
    const undo = this.undo.pop()!;
    this.work.pop();
    this.fileEnd.pop();
    this.heightOf.delete(block.hash);
    for (const [address, previous] of undo) {
      if (previous) this.accounts.set(address, previous);
      else this.accounts.delete(address);
    }
    for (const [id, previous] of undo.pots) {
      if (previous) this.pots.set(id, previous);
      else this.pots.delete(id);
    }
    this.supply -= blockReward(block.height);
    for (const tx of block.txs) {
      const id = txId(tx);
      this.txIndex.delete(id);
      const moves = this.moves.get(id);
      this.moves.delete(id);
      for (const a of [tx.to, tx.from === COINBASE ? null : addressFromPublicKey(tx.from), ...(moves ?? []).map(([a]) => a)]) {
        const list = a ? this.addressIndex.get(a) : undefined;
        if (!list) continue;
        while (list.length && list.at(-1)!.height === block.height) list.pop();
        if (!list.length) this.addressIndex.delete(a!);
      }
    }
    return block;
  }

  /**
   * Switches to a competing branch if it has more total work than ours.
   * `blocks` must start right after a block on our chain. If any block is
   * invalid, our original chain is put back exactly as it was.
   */
  /** `powChecked`: the caller already verified every block's proof of work (p2p sync does, in parallel). */
  tryReorg(blocks: any[], powChecked = false): { error?: string; invalid?: boolean; later?: boolean; disconnected?: number; restored?: Tx[] } {
    this.switching = true;
    try { return this.switchTo(blocks, powChecked); } finally { this.switching = false; this.freeUndo(); }
  }

  private switchTo(blocks: any[], powChecked: boolean): ReturnType<Chain['tryReorg']> {
    if (!Array.isArray(blocks) || blocks.length === 0) return { error: 'no blocks' };
    const fork = this.heightOf.get(blocks[0]?.header?.prevHash);
    if (fork === undefined) return { error: 'branch does not attach to our chain' };
    const refusal = this.reorgRefusal(fork);
    if (refusal) return refusal;
    let branchWork = this.work[fork];
    for (const b of blocks) {
      const bits = b?.header?.bits;
      if (typeof bits !== 'number' || !isU32(bits)) return { error: 'malformed block', invalid: true };
      branchWork += workForBits(bits);
    }
    if (branchWork <= this.totalWork) return { error: 'branch does not have more work than our chain' };

    // Pending payments are pruned as blocks come and go; keep them so they can be put back afterwards.
    const pending = [...this.mempool.values()];
    const old: Block[] = [];
    const cut = this.fileEnd[fork];
    if (this.height > fork) {
      for (let h = fork + 1; h <= this.height; h++) this.unshed(this.blocks[h]); // read back before they're cut off the file
      // Another program (antivirus, backup) may have the file open. Then nothing has changed yet: try again shortly.
      // If the power goes after this, we restart at the fork point and download the rest again.
      try { this.truncateFile(cut); } catch (e: any) {
        this.tornEnd = true;
        return { error: `blocks.jsonl is in use by another program (${e?.message ?? e})`, later: true };
      }
    }
    while (this.height > fork) old.unshift(this.disconnectTip());
    for (const [i, b] of blocks.entries()) {
      let err: string | null;
      try {
        err = this.addBlock(b, { persist: true, checkClock: true, checkPow: !powChecked });
      } catch (e: any) {
        // A crafted block must never leave us half-switched: treat a crash like any invalid block.
        err = `malformed block (${e?.message ?? e})`;
      }
      if (err) {
        while (this.height > fork) this.disconnectTip();
        if (old.length > 0 || i > 0) try { this.truncateFile(cut); } catch { this.tornEnd = true; /* cut before the next save */ }
        for (const o of old) this.addBlock(o, { persist: true, checkClock: false, checkPow: false });
        // With no room even for our own blocks, we stop at the last one saved: their payments go back to waiting.
        for (const o of old) if (!this.heightOf.has(o.hash)) this.refill(o.txs.slice(1));
        this.refill(pending);
        if (err === SAVE_FAILED) return { error: err, later: true };
        // A block dated a little ahead of our clock isn't proof of a bad peer: our clock may be slow,
        // or the block will simply be fine in a minute. Only real rule breaks count as invalid.
        if (err === FUTURE_BLOCK) return { error: `block ${fork + 1 + i}: ${err}`, later: true };
        return { error: `block ${fork + 1 + i}: ${err}`, invalid: true };
      }
    }
    const restored: Tx[] = [];
    if (old.length > 0) {
      // Payments from the abandoned branch go back to the mempool to be mined again.
      for (const o of old) for (const tx of o.txs.slice(1)) {
        if (!this.txIndex.has(txId(tx)) && 'txid' in this.submitTx(tx, true)) restored.push(tx);
      }
    }
    this.refill(pending);
    if (old.length > 0) {
      const reversed = old.flatMap((o) => o.txs.slice(1).filter((tx) => tx.step === undefined).map((tx) => ({ tx, height: o.height })))
        .filter(({ tx }) => { const id = txId(tx); return !this.txIndex.has(id) && !this.mempool.has(id); });
      try { this.onReorg({ fork, depth: old.length, reversed }); } catch (e: any) { console.error(`Reorg report failed: ${e?.message ?? e}`); }
    }
    return { disconnected: old.length, restored };
  }

  /** Puts payments back into the mempool (in their original order); ones that no longer apply are dropped. */
  private refill(txs: Tx[]) {
    for (const tx of txs) if (!this.mempool.has(txId(tx))) this.submitTx(tx, true);
  }

  /** Hashes at heights tip, tip-1 … tip-9, then exponentially further back, then genesis. */
  locator(): string[] {
    const out: string[] = [];
    let step = 1;
    for (let h = this.height; h > 0; h -= step) {
      out.push(this.blocks[h].hash);
      if (out.length >= 10) step *= 2;
    }
    out.push(this.blocks[0].hash);
    return out;
  }

  /** Highest height whose hash appears in a peer's locator (0 = only genesis in common). */
  locate(locator: unknown): number {
    if (Array.isArray(locator)) for (const hash of locator.slice(0, 64)) {
      const h = this.heightOf.get(hash);
      if (h !== undefined) return h;
    }
    return 0;
  }

  /** Hash of a block received from outside, or null if its header is malformed. */
  static hashOf(raw: any): string | null {
    try {
      const h = raw.header;
      if (!isHash(h.prevHash) || !isHash(h.merkleRoot) || ![h.version, h.time, h.bits, h.nonce].every(isU32)) return null;
      return hashHeader(h);
    } catch {
      return null;
    }
  }

  /** Drops mempool txs that no longer apply (spent nonce, not enough funds). */
  private pruneMempool() {
    const overlay: Overlay = new Overlay();
    for (const [id, tx] of this.mempool) {
      if (this.applyTx(tx, overlay)) this.mempool.delete(id);
    }
  }

  // ---- mempool ----------------------------------------------------------------

  /** restoring: putting back payments that were already accepted once (after a reorg), so policy limits don't apply. */
  submitTx(raw: unknown, restoring = false): { txid: string } | { error: string } {
    const tx = normalizeTx(raw);
    if (tx.from === COINBASE) return { error: 'cannot submit a coinbase transaction' };
    const id = txId(tx);
    if (this.mempool.has(id) || this.txIndex.has(id)) return { error: 'transaction already known' };
    // When the pool is full, a payment paying a higher fee bumps the cheapest one that nothing else depends
    // on (its sender's last pending payment). Otherwise junk could fill the pool and block real payments.
    let bump: string | null = null;
    const saving = this.saves(tx);
    // One at a time for each account: a row of rescues between somebody's own accounts could fill the pool for nothing.
    if (saving && !this.takesNoTurn(tx)) for (const p of this.mempool.values()) if (this.saves(p) === saving && !this.takesNoTurn(p)) return { error: 'that account is already being rescued' };
    if (this.mempool.size >= MAX_MEMPOOL) {
      bump = restoring && !saving ? null : this.cheapestEvictable(tx.from, saving);
      if (!bump || !(saving || (typeof tx.fee === 'number' && tx.fee > this.mempool.get(bump)!.fee))) return { error: 'mempool is full' };
    }
    // Signature first: it is the cheap way to turn away junk before walking the whole pool.
    if (!this.verified.has(tx)) {
      const err = checkTx(tx);
      if (err) return { error: err };
      this.verified.add(tx);
    }
    if (!restoring) {
      // Spam guards: free payments cost an attacker nothing, and each pending payment slows every later check.
      if (typeof tx.fee === 'number' && tx.fee < MIN_RELAY_FEE) return { error: `fee too low (the minimum is ${MIN_RELAY_FEE / 1e8} ${TICKER})` };
      let mine = 0;
      if (!this.takesNoTurn(tx)) for (const p of this.mempool.values()) if (p.from === tx.from && !this.takesNoTurn(p) && ++mine >= MAX_PENDING_PER_SENDER) {
        return { error: `too many unconfirmed payments from this address (${MAX_PENDING_PER_SENDER}); wait for the next block` };
      }
    }
    const overlay: Overlay = new Overlay();
    for (const pending of this.mempool.values()) this.applyTx(pending, overlay);
    const err = this.applyTx(tx, overlay);
    if (err) return { error: err };
    if (bump) this.mempool.delete(bump);
    this.mempool.set(id, tx);
    return { txid: id };
  }

  /** Ends something that was asked for, so it needs no place in its sender's order (safe.ts). */
  private takesNoTurn(tx: Tx): boolean {
    const step = this.does(tx);
    return !!step && settles(step);
  }
  /**
   * The account a `stop` or `rescue` saves from a thief, or null for anything else. Nothing cheap may crowd these out: they
   * come first, whatever their fee. Among themselves the account with the most coins comes first, so holding one back takes
   * more coins, in each of many accounts, than it saves.
   */
  private saves(tx: Tx): string | null {
    const step = this.does(tx);
    return step?.do === 'stop' || step?.do === 'rescue' ? step.of : null;
  }
  private worth(address: string): number {
    const a = this.accounts.get(address);
    return (a?.balance ?? 0) + leaving(a);
  }

  /** The lowest-fee pending payment that is its sender's last (so removing it strands nothing), not from `except`. */
  private cheapestEvictable(except: string, saving: string | null): string | null {
    const last = new Map<string, [string, Tx]>();
    let least: { id: string; n: number } | null = null;
    for (const e of this.mempool) {
      const of = saving && this.takesNoTurn(e[1]) ? this.saves(e[1]) : null;
      if (of && (!least || this.worth(of) < least.n)) least = { id: e[0], n: this.worth(of) };
      if (!this.takesNoTurn(e[1])) last.set(e[1].from, e);
    }
    let best: [string, Tx] | null = null;
    for (const [from, e] of last) {
      const of = this.saves(e[1]);
      if (from === except) continue;
      if (!of) { if (!best || e[1].fee < best[1].fee) best = e; } else if (saving && (!least || this.worth(of) < least.n)) least = { id: e[0], n: this.worth(of) };
    }
    if (best) return best[0];
    // Only stops and rescues left: one for an account with fewer coins makes way.
    return saving && least && least.n < this.worth(saving) ? least.id : null;
  }

  /** Next nonce to use for `address`, counting its transactions already waiting in the mempool. */
  pendingNonce(address: string): number {
    let nonce = this.account(address, new Overlay()).nonce;
    for (const tx of this.mempool.values()) if (addressFromPublicKey(tx.from) === address && !this.takesNoTurn(tx)) nonce++;
    return nonce;
  }

  // ---- mining -----------------------------------------------------------------

  /** Stops and rescues that wait, in the order they should go into a block, each after what has to go before it. */
  private urgentFirst(): Tx[] {
    const urgent: { tx: Tx; n: number }[] = [], turns = new Map<string, Tx[]>();
    if (!STEPS) return [];
    for (const tx of this.mempool.values()) {
      const of = this.saves(tx);
      if (of) urgent.push({ tx, n: this.worth(of) });
      if (this.takesNoTurn(tx)) continue;
      const row = turns.get(tx.from);
      if (row) row.push(tx);
      else turns.set(tx.from, [tx]);
    }
    const out = new Set<Tx>();
    // Stops first: each needs something asked for, which has been paid for. Rescues can go round for next to nothing.
    // Last come those that bring other payments of their sender along.
    const kind = (tx: Tx) => (this.takesNoTurn(tx) ? 0 : turns.get(tx.from)![0] === tx ? 1 : 2);
    for (const { tx } of urgent.sort((a, b) => kind(a.tx) - kind(b.tx) || b.n - a.n)) {
      // What its sender has waiting before it has to go before it.
      if (!this.takesNoTurn(tx)) for (const t of turns.get(tx.from)!) { if (t === tx) break; out.add(t); }
      out.add(tx);
      if (out.size >= 4 * MAX_TXS_PER_BLOCK) break;
    }
    return [...out];
  }

  /** `motto`: words to strike into the block, kept in its reward's memo for good (any node accepts up to 80 characters). */
  createTemplate(minerAddress: string, forPhone = false, motto = ''): MiningTemplate | { error: string } {
    if (!isValidAddress(minerAddress)) return { error: 'invalid miner address' };
    const height = this.height + 1;
    const overlay: Overlay = new Overlay();
    const included: Tx[] = [];
    let fees = 0;
    // Each sender's payments must go in nonce order, so pick the best-paying next payment among senders.
    const queues = new Map<string, Tx[]>();
    const early = this.urgentFirst();
    for (const tx of early) {
      if (included.length >= MAX_TXS_PER_BLOCK - 1) break;
      if (this.applyTx(tx, overlay)) continue;
      included.push(tx);
      fees += tx.fee;
    }
    const taken = new Set(included);
    for (const [id, tx] of this.mempool) {
      if (taken.has(tx)) continue;
      const key = this.takesNoTurn(tx) ? id : tx.from;
      const q = queues.get(key);
      if (q) q.push(tx);
      else queues.set(key, [tx]);
    }
    const heads = [...queues.values()].map((q) => ({ q, i: 0 }));
    while (included.length < MAX_TXS_PER_BLOCK - 1 && heads.length) {
      let best = 0;
      for (let k = 1; k < heads.length; k++) if (heads[k].q[heads[k].i].fee > heads[best].q[heads[best].i].fee) best = k;
      const h = heads[best];
      const tx = h.q[h.i];
      if (this.applyTx(tx, overlay)) {
        heads.splice(best, 1); // can't apply: the rest of this sender's payments can't either
        continue;
      }
      included.push(tx);
      fees += tx.fee;
      if (++h.i >= h.q.length) heads.splice(best, 1);
    }
    const reward = blockReward(height) + fees;
    const coinbase: Tx = { from: COINBASE, to: minerAddress, amount: reward, fee: 0, nonce: height, memo: motto.slice(0, MAX_MEMO_LENGTH), sig: '' };
    const txs = [coinbase, ...included];
    const bits = this.expectedBits(height);
    const header: BlockHeader = {
      version: BLOCK_VERSION,
      prevHash: this.tip.hash,
      merkleRoot: merkleRoot(txs.map(txId)),
      time: Math.max(now(), this.earliestTime()),
      bits,
      nonce: 0,
    };
    const id = randomBytes(8).toString('hex');
    const pool = forPhone ? this.phoneTemplates : this.templates;
    pool.set(id, { block: { height, hash: '', header, txs }, created: Date.now() });
    for (const [tid, t] of pool) {
      if (Date.now() - t.created > TEMPLATE_TTL_MS || pool.size > (forPhone ? 1000 : 100)) pool.delete(tid);
      else break;
    }
    return {
      id, height, prevHash: header.prevHash, header: serializeHeader(header).toString('hex'),
      bits, target: targetHex(bits), reward, txCount: txs.length,
    };
  }

  /** The header a template would have with this time and nonce (for checking a pool share), or null. */
  workHeader(id: unknown, time: unknown, nonce: unknown): BlockHeader | null {
    if (typeof id !== 'string' || !isU32(time) || !isU32(nonce)) return null;
    const t = this.phoneTemplates.get(id) ?? this.templates.get(id);
    // Templates last 10 minutes, checked here too: they're only cleared out when new ones are made.
    return t && Date.now() - t.created <= TEMPLATE_TTL_MS ? { ...t.block.header, time: time as number, nonce: nonce as number } : null;
  }

  /** A miner found a nonce for a template. */
  submitWork(id: unknown, time: unknown, nonce: unknown): { height: number; hash: string } | { error: string } {
    const pool = typeof id === 'string' && this.phoneTemplates.has(id) ? this.phoneTemplates : this.templates;
    const t = typeof id === 'string' ? pool.get(id) : undefined;
    if (!t || Date.now() - t.created > TEMPLATE_TTL_MS) return { error: 'unknown or expired template' };
    if (!isU32(time) || !isU32(nonce)) return { error: 'time and nonce must be 32-bit unsigned integers' };
    const block = structuredClone(t.block);
    block.header.time = time;
    block.header.nonce = nonce;
    const err = this.addBlock(block);
    if (err) return { error: err };
    pool.delete(id as string);
    return { height: this.tip.height, hash: this.tip.hash };
  }

  reportMiner(id: string, report: Omit<MinerReport, 'updated'>) {
    this.minerReports.delete(id); // re-insert so the map stays oldest-first
    this.minerReports.set(id, { ...report, updated: Date.now() });
    for (const [k, r] of this.minerReports) {
      if (Date.now() - r.updated < 15_000 && this.minerReports.size <= 2000) break;
      this.minerReports.delete(k);
    }
  }

  activeMiners(): MinerReport[] {
    return [...this.minerReports.values()].filter((r) => Date.now() - r.updated < 15_000);
  }

  // ---- stats ------------------------------------------------------------------

  /** Blocks mined by any of `addresses` since unix time `since`, and the coins they earned. */
  minedSince(addresses: Set<string>, since: number): { blocks: number; earned: number } {
    let blocks = 0;
    let earned = 0;
    for (let h = this.height; h > 0 && this.timeAt(h) >= since; h--) {
      const cb = this.coinbaseAt(h);
      if (addresses.has(cb.to)) {
        blocks++;
        earned += cb.amount;
      }
    }
    return { blocks, earned };
  }

  /** Hashes/second implied by the last `window` blocks' difficulty and timing. */
  networkHashrate(window = 60): number {
    const n = Math.min(window, this.height - 1);
    if (n < 1) return 0;
    const last = this.tip;
    const first = this.blocks[this.height - n];
    let work = 0n;
    for (let i = this.height - n + 1; i <= this.height; i++) work += workForBits(this.blocks[i].header.bits);
    return Number(work) / Math.max(1, last.header.time - first.header.time);
  }

  averageBlockTime(window = 60): number {
    const n = Math.min(window, this.height - 1);
    if (n < 1) return 0;
    return (this.tip.header.time - this.blocks[this.height - n].header.time) / n;
  }
}
