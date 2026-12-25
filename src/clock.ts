// Waiting, as a rule of the chain. Used by the protection of accounts (safe.ts) and by pots (pots.ts).
import { TARGET_BLOCK_TIME } from './config.ts';

/** When something happened: in which block, and that block's time. */
export interface Moment { height: number; time: number }
/** The block a step would be in. `work(h)`: all the mining work in the chain up to block h (h is below `height`). */
export interface Now extends Moment { work(h: number): bigint }

/** What counts as the usual amount of work per block: the average over this many blocks (a day) before the wait began. */
export const USUAL_OVER = 17_280;
/** A wait needs at least this part of the work the network would usually do in that time. */
const WORK_PART = 4n;

/**
 * A wait is over when all three have happened since `from`:
 *   1. the time has passed, by the blocks' own clocks;
 *   2. at least half the blocks that belong to it were mined;
 *   3. at least a quarter of the usual mining work went into them.
 * The clock alone isn't enough: after a night without mining, somebody can date a block to the evening before. Nor is
 * counting blocks: spread over that night they'd get easier and easier, and take minutes. Work can't be made up. The
 * other side of it: if most of the mining power leaves, waits take longer than they say. They never get shorter.
 */
export function waited(from: Moment, now: Now, seconds: number): boolean {
  if (now.time - from.time < seconds) return false;
  const blocks = Math.floor(seconds / (2 * TARGET_BLOCK_TIME));
  return now.height - from.height >= blocks && workSince(from, now) >= workNeeded(from, now, seconds);
}

/** Work in the blocks from the one it began in. */
const workSince = (from: Moment, now: Now) => (now.height > from.height ? now.work(now.height - 1) - now.work(from.height - 1) : 0n);

function workNeeded(from: Moment, now: Now, seconds: number): bigint {
  const last = from.height - 1;
  const first = Math.max(0, last - USUAL_OVER);
  if (last <= first) return 0n;
  return ((now.work(last) - now.work(first)) * BigInt(Math.floor(seconds / TARGET_BLOCK_TIME))) / (BigInt(last - first) * WORK_PART);
}

/** About how many seconds are left, for showing. 0 once it's over. */
export function waitLeft(from: Moment, now: Now, seconds: number): number {
  if (waited(from, now, seconds)) return 0;
  const byClock = seconds - (now.time - from.time);
  const byBlocks = (Math.floor(seconds / (2 * TARGET_BLOCK_TIME)) - (now.height - from.height)) * TARGET_BLOCK_TIME;
  const need = workNeeded(from, now, seconds), done = workSince(from, now);
  const perBlock = now.height > 1 ? now.work(now.height - 1) - now.work(now.height - 2) : 1n;
  const byWork = need > done ? Number((need - done) / (perBlock || 1n) + 1n) * TARGET_BLOCK_TIME : 0;
  return Math.max(1, byClock, byBlocks, byWork);
}
