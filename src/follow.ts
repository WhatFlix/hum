// Keeps something worked out from the whole chain (names, perks) in step with its tip. After a fork it goes back to a
// saved copy from just before the split and carries on from there, instead of reading the whole chain again.
import type { Block } from './block.ts';
import type { Chain } from './chain.ts';

const EVERY = 500; // blocks between saved copies (recent blocks' payments are still in memory, so replaying them is quick)
const REACH = 20_000; // how far back copies go: further than a node ever undoes (see MAX_REORG_DEPTH)

export class Follower<S> {
  private hashes: string[] = [];
  private copies: { count: number; state: S }[] = [];
  private readonly chain: Chain;
  private readonly d: { fresh: () => S; get: () => S; set: (s: S) => void; apply: (b: Block) => void };

  constructor(chain: Chain, d: Follower<S>['d']) {
    this.chain = chain;
    this.d = d;
  }

  /** Keeps only a handful of copies, further apart the older they are: together they could fill the memory. */
  private thin() {
    const now = this.hashes.length;
    const kept = new Set<number>();
    this.copies = this.copies.filter((c) => {
      const age = now - c.count;
      const span = Math.floor(Math.log2(age / EVERY + 1) / 2); // 0-1,000 blocks back, 1,500-7,000, 7,500 and more
      if (age > REACH || (age && kept.has(span))) return false;
      if (age) kept.add(span); // oldest first: that one moves on to the next span in time
      return true;
    });
  }

  sync() {
    const { blocks } = this.chain;
    const n = this.hashes.length;
    if (n && blocks[n - 1]?.hash !== this.hashes[n - 1]) {
      // Blocks are linked by hash, so a copy whose last block is still in the chain is right about all of it.
      while (this.copies.length && blocks[this.copies.at(-1)!.count - 1]?.hash !== this.hashes[this.copies.at(-1)!.count - 1]) this.copies.pop();
      const back = this.copies.at(-1);
      this.d.set(back ? structuredClone(back.state) : this.d.fresh());
      this.hashes.length = back?.count ?? 0;
    }
    for (let i = this.hashes.length; i < blocks.length; i++) {
      if (this.chain.txCountAt(i) > 1) this.d.apply(blocks[i]); // a mining reward alone changes nothing here
      this.hashes.push(blocks[i].hash);
      if (this.hashes.length % EVERY === 0 && blocks.length - i <= REACH) {
        this.copies.push({ count: this.hashes.length, state: structuredClone(this.d.get()) });
        this.thin();
      }
    }
  }
}
