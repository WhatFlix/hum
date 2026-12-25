// Keeps something worked out from the whole chain (names, perks) in step with its tip. After a fork it goes back to a
// saved copy from just before the split and carries on from there, instead of reading the whole chain again.
import type { Block } from './block.ts';
import type { Chain } from './chain.ts';

const EVERY = 500; // blocks between saved copies (recent blocks' payments are still in memory, so replaying them is quick)
const REACH = 30_000; // how far back copies are made: further than a node ever undoes (see MAX_REORG_DEPTH)

export class Follower<S> {
  /** How many blocks have been worked in, and the last one's hash. */
  private count = 0;
  private last = '';
  private copies: { count: number; last: string; state: S }[] = [];
  private readonly chain: Chain;
  private readonly d: { fresh: () => S; get: () => S; set: (s: S) => void; apply: (b: Block) => void };

  constructor(chain: Chain, d: Follower<S>['d']) {
    this.chain = chain;
    this.d = d;
  }

  /** Keeps only a handful of copies, further apart the older they are: together they could fill the memory. */
  private thin() {
    const now = this.count;
    // Every 500 blocks for the last 1,000, every 2,500 for 7,500, every 10,000 for 30,000: so one is always at least 20,000 old.
    this.copies = this.copies.filter(({ count }) => {
      const age = now - count;
      return age <= 1_000 || (age <= 7_500 && count % 2_500 === 0) || (age <= 30_000 && count % 10_000 === 0);
    });
  }

  sync() {
    const { blocks } = this.chain;
    if (this.count && blocks[this.count - 1]?.hash !== this.last) {
      // Blocks are linked by hash, so a copy whose last block is still in the chain is right about all of it.
      while (this.copies.length && blocks[this.copies.at(-1)!.count - 1]?.hash !== this.copies.at(-1)!.last) this.copies.pop();
      const back = this.copies.at(-1);
      this.d.set(back ? structuredClone(back.state) : this.d.fresh());
      this.count = back?.count ?? 0;
      this.last = back?.last ?? '';
    }
    try {
      for (let i = this.count; i < blocks.length; i++) {
        if (this.chain.txCountAt(i) > 1) this.d.apply(blocks[i]); // a mining reward alone changes nothing here
        this.count = i + 1;
        if (this.count % EVERY === 0 && blocks.length - i <= REACH) {
          this.copies.push({ count: this.count, last: blocks[i].hash, state: structuredClone(this.d.get()) });
          this.thin();
        }
      }
    } finally { // also if a block couldn't be read just now: it carries on from there next time
      if (this.count) this.last = blocks[this.count - 1].hash;
    }
  }
}
