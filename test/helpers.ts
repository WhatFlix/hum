// Shared helpers for the test suite: throwaway chains in temp folders, keys, and hand-built blocks.
// Blocks are added with the proof-of-work check off (as the node does when it reloads its own chain),
// so tests can build hundreds of blocks quickly; pow.test.ts covers the proof-of-work check itself.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { merkleRoot, hashHeader, type Block, type BlockHeader } from '../src/block.ts';
import { blockReward, Chain } from '../src/chain.ts';
import { BLOCK_VERSION } from '../src/config.ts';
import { addressFromPublicKey, generateKeyPair, type KeyPair } from '../src/crypto.ts';
import { COINBASE, signTx, txId, type Tx } from '../src/tx.ts';

export const FEE = 10_000;

const dirs: string[] = [];
export function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'groat-test-'));
  dirs.push(d);
  return d;
}
export function cleanupAll() {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}

/**
 * For a file's `after`: if something still keeps the file from ending a minute later, fails and says what it is,
 * rather than leaving the whole run to hit its time limit without a word. Never keeps the file open itself.
 */
export function mustEnd(alive: () => string[] = () => []) {
  setTimeout(() => {
    console.error(`still open a minute after the last test: ${[...process.getActiveResourcesInfo(), ...alive()].join(', ')}`);
    process.exit(1);
  }, 60_000).unref();
}

export function tempChain(dir = tempDir()): Chain {
  return new Chain(dir);
}

export interface Who { kp: KeyPair; addr: string }
export function who(): Who {
  const kp = generateKeyPair();
  return { kp, addr: addressFromPublicKey(kp.publicKey) };
}

export function pay(from: Who, to: string, amount: number, nonce: number, opts: { fee?: number; memo?: string } = {}): Tx {
  return signTx({ from: from.kp.publicKey, to, amount, fee: opts.fee ?? FEE, nonce, memo: opts.memo ?? '' }, from.kp);
}

export interface BlockOpts {
  time?: number;
  bits?: number;
  coinbaseAmount?: number;
  coinbaseNonce?: number;
  prevHash?: string;
  merkle?: string;
}

/** A block on top of `chain`'s tip (not added). Defaults make a valid block 5 seconds after the tip. */
export function makeBlock(chain: Chain, miner: string, txs: Tx[] = [], o: BlockOpts = {}): Block {
  const height = chain.height + 1;
  const fees = txs.reduce((s, t) => s + t.fee, 0);
  const coinbase: Tx = { from: COINBASE, to: miner, amount: o.coinbaseAmount ?? blockReward(height) + fees, fee: 0, nonce: o.coinbaseNonce ?? height, memo: '', sig: '' };
  const all = [coinbase, ...txs];
  const header: BlockHeader = {
    version: BLOCK_VERSION,
    prevHash: o.prevHash ?? chain.tip.hash,
    merkleRoot: o.merkle ?? merkleRoot(all.map(txId)),
    time: o.time ?? chain.tip.header.time + 5,
    bits: o.bits ?? chain.expectedBits(height),
    nonce: 0,
  };
  return { height, hash: hashHeader(header), header, txs: all };
}

/** Adds a block the way a peer's block is checked, minus proof of work. Returns the error or null. */
export function add(chain: Chain, block: Block): string | null {
  return chain.addBlock(structuredClone(block), { persist: true, checkClock: true, checkPow: false });
}

/** Mines `n` empty blocks to `miner` (5 s apart), asserting each is accepted. */
export function grow(chain: Chain, miner: string, n: number, step = 5): Block[] {
  const out: Block[] = [];
  for (let i = 0; i < n; i++) {
    const b = makeBlock(chain, miner, [], { time: chain.tip.header.time + step });
    const err = add(chain, b);
    if (err) throw new Error(`grow: block ${b.height}: ${err}`);
    out.push(b);
  }
  return out;
}

/** A snapshot of everything a reorg must restore exactly. */
export function stateOf(chain: Chain) {
  return {
    height: chain.height,
    tip: chain.tip.hash,
    supply: chain.supply,
    work: chain.totalWork.toString(),
    accounts: JSON.stringify([...chain.accounts].sort(([a], [b]) => a.localeCompare(b))),
    mempool: [...chain.mempool.keys()].sort().join(','),
    txIndex: chain.txIndex.size,
  };
}
