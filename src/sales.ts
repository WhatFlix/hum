// What the Shop tab counts as a sale, and finding the recent ones.
import type { Chain } from './chain.ts';
import { addressFromPublicKey } from './crypto.ts';
import { isPerkMemo } from './perks.ts';
import { COINBASE, type Tx } from './tx.ts';

/** A payment to the shop by someone else: not a mining reward, a perk note or its own money moving. */
export function isSale(tx: Tx, shop: string): boolean {
  return tx.to === shop && tx.from !== COINBASE && !isPerkMemo(tx.memo) && addressFromPublicKey(tx.from) !== shop;
}

/** The shop's newest 30 sales, and the number and total of those since `since` (seconds). Looks at its last 5,000 payments. */
export function recentSales(chain: Chain, shop: string, since: number): { total: number; count: number; newest: { tx: Tx; height: number }[] } {
  const newest: { tx: Tx; height: number }[] = [];
  let total = 0, count = 0;
  const locs = chain.addressIndex.get(shop) ?? [];
  for (let i = locs.length - 1, scanned = 0; i >= 0 && scanned < 5000; i--) {
    const { height, index } = locs[i];
    if (!index) continue; // rewards aren't sales: don't read them back, or count them towards the limit
    scanned++;
    const tx = chain.txAt(height, index);
    if (!tx || !isSale(tx, shop)) continue;
    const time = chain.blocks[height].header.time;
    if (time >= since) { total += tx.amount; count++; }
    if (newest.length < 30) newest.push({ tx, height });
    else if (time < since) break;
  }
  return { total, count, newest };
}
