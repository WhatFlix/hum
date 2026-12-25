// Old blocks in little memory. A block kept as an ordinary object, with its ids in lookup tables, takes about 1 KB; at
// 17,280 blocks a day that fills a small server within months. Once a block is too old to ever be undone (see
// MAX_REORG_DEPTH) it moves in here: about 100 bytes in plain buffers, plus a small stand-in that looks like the block.
// Nothing here is a rule or a file format: it only changes how this computer remembers its own chain.
import type { Block, BlockHeader } from './block.ts';
import { BLOCK_VERSION } from './config.ts';
import { COINBASE, type Tx } from './tx.ts';

export interface Loc { height: number; index: number }

const ID = /^[0-9a-f]{64}$/;

/** What an old block needs from the chain it's in. */
interface Source {
  readonly blocks: Block[];
  /** All transactions of block `h`, read back from the chain file. */
  bodyFromDisk(h: number): Tx[];
}

const PER_CHUNK = 4096;
// hash(32) merkleRoot(32) time(4) bits(4) nonce(4) miner(4) memo(4) count(4) reward(8)
const SIZE = 96;

/** Headers and mining rewards of old blocks, by height. */
export class BlockStore {
  private readonly chunks: (Buffer | undefined)[] = [];
  /** Miners' addresses and mottoes: the same few come back all the time, so each is kept once. */
  private readonly words: string[] = [''];
  private readonly wordAt = new Map<string, number>([['', 0]]);
  readonly source: Source;

  constructor(source: Source) {
    this.source = source;
  }

  private word(s: string): number {
    let n = this.wordAt.get(s);
    if (n === undefined) {
      n = this.words.push(s) - 1;
      this.wordAt.set(s, n);
    }
    return n;
  }

  /** Takes in a block whose reward is `coinbase` and which has `count` transactions; returns what stands in for it. */
  add(b: Block, coinbase: Tx, count: number): OldBlock {
    const chunk = (this.chunks[Math.floor(b.height / PER_CHUNK)] ??= Buffer.alloc(PER_CHUNK * SIZE));
    const at = (b.height % PER_CHUNK) * SIZE;
    chunk.write(b.hash, at, 'hex');
    chunk.write(b.header.merkleRoot, at + 32, 'hex');
    chunk.writeUInt32LE(b.header.time, at + 64);
    chunk.writeUInt32LE(b.header.bits, at + 68);
    chunk.writeUInt32LE(b.header.nonce, at + 72);
    chunk.writeUInt32LE(this.word(coinbase.to), at + 76);
    chunk.writeUInt32LE(this.word(coinbase.memo), at + 80);
    chunk.writeUInt32LE(count, at + 84);
    chunk.writeDoubleLE(coinbase.amount, at + 88);
    return new OldBlock(this, b.height);
  }

  private hex(h: number, from: number): string {
    const at = (h % PER_CHUNK) * SIZE + from;
    return this.chunks[Math.floor(h / PER_CHUNK)]!.toString('hex', at, at + 32);
  }
  private u32(h: number, from: number): number {
    return this.chunks[Math.floor(h / PER_CHUNK)]!.readUInt32LE((h % PER_CHUNK) * SIZE + from);
  }

  hash(h: number): string { return this.hex(h, 0); }
  time(h: number): number { return this.u32(h, 64); }
  miner(h: number): string { return this.words[this.u32(h, 76)]; }
  count(h: number): number { return this.u32(h, 84); }

  header(h: number): BlockHeader {
    return {
      version: BLOCK_VERSION, prevHash: this.source.blocks[h - 1].hash, merkleRoot: this.hex(h, 32),
      time: this.u32(h, 64), bits: this.u32(h, 68), nonce: this.u32(h, 72),
    };
  }

  coinbase(h: number): Tx {
    const amount = this.chunks[Math.floor(h / PER_CHUNK)]!.readDoubleLE((h % PER_CHUNK) * SIZE + 88);
    return { from: COINBASE, to: this.miner(h), amount, fee: 0, nonce: h, memo: this.words[this.u32(h, 80)], sig: '' };
  }
}

/** Reads like the block it stands in for. Each read makes a fresh copy, so changing one changes nothing. */
export class OldBlock implements Block {
  readonly store: BlockStore;
  readonly height: number;

  constructor(store: BlockStore, height: number) {
    this.store = store;
    this.height = height;
  }

  get hash(): string { return this.store.hash(this.height); }
  get header(): BlockHeader { return this.store.header(this.height); }
  get txs(): Tx[] {
    return this.store.count(this.height) > 1 ? this.store.source.bodyFromDisk(this.height) : [this.store.coinbase(this.height)];
  }

  /** Sent to other nodes exactly like any other block. */
  toJSON(): Block {
    return { height: this.height, hash: this.hash, header: this.header, txs: this.txs };
  }
}

/**
 * Where old ids are (transactions, or blocks with index 0), 16 bytes a place instead of about 150. It keeps the first
 * 12 bytes of each id: nobody can make a second id that starts the same (that takes 2^96 tries). Only ever added to.
 */
class OldIds {
  private slots = new Uint32Array(4 * 1024);
  size = 0;

  private static key(id: string): [number, number, number] {
    return [parseInt(id.slice(0, 8), 16), parseInt(id.slice(8, 16), 16), parseInt(id.slice(16, 24), 16)];
  }

  /** The slot holding this id, or the free one where it would go. */
  private find(a: number, b: number, c: number): number {
    const s = this.slots;
    const mask = s.length / 4 - 1;
    // Block ids and payment ids are both hashes, so their own bits spread them evenly.
    for (let i = (a ^ c) & mask; ; i = (i + 1) & mask) {
      const at = i * 4;
      if (!s[at + 3] || (s[at] === a && s[at + 1] === b && s[at + 2] === c)) return at;
    }
  }

  private put(a: number, b: number, c: number, where: number) {
    const at = this.find(a, b, c);
    if (!this.slots[at + 3]) this.size++;
    this.slots[at] = a;
    this.slots[at + 1] = b;
    this.slots[at + 2] = c;
    this.slots[at + 3] = where;
  }

  set(id: string, { height, index }: Loc) {
    if ((this.size + 1) * 4 > (this.slots.length / 4) * 3) {
      const old = this.slots;
      this.slots = new Uint32Array(old.length * 2);
      this.size = 0;
      for (let i = 0; i < old.length; i += 4) if (old[i + 3]) this.put(old[i], old[i + 1], old[i + 2], old[i + 3]);
    }
    this.put(...OldIds.key(id), height * 64 + index);
  }

  get(id: string): Loc | undefined {
    if (typeof id !== 'string' || !ID.test(id)) return undefined;
    const where = this.slots[this.find(...OldIds.key(id)) + 3];
    return where ? { height: Math.floor(where / 64), index: where % 64 } : undefined;
  }
}

/** id → place in the chain. Recent ids are in an ordinary Map, which can also forget them; old ones only take room. */
export class IdIndex<V> {
  private readonly recent = new Map<string, V>();
  private readonly old = new OldIds();
  private readonly toLoc: (v: V) => Loc;
  private readonly fromLoc: (l: Loc) => V;

  constructor(toLoc: (v: V) => Loc, fromLoc: (l: Loc) => V) {
    this.toLoc = toLoc;
    this.fromLoc = fromLoc;
  }

  get size(): number { return this.recent.size + this.old.size; }

  get(id: string): V | undefined {
    const v = this.recent.get(id);
    if (v !== undefined) return v;
    const loc = this.old.get(id);
    return loc && this.fromLoc(loc);
  }

  has(id: string): boolean { return this.get(id) !== undefined; }
  set(id: string, v: V) { this.recent.set(id, v); }
  /** Only for blocks that can still be undone; those are never among the old ones. */
  delete(id: string) { this.recent.delete(id); }

  /** Moves everything below `height` to the old ones, except the first block. Ids come in in chain order, so it's at the front. */
  settle(height: number) {
    for (const [id, v] of this.recent) {
      const loc = this.toLoc(v);
      if (loc.height >= height) break;
      if (loc.height === 0) continue;
      this.old.set(id, loc);
      this.recent.delete(id);
    }
  }
}

/** The places in the chain that touch one address, oldest first: one number each instead of an object. */
export class LocList {
  private readonly at_: number[] = [];

  get length(): number { return this.at_.length; }
  push({ height, index }: Loc) { this.at_.push(height * 65_536 + index); }
  pop() { this.at_.pop(); }

  at(i: number): Loc | undefined {
    const n = this.at_.at(i);
    return n === undefined ? undefined : { height: Math.floor(n / 65_536), index: n % 65_536 };
  }

  *[Symbol.iterator](): Generator<Loc> {
    for (let i = 0; i < this.at_.length; i++) yield this.at(i)!;
  }
}
