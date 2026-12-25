// Old blocks in little memory. A block kept as an ordinary object, with its ids in lookup tables, takes about 1 KB; at
// 17,280 blocks a day that fills a small server within months. Once a block is too old to ever be undone (see
// MAX_REORG_DEPTH) it moves in here: about 100 bytes in plain buffers, plus a small stand-in that looks like the block.
// Nothing here is a rule or a file format: it only changes how this computer remembers its own chain.
import { randomBytes } from 'node:crypto';
import type { Block, BlockHeader } from './block.ts';
import { BLOCK_VERSION } from './config.ts';
import { COINBASE, txId, type Tx } from './tx.ts';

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
  /** Ids of old payments, 32 bytes each, by block: working them out again would mean reading the disk. */
  private readonly paid = new Map<number, Buffer>();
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

  /** Remembers the id of payment `index` (from 1) of block `h`. They come in order. */
  keepId(h: number, index: number, id: string) {
    const b = Buffer.from(id, 'hex');
    this.paid.set(h, index === 1 ? b : Buffer.concat([this.paid.get(h)!, b]));
  }

  /** The id of a transaction in an old block. */
  idAt({ height, index }: Loc): string {
    return index ? this.paid.get(height)!.toString('hex', (index - 1) * 32, index * 32) : txId(this.coinbase(height));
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

/** A secret number per start, so nobody outside can pick ids that crowd together in the table below. */
const K0 = randomBytes(4).readInt32LE(), K1 = randomBytes(4).readInt32LE();

/** HalfSipHash-2-4 over the first 16 bytes of an id: where it goes in the table, for those who know the secret. */
export function sipId(id: string, k0 = K0, k1 = K1): number {
  let v0 = k0, v1 = k1, v2 = 0x6c796765 ^ k0, v3 = 0x74656462 ^ k1;
  const round = () => {
    v0 = (v0 + v1) | 0; v1 = (v1 << 5) | (v1 >>> 27); v1 ^= v0; v0 = (v0 << 16) | (v0 >>> 16);
    v2 = (v2 + v3) | 0; v3 = (v3 << 8) | (v3 >>> 24); v3 ^= v2;
    v0 = (v0 + v3) | 0; v3 = (v3 << 7) | (v3 >>> 25); v3 ^= v0;
    v2 = (v2 + v1) | 0; v1 = (v1 << 13) | (v1 >>> 19); v1 ^= v2; v2 = (v2 << 16) | (v2 >>> 16);
  };
  const word = (m: number) => { v3 ^= m; round(); round(); v0 ^= m; };
  for (let i = 0; i < 32; i += 8) word(parseInt(id.slice(i, i + 8), 16) | 0);
  word(16 << 24); // the length, as SipHash ends every message
  v2 ^= 0xff;
  for (let i = 0; i < 4; i++) round();
  return (v1 ^ v3) >>> 0;
}

/**
 * Where old ids are (transactions, or blocks with index 0), 12 bytes a place instead of about 150. The table only holds
 * a 4-byte hash of each id; a match counts once the id itself, looked up in the chain by `idAt`, is the same.
 */
class OldIds {
  private hashes = new Uint32Array(1024);
  private where = new Float64Array(1024); // height * 65,536 + index; 0 = free (the first block is never in here)
  size = 0;
  private readonly idAt: (l: Loc) => string;

  constructor(idAt: (l: Loc) => string) {
    this.idAt = idAt;
  }

  /** Puts it in the first free place from where it belongs. */
  private put(hash: number, where: number) {
    const mask = this.hashes.length - 1;
    let i = hash & mask;
    while (this.where[i]) i = (i + 1) & mask;
    this.hashes[i] = hash;
    this.where[i] = where;
  }

  set(id: string, { height, index }: Loc) {
    if ((this.size + 1) * 4 > this.hashes.length * 3) {
      const { where: old, hashes } = this;
      this.hashes = new Uint32Array(old.length * 2);
      this.where = new Float64Array(old.length * 2);
      for (let i = 0; i < old.length; i++) if (old[i]) this.put(hashes[i], old[i]);
    }
    this.put(sipId(id), height * 65_536 + index);
    this.size++;
  }

  get(id: string): Loc | undefined {
    if (typeof id !== 'string' || !ID.test(id)) return undefined;
    const hash = sipId(id);
    const mask = this.hashes.length - 1;
    for (let i = hash & mask; this.where[i]; i = (i + 1) & mask) {
      if (this.hashes[i] !== hash) continue;
      const loc = locOf(this.where[i]);
      if (this.idAt(loc) === id) return loc;
    }
    return undefined;
  }
}

const locOf = (n: number): Loc => ({ height: Math.floor(n / 65_536), index: n % 65_536 });

/** id → place in the chain. Recent ids are in an ordinary Map, which can also forget them; old ones only take room. */
export class IdIndex<V> {
  private readonly recent = new Map<string, V>();
  private readonly old: OldIds;
  private readonly toLoc: (v: V) => Loc;
  private readonly fromLoc: (l: Loc) => V;

  /** `idAt`: the id at a place that has been settled. */
  constructor(toLoc: (v: V) => Loc, fromLoc: (l: Loc) => V, idAt: (l: Loc) => string) {
    this.toLoc = toLoc;
    this.fromLoc = fromLoc;
    this.old = new OldIds(idAt);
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

  /**
   * Moves everything below `height` to the old ones, except the first block. Ids come in in chain order, so it's at the
   * front. `each` is told every id before it is forgotten here.
   */
  settle(height: number, each: (id: string, l: Loc) => void = () => {}) {
    for (const [id, v] of this.recent) {
      const loc = this.toLoc(v);
      if (loc.height >= height) break;
      if (loc.height === 0) continue;
      each(id, loc);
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
    return n === undefined ? undefined : locOf(n);
  }

  *[Symbol.iterator](): Generator<Loc> {
    for (let i = 0; i < this.at_.length; i++) yield this.at(i)!;
  }
}
