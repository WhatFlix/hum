// Waiting, as a rule of the chain. Used by the protection of accounts (safe.ts) and by pots (pots.ts).
import { TARGET_BLOCK_TIME } from './config.ts';

/** When something happened: in which block, and that block's time. */
export interface Moment { height: number; time: number }
/**
 * The block a step would be in. `clock()`: the middle one of the 11 blocks' times before it. `work(h)`: all the mining
 * work in the chain up to block h (h is below `height`).
 */
export interface Now extends Moment { clock(): number; work(h: number): bigint }

/**
 * What counts as the usual work per block: the highest of the averages over the ten minutes, hour and day of blocks before
 * the wait began. The day alone would lag behind a network that is growing fast, and somebody could bring the short ones
 * down by mining easy blocks first.
 */
const USUAL_OVER = [120, 720, 17_280];
/** A wait needs at least this part of the work the network would usually do in that time. */
const WORK_PART = 4n;

/**
 * A wait is over when all three have happened since `from`:
 *   1. the time has passed, by the middle one of the last 11 blocks' times (it runs about half a minute behind);
 *   2. at least half the blocks that belong to it were mined;
 *   3. at least a quarter of the usual mining work went into them.
 * The clock alone isn't enough: after a night without mining, somebody can date a block to the evening before. Nor is
 * counting blocks: spread over that night they'd get easier and easier, and take minutes. Work can't be made up. The
 * other side of it: if most of the mining power leaves, waits take longer than they say. They can end at most two
 * minutes early, if a miner dates a block as far ahead as nodes accept (MAX_FUTURE_DRIFT). For a day that's nothing, but
 * waits of minutes are only for trying things: a real chain shouldn't allow them.
 */
export function waited(from: Moment, now: Now, seconds: number): boolean {
  if (now.clock() - from.time < seconds) return false;
  const blocks = Math.floor(seconds / (2 * TARGET_BLOCK_TIME));
  return now.height - from.height >= blocks && workSince(from, now) >= workNeeded(from, now, seconds);
}

/** Work in the blocks from the one it began in. */
const workSince = (from: Moment, now: Now) => (now.height > from.height ? now.work(now.height - 1) - now.work(from.height - 1) : 0n);

function workNeeded(from: Moment, now: Now, seconds: number): bigint {
  const last = from.height - 1;
  const blocks = BigInt(Math.floor(seconds / TARGET_BLOCK_TIME));
  let most = 0n;
  for (const n of USUAL_OVER) {
    const first = Math.max(0, last - n);
    if (last <= first) break;
    const need = ((now.work(last) - now.work(first)) * blocks) / (BigInt(last - first) * WORK_PART);
    if (need > most) most = need;
  }
  return most;
}

/** About how many seconds are left, for showing. 0 once it's over. */
export function waitLeft(from: Moment, now: Now, seconds: number): number {
  if (waited(from, now, seconds)) return 0;
  const byClock = seconds - (now.clock() - from.time);
  const byBlocks = (Math.floor(seconds / (2 * TARGET_BLOCK_TIME)) - (now.height - from.height)) * TARGET_BLOCK_TIME;
  const need = workNeeded(from, now, seconds), done = workSince(from, now);
  const perBlock = now.height > 1 ? now.work(now.height - 1) - now.work(now.height - 2) : 1n;
  const byWork = need > done ? Number((need - done) / (perBlock || 1n) + 1n) * TARGET_BLOCK_TIME : 0;
  return Math.max(1, byClock, byBlocks, byWork);
}
