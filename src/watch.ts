// The chain watch: notices what an attack on a small proof-of-work chain looks like, and says so.
//
// Nothing can stop someone with more mining power than everyone else from rewriting the last few minutes. What a node
// can do is notice at once, tell its owner which payments were taken back, and make the till wait longer. So it keeps:
//   - every switch to another branch that undid blocks of ours, and the payments that didn't survive it;
//   - who mined the last hour, because whoever mines more than half of the blocks could do the rewriting;
//   - which peers still run a version that will be left behind at the next upgrade.
import type { Chain, Reorg } from './chain.ts';
import { TARGET_BLOCK_TIME } from './config.ts';
import { txId, type Tx } from './tx.ts';

const DAY_MS = 24 * 3_600_000;
/** Blocks looked at to see who is mining (about an hour). */
export const MINER_WINDOW = 720;
/** Two miners finding a block at once undoes a block or two all the time. From this depth it's worth a look. */
export const NOTABLE_DEPTH = 6;

export interface ReversedPayment { txid: string; to: string; amount: number; memo: string; height: number }
export interface ReorgNote { at: number; fork: number; depth: number; reversed: ReversedPayment[] }
export interface Warning { level: 'alert' | 'warn' | 'info'; title: string; text: string }

export class Watch {
  private readonly chain: Chain;
  private notes: ReorgNote[] = [];
  /** Called for each switch worth telling the owner about. */
  onNotable: (n: ReorgNote) => void = () => {};

  constructor(chain: Chain) {
    this.chain = chain;
    chain.onReorg = (r) => this.record(r);
  }

  record(r: Reorg, at = Date.now()) {
    const view = ({ tx, height }: { tx: Tx; height: number }) => ({ txid: txId(tx), to: tx.to, amount: tx.amount, memo: tx.memo, height });
    const note: ReorgNote = { at, fork: r.fork, depth: r.depth, reversed: r.reversed.slice(0, 200).map(view) };
    this.notes.push(note);
    if (this.notes.length > 200) this.notes.shift();
    if (note.depth >= NOTABLE_DEPTH || note.reversed.length) this.onNotable(note);
  }

  /** Switches in the last day, newest first. */
  recent(now = Date.now()): ReorgNote[] {
    return this.notes.filter((n) => now - n.at < DAY_MS).reverse();
  }

  deepest(now = Date.now()): number {
    return this.recent(now).reduce((m, n) => Math.max(m, n.depth), 0);
  }

  /** Who mined the last hour, biggest first. One person can use several addresses, so this can only understate. */
  miners(): { address: string; blocks: number; part: number }[] {
    const count = new Map<string, number>();
    const from = Math.max(1, this.chain.height - MINER_WINDOW + 1);
    for (let h = from; h <= this.chain.height; h++) {
      const a = this.chain.coinbaseAt(h).to;
      count.set(a, (count.get(a) ?? 0) + 1);
    }
    const n = this.chain.height - from + 1;
    return [...count].map(([address, blocks]) => ({ address, blocks, part: blocks / n })).sort((a, b) => b.blocks - a.blocks);
  }

  /** `mine`: this wallet's addresses. `peers`: what p2p.list() says. */
  report(mine: Set<string>, peers: { connected: boolean; ready: boolean | null }[], now = Date.now()) {
    const recent = this.recent(now);
    const miners = this.miners();
    const blocksToUpgrade = Math.max(0, this.chain.upgradeHeight - this.chain.height - 1);
    const connected = peers.filter((p) => p.connected);
    const behind = connected.filter((p) => p.ready === false).length;
    const warnings: Warning[] = [];
    const taken = recent.flatMap((n) => n.reversed);
    const toYou = taken.filter((p) => mine.has(p.to));
    if (toYou.length) {
      warnings.push({ level: 'alert', title: `${count(toYou.length, 'payment')} to you ${toYou.length === 1 ? 'was' : 'were'} taken back`,
        text: 'The network switched to another branch of the chain in which it was never made. This is what paying twice with the same coins looks like. Check with the payer before handing anything over.' });
    } else if (taken.length) {
      warnings.push({ level: 'warn', title: `${count(taken.length, 'payment')} between other people ${taken.length === 1 ? 'was' : 'were'} taken back`, text: 'None of them were yours. Wait for more blocks than usual before trusting a big payment.' });
    }
    const deep = this.deepest(now);
    if (deep >= NOTABLE_DEPTH) {
      warnings.push({ level: 'warn', title: `${deep} blocks were replaced at once in the last day`, text: 'Usually part of the network was cut off for a while and came back. It can also be someone with a lot of mining power rewriting the chain. The till now waits for more blocks.' });
    }
    if (this.chain.height >= 100 && miners[0]?.part > 0.5) {
      const you = mine.has(miners[0].address);
      warnings.push({ level: 'info', title: `${you ? 'You' : 'One address'} mined ${Math.round(miners[0].part * 100)}% of the last hour`,
        text: `Whoever mines more than half of the blocks could rewrite recent ones. ${you ? 'More people mining would make Groat safer.' : 'Wait for more blocks before trusting a big payment.'}` });
    }
    if (!connected.length) warnings.push({ level: 'info', title: 'No other node connected', text: 'Your node has nobody to compare its chain with. If someone else mines meanwhile, the longer chain wins when you reconnect.' });
    if (behind && blocksToUpgrade > 0) {
      warnings.push({ level: 'warn', title: `${count(behind, 'connected node')} ${behind === 1 ? 'needs' : 'need'} a newer Groat`, text: `The rules change at block ${this.chain.upgradeHeight.toLocaleString('en')}. Nodes that haven't been updated by then are left behind.` });
    }
    return {
      upgrade: { height: this.chain.upgradeHeight, blocksLeft: blocksToUpgrade, secondsLeft: blocksToUpgrade * TARGET_BLOCK_TIME, behind },
      reorgs: recent.slice(0, 20).map((n) => ({ ...n, reversed: n.reversed.map((p) => ({ ...p, you: mine.has(p.to) })) })),
      deepest: deep,
      minerWindow: Math.min(MINER_WINDOW, this.chain.height),
      miners: miners.slice(0, 8).map((m) => ({ ...m, you: mine.has(m.address) })),
      warnings,
    };
  }
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
