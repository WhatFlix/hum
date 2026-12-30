// The chain watch: notices what an attack on a small proof-of-work chain looks like, and says so.
//
// Nothing can stop someone with more mining power than everyone else from rewriting the last few minutes. What a node
// can do is notice at once, tell its owner which payments were taken back, and make the till wait longer. So it keeps:
//   - every switch to another branch that undid blocks of ours, and the payments that didn't survive it;
//   - who mined the last hour, because whoever mines more than half of the blocks could do the rewriting;
//   - which peers still run a version that will be left behind at the next upgrade;
//   - whether the other nodes we hear from have the same chain, and whether there's more than one to ask;
//   - blocks that come far slower than they should.
// A switch that undoes half an hour or more raises the alarm: the node follows it like any other (refusing would split it
// from everyone else for good), but the till says "Paid" to nobody and the wallet pays nobody until a person has looked.
import type { Chain, Reorg } from './chain.ts';
import { TARGET_BLOCK_TIME } from './config.ts';
import { readJsonSafe, writeFileAtomic } from './safefile.ts';
import { addressFromPublicKey } from './crypto.ts';
import { txId } from './tx.ts';

const DAY_MS = 24 * 3_600_000;
/** Blocks looked at to see who is mining (about an hour). */
export const MINER_WINDOW = 720;
/** Two miners finding a block at once undoes a block or two all the time. From this depth it's worth a look. */
export const NOTABLE_DEPTH = 6;
/**
 * Undoing this many blocks (half an hour), at once or in several goes within a day, raises the alarm. Honest forks are a
 * block or two, and a router restarting or a PC losing its Wi-Fi costs minutes, so it stays silent for those. And it's the
 * longest wait we ever recommend (confirmationsFor in perks.ts): beyond it, payments everybody took for settled are undone.
 */
export const DEEP_SWITCH = 360;
/** No block for this long, or most of the last 20 taking longer than SLOW_GAP: with 5-second blocks, chance alone never does that. */
const QUIET = 120;
const SLOW_GAP = 20;

/** `from`: who paid (not in notes from before 1.6). */
export interface ReversedPayment { txid: string; from?: string; to: string; amount: number; memo: string; height: number }
export interface ReorgNote { at: number; fork: number; depth: number; reversed: ReversedPayment[] }
/** Raised by a deep switch, until a person says they have looked. A new `id` each time it gets worse. */
export interface Alarm { id: string; at: number; fork: number; undone: number; toYou: number; fromYou?: number }
/** What the P2P side adds: how many independent nodes we hear from, and those with another chain (see P2P.agreement). */
export interface Others { sources: number; splits: { address: string; fork: number; height: number; heavier: boolean }[]; catchingUp?: boolean }
/** `act`: the page offers a button with it (see P2P.reconsider). */
export interface Warning { level: 'alert' | 'warn' | 'info'; title: string; text: string; act?: 'switch' }

export class Watch {
  private readonly chain: Chain;
  private notes: ReorgNote[] = [];
  /** Called for each switch worth telling the owner about. */
  onNotable: (n: ReorgNote) => void = () => {};
  /** Set while the till and outgoing payments are stopped. */
  alarm: Alarm | null = null;
  /** Is this address one of ours? */
  private readonly mine: (address: string) => boolean;
  /** A switch that has begun, and the last block it removes: still here at the next start if the power went half-way. */
  private switching: { note: ReorgNote; tip: string } | null = null;
  /** When a person last said they had looked: switches before then don't count towards the next alarm. */
  private looked = 0;
  /** When this node first ran, if it started without the chain: a newcomer had better check what it was given. */
  private joined = 0;
  private readonly file: string | null;

  /** `file`: where the alarm and the last day's switches are kept, so that a restart doesn't silence them. */
  constructor(chain: Chain, file: string | null = null, mine: (address: string) => boolean = () => false) {
    this.chain = chain;
    this.file = file;
    this.mine = mine;
    if (file) {
      const { value: v } = readJsonSafe<any>(file, {});
      if (Array.isArray(v?.notes)) this.notes = v.notes.filter((n: any) => Number.isFinite(n?.at) && Number.isFinite(n.depth) && Array.isArray(n.reversed));
      if (typeof v?.alarm?.id === 'string') this.alarm = v.alarm;
      this.looked = Number(v?.looked) || 0;
      this.joined = Number(v?.joined) || (chain.joiningUntil ? Date.now() : 0);
      if (this.joined && !v?.joined) this.save();
      const begun = v?.switching;
      // The old chain is still there if the switch hadn't really started, or was put back.
      if (Array.isArray(begun?.note?.reversed) && !chain.heightOf.has(begun.tip)) this.add(begun.note);
    }
    chain.onReorg = (r) => this.record(r);
    chain.onSwitching = (r) => {
      if (!r && !this.switching) return;
      this.switching = r && notable(r) ? { note: this.noteOf(r, Date.now()), tip: r.tip } : null;
      if (!r || this.switching) this.save();
    };
  }

  private noteOf(r: Reorg, at: number): ReorgNote {
    // At most 200 are kept, those to ourselves first, and then our own.
    const all = r.reversed.map(({ tx, height }) => ({ txid: txId(tx), from: addressFromPublicKey(tx.from), to: tx.to, amount: tx.amount, memo: tx.memo, height }));
    const rank = (p: ReversedPayment) => ['you', 'yours', null].indexOf(whose(p, this.mine));
    return { at, fork: r.fork, depth: r.depth, reversed: all.sort((x, y) => rank(x) - rank(y)).slice(0, 200) };
  }

  record(r: Reorg, at = Date.now()) {
    this.add(this.noteOf(r, at));
  }

  private add(note: ReorgNote) {
    const { at } = note;
    const begun = this.switching;
    this.switching = null;
    this.notes.push(note);
    // Ordinary little forks go first, or a run of them would make us forget the deep ones.
    if (this.notes.length > 200) this.notes.splice(Math.max(0, this.notes.findIndex((n) => n.depth < NOTABLE_DEPTH && !n.reversed.length)), 1);
    if (!notable(note)) {
      if (begun) this.save();
      return;
    }
    const lately = this.notes.filter((n) => n.at > Math.max(at - DAY_MS, this.looked) && n.depth >= NOTABLE_DEPTH);
    const undone = lately.reduce((s, n) => s + n.depth, 0);
    if (undone >= DEEP_SWITCH && note.depth >= NOTABLE_DEPTH) {
      const all = lately.flatMap((n) => n.reversed).map((p) => whose(p, this.mine)), fromYou = all.filter((w) => w === 'yours').length;
      this.alarm = { id: `${at}-${note.fork}-${undone}`, at, undone, fork: Math.min(...lately.map((n) => n.fork)),
        toYou: all.filter((w) => w === 'you').length, ...(fromYou ? { fromYou } : {}) };
    }
    this.save();
    this.onNotable(note);
  }

  /** Somebody looked at alarm `id`. False if it has got worse since they saw it, or there's none. */
  look(id: unknown, at = Date.now()): boolean {
    if (!this.alarm || this.alarm.id !== id) return false;
    this.alarm = null;
    this.looked = at;
    this.save();
    return true;
  }

  private save() {
    if (!this.file) return;
    try {
      writeFileAtomic(this.file, JSON.stringify({ alarm: this.alarm, ...(this.switching ? { switching: this.switching } : {}), looked: this.looked, joined: this.joined, notes: this.recent().reverse() }), { backup: true });
    } catch (e: any) { console.error(`Could not save the chain watch: ${e?.message ?? e}`); }
  }

  /**
   * A plain word about blocks that are far slower than normal, or null. `ahead`: seconds our clock runs fast.
   * `catchingUp`: blocks are still being downloaded (see P2P.catchingUp; the heights peers claim prove nothing).
   */
  slow(peers: { connected: boolean }[], now = Date.now(), ahead = 0, catchingUp = false): Warning | null {
    const { chain } = this;
    // With nobody to hear from, or still downloading, old blocks say nothing about the network.
    if (chain.height < 40 || catchingUp || !peers.some((p) => p.connected)) return null;
    const quiet = Math.round(now / 1000 - ahead - chain.tip.header.time);
    let late = 0;
    for (let h = chain.height; h > chain.height - 20; h--) if (chain.timeAt(h) - chain.timeAt(h - 1) > SLOW_GAP) late++;
    if (quiet < QUIET && late <= 10) return null;
    return { level: 'warn', title: quiet >= QUIET ? `Blocks are slow: the last one came ${span(quiet)} ago` : 'Blocks are slow right now',
      text: 'This usually happens when a big miner leaves, or when few people are mining. Your coins are safe, and waiting payments will go through. It gets back to normal by itself, sooner if more people mine.' };
  }

  /** A block to compare with a friend's: the same on every PC that has the same chain. */
  compareAt(): { height: number; code: string } | null {
    const height = Math.floor((this.chain.height - 20) / 100) * 100;
    return height > 0 ? { height, code: this.chain.blocks[height].hash.slice(0, 12).replace(/(.{4})(?=.)/g, '$1 ') } : null;
  }

  private otherNodes(o: Others, now: number): Warning[] {
    const c = this.compareAt();
    if (!c || this.chain.joiningUntil) return []; // up to the last checkpoint, nobody can fool us
    const how = `Phone a friend and compare: at block ${c.height.toLocaleString('en')} your code is ${c.code}. Theirs is on their Network tab.`;
    const out: Warning[] = [];
    const splits = o.splits.filter((s) => s.fork >= this.chain.lastCheckpoint);
    if (splits.length) {
      const fork = Math.min(...splits.map((s) => s.fork));
      const more = splits.filter((s) => s.heavier), stuck = more.some((s) => this.chain.reorgRefusal(s.fork));
      out.push({ level: 'warn', title: `${count(splits.length, 'other computer')} ${splits.length === 1 ? 'has' : 'have'} a different chain from yours`, ...(stuck ? { act: 'switch' as const } : {}),
        text: `They agree with yours up to block ${fork.toLocaleString('en')}. Real mining went into both, but only one will last, so don't trust payments after that block yet. ${how}${
          stuck ? ' Theirs has more mining work, but it split off so long ago that your node will not switch by itself. If several friends have a different code from yours, press the button. Nothing is deleted: your coins and keys stay where they are, and your old chain is kept.'
            : more.length ? ' Theirs has more mining work, so your node will switch to it by itself.' : ''}` });
    }
    if (o.sources === 1) {
      const fresh = this.joined && now - this.joined < 2 * DAY_MS;
      out.push({ level: fresh ? 'warn' : 'info', title: 'Only one source to check with',
        text: `Everything your node hears about new blocks comes from one place. If that one were lying, your node could not tell. Link a second friend's PC when you can. ${how}` });
    }
    return out;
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

  /** `mine`: this wallet's addresses. `peers`: what p2p.list() says. `who`: how to call an address. */
  report(mine: Set<string>, peers: { connected: boolean; ready: boolean | null }[], now = Date.now(), more: { others?: Others; clockAhead?: number; who?: (address: string) => string } = {}) {
    // A payment that made it into the chain after all, or waits to, wasn't taken back.
    const gone = (p: ReversedPayment) => !this.chain.txIndex.has(p.txid) && !this.chain.mempool.has(p.txid);
    const recent = this.recent(now).map((n) => ({ ...n, reversed: n.reversed.filter(gone) }));
    const miners = this.miners();
    const blocksToUpgrade = Math.max(0, this.chain.upgradeHeight - this.chain.height - 1);
    const connected = peers.filter((p) => p.connected);
    const behind = connected.filter((p) => p.ready === false).length;
    const warnings: Warning[] = [];
    if (this.alarm) warnings.push({ level: 'alert', title: 'The till and your payments are stopped', text: ALARM_TEXT });
    const taken = recent.flatMap((n) => n.reversed);
    const { who = (a) => `${a.slice(0, 11)}…${a.slice(-6)}` } = more, of = (p: ReversedPayment) => whose(p, (a) => mine.has(a));
    const toYou = taken.filter((p) => of(p) === 'you'), yours = taken.filter((p) => of(p) === 'yours');
    if (toYou.length) {
      warnings.push({ level: 'alert', title: `${count(toYou.length, 'payment')} to you ${toYou.length === 1 ? 'was' : 'were'} taken back`,
        text: 'The network switched to another branch of the chain in which it was never made. This is what paying twice with the same coins looks like. Check with the payer before handing anything over.' });
    }
    if (yours.length) {
      const to = [...new Set(yours.map((p) => who(p.to)))], some = to.slice(0, 3).join(', ') + (to.length > 3 ? ` and ${to.length - 3} more` : '');
      warnings.push({ level: 'alert', title: `${count(yours.length, 'payment')} you made ${yours.length === 1 ? 'was' : 'were'} undone`,
        text: `To ${some}. The network switched to another branch of the chain without ${yours.length === 1 ? 'it, so it has' : 'them, so they have'} not arrived. Ask the person you paid before you pay again.` });
    }
    if (taken.length && !toYou.length && !yours.length) {
      warnings.push({ level: 'warn', title: `${count(taken.length, 'payment')} between other people ${taken.length === 1 ? 'was' : 'were'} taken back`, text: 'None of them were yours. Wait for more blocks than usual before trusting a big payment.' });
    }
    const deep = this.deepest(now);
    if (deep >= NOTABLE_DEPTH) {
      warnings.push({ level: 'warn', title: `${deep} blocks were replaced at once in the last day`, text: 'Usually part of the network was cut off for a while and came back. It can also be someone with a lot of mining power rewriting the chain. The till now waits for more blocks.' });
    }
    if (more.others) warnings.push(...this.otherNodes(more.others, now));
    const slow = this.slow(peers, now, more.clockAhead, more.others?.catchingUp);
    if (slow) warnings.push(slow);
    if (this.chain.height >= 100 && miners[0]?.part > 0.5) {
      const you = mine.has(miners[0].address);
      warnings.push({ level: 'info', title: `${you ? 'You' : 'One address'} mined ${Math.round(miners[0].part * 100)}% of the last hour`,
        text: `Whoever mines more than half of the blocks could rewrite recent ones, take payments back and leave payments out. ${you ? 'More people mining would make Groat safer.' : 'Wait for more blocks before trusting a big payment.'}` });
    }
    if (!connected.length) warnings.push({ level: 'info', title: 'No other node connected', text: 'Your node has nobody to compare its chain with. If someone else mines meanwhile, the longer chain wins when you reconnect.' });
    if (behind && blocksToUpgrade > 0) {
      warnings.push({ level: 'warn', title: `${count(behind, 'connected node')} ${behind === 1 ? 'needs' : 'need'} a newer Groat`, text: `The rules change at block ${this.chain.upgradeHeight.toLocaleString('en')}. Nodes that haven't been updated by then are left behind.` });
    }
    return {
      upgrade: { height: this.chain.upgradeHeight, blocksLeft: blocksToUpgrade, secondsLeft: blocksToUpgrade * TARGET_BLOCK_TIME, behind },
      reorgs: recent.slice(0, 20).map((n) => ({ ...n, reversed: n.reversed.map((p) => ({ ...p, you: of(p) === 'you', ...(of(p) === 'yours' ? { yours: true } : {}) })) })),
      deepest: deep,
      minerWindow: Math.min(MINER_WINDOW, this.chain.height),
      miners: miners.slice(0, 8).map((m) => ({ ...m, you: mine.has(m.address) })),
      warnings,
      alarm: this.alarm,
      compare: this.compareAt(),
    };
  }
}

export const ALARM_TEXT = 'The network replaced half an hour or more of its newest blocks with different ones, and your node followed. It can be harmless: part of the network was cut off and came back. It can also be somebody with a lot of mining power taking payments back. Check your recent payments and talk to the others, by phone or in person, before you carry on.';

/** Whether a payment was to this wallet, or made by it (also to one of its own addresses), or between other people. */
const whose = (p: ReversedPayment, mine: (address: string) => boolean) => (p.from && mine(p.from) ? 'yours' : mine(p.to) ? 'you' : null);
const notable = (r: { depth: number; reversed: unknown[] }) => r.depth >= NOTABLE_DEPTH || r.reversed.length > 0;
const span = (s: number) => (s < 5_400 ? `${Math.round(s / 60)} minutes` : `${Math.round(s / 3_600)} hours`);
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
