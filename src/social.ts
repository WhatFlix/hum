// The fun layer: @usernames with emoji avatars, levels and achievements.
//
// @names live on the chain, so every node agrees who owns which name:
//   claim = a payment of at least NAME_PRICE to the burn address with the memo "@name 🦊"
//   - the first claim of a name in chain order wins; later claims of a taken name are ignored
//   - an address holds one name: claiming a new one releases the old one
//   - re-claiming your own name just changes its avatar
// Burning the coins (nobody can spend them) is what stops people grabbing every name.
// None of this changes what makes a block valid, so it needs no new chain.
import type { Block } from './block.ts';
import type { Chain } from './chain.ts';
import { Follower } from './follow.ts';
import { COIN } from './config.ts';
import { addressFromPublicKey, BURN_ADDRESS } from './crypto.ts';
import { markOf } from './seal.ts';
import { COINBASE, txId, type Tx } from './tx.ts';

export const NAME_PRICE = 1 * COIN;
export const NAME_RE = /^[a-z0-9_]{3,15}$/;
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** Exactly one emoji (flags, skin tones and ZWJ sequences count as one). */
export function isAvatar(s: string): boolean {
  const g = [...graphemes.segment(s)];
  return g.length === 1 && s.length <= 16 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(s);
}

/** Longest motto a miner can strike into the blocks it finds. */
export const MOTTO_MAX = 60;

// Invisible characters that belong to an emoji: the joiner and colour mark inside one, and the letters of the England,
// Scotland and Wales flags. Every other invisible or direction-changing one goes.
const HIDDEN = /((?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])\u200d(?=\p{Extended_Pictographic})|(?<=[\p{Extended_Pictographic}0-9#*])\ufe0f|(?<=\u{1f3f4})\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f})|[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/**
 * Text from a stranger, ready to show: one line, no invisible or direction-changing characters (they could make it read
 * as something else), and no piles of accents (they could cover the lines around it).
 */
export function cleanLine(raw: unknown): string {
  return String(raw ?? '').replace(/\s+/gu, ' ').replace(HIDDEN, '$1').replace(/(\p{M}{2})\p{M}+/gu, '$1').replace(/ +/g, ' ').trim().replace(/^\p{M}+/u, '');
}

/** Cleans up a motto and cuts it to length without splitting an emoji. Other miners' mottoes go through this too. */
export function cleanMotto(raw: unknown): string {
  let out = '';
  for (const { segment } of graphemes.segment(cleanLine(raw))) {
    if (out.length + segment.length > MOTTO_MAX) break;
    out += segment;
  }
  return out.trim();
}

export function claimMemo(name: string, avatar: string): string {
  return `@${name} ${avatar}`;
}

function parseClaim(tx: Tx): { name: string; avatar: string } | null {
  if (tx.from === COINBASE || tx.to !== BURN_ADDRESS || tx.amount < NAME_PRICE) return null;
  const m = /^@([a-z0-9_]{3,15})(?: (.+))?$/.exec(tx.memo);
  if (!m) return null;
  const avatar = m[2] && isAvatar(m[2]) ? m[2] : '🙂';
  return { name: m[1], avatar };
}

export interface NameEntry { name: string; address: string; avatar: string; height: number; txid: string }

/** Names claimed on the chain, kept in step with the tip (see follow.ts). */
export class NameIndex {
  private byName = new Map<string, NameEntry>();
  private byAddress = new Map<string, string>();
  private held = new Map<string, Set<string>>(); // address -> every name it has had
  private readonly chain: Chain;
  private readonly follower: Follower<{ byName: Map<string, NameEntry>; byAddress: Map<string, string>; held: Map<string, Set<string>> }>;

  constructor(chain: Chain) {
    this.chain = chain;
    this.follower = new Follower(chain, {
      fresh: () => ({ byName: new Map(), byAddress: new Map(), held: new Map() }),
      get: () => ({ byName: this.byName, byAddress: this.byAddress, held: this.held }),
      set: (s) => { this.byName = s.byName; this.byAddress = s.byAddress; this.held = s.held; },
      apply: (b) => this.apply(b),
    });
  }

  private sync() {
    this.follower.sync();
  }

  private apply(block: Block) {
    for (const tx of block.txs) {
      const claim = parseClaim(tx);
      if (!claim) continue;
      const owner = addressFromPublicKey(tx.from);
      const taken = this.byName.get(claim.name);
      if (taken && taken.address !== owner) continue;
      const old = this.byAddress.get(owner);
      if (old && old !== claim.name) this.byName.delete(old);
      this.held.set(owner, (this.held.get(owner) ?? new Set()).add(claim.name));
      this.byName.set(claim.name, { name: claim.name, address: owner, avatar: claim.avatar, height: block.height, txid: txId(tx) });
      this.byAddress.set(owner, claim.name);
    }
  }

  all(): NameEntry[] {
    this.sync();
    return [...this.byName.values()].sort((a, b) => a.height - b.height);
  }

  lookup(name: string): NameEntry | undefined {
    this.sync();
    return this.byName.get(name.replace(/^@/, '').toLowerCase());
  }

  nameOf(address: string): NameEntry | undefined {
    this.sync();
    const n = this.byAddress.get(address);
    return n ? this.byName.get(n) : undefined;
  }

  /** Whether this address holds the name, or ever did. */
  had(address: string, name: string): boolean {
    this.sync();
    return !!this.held.get(address)?.has(name);
  }

  /** The newest name claim waiting in the mempool from one of `addresses`: the one that will count. */
  pendingClaim(addresses: Set<string>): { name: string; avatar: string; txid: string } | null {
    let newest: { tx: Tx; name: string; avatar: string } | null = null;
    for (const tx of this.chain.mempool.values()) {
      const c = parseClaim(tx);
      if (c && addresses.has(addressFromPublicKey(tx.from)) && !(newest && newest.tx.nonce > tx.nonce)) newest = { tx, ...c };
    }
    return newest && { name: newest.name, avatar: newest.avatar, txid: txId(newest.tx) };
  }
}

// ---- levels & achievements ------------------------------------------------------------

interface Stats {
  blocks: number; bestStreak: number; nightBlock: boolean; ogBlock: boolean;
  sent: number; paidPeople: number; received: number; balance: number; named: boolean; sealed: boolean;
}

const ACHIEVEMENTS: { id: string; icon: string; title: string; desc: string; done: (s: Stats) => boolean }[] = [
  { id: 'first_block', icon: '⛏️', title: 'First block', desc: 'Mine your first block', done: (s) => s.blocks >= 1 },
  { id: 'og', icon: '🌱', title: 'OG', desc: 'Mine one of the first 100 blocks', done: (s) => s.ogBlock },
  { id: 'streak', icon: '🔥', title: 'On fire', desc: 'Mine 10 blocks in a row', done: (s) => s.bestStreak >= 10 },
  { id: 'party', icon: '🎉', title: 'Block party', desc: 'Mine 100 blocks', done: (s) => s.blocks >= 100 },
  { id: 'night', icon: '🦉', title: 'Night owl', desc: 'Mine a block between midnight and 5 am', done: (s) => s.nightBlock },
  { id: 'thousand', icon: '⚡', title: 'Thousand club', desc: 'Mine 1,000 blocks', done: (s) => s.blocks >= 1000 },
  { id: 'named', icon: '🏷️', title: 'Known', desc: 'Claim your @name', done: (s) => s.named },
  { id: 'first_send', icon: '💸', title: 'First send', desc: 'Send a payment', done: (s) => s.sent >= 1 },
  { id: 'got_paid', icon: '📬', title: 'Got paid', desc: 'Get paid by someone else', done: (s) => s.received >= 1 },
  { id: 'generous', icon: '🎁', title: 'Generous', desc: 'Pay 5 different people', done: (s) => s.paidPeople >= 5 },
  { id: 'sealed', icon: '🔏', title: 'Sealed', desc: 'Seal a file or a message', done: (s) => s.sealed },
  { id: 'hundred', icon: '💯', title: 'Centurion', desc: 'Hold 100 GROAT', done: (s) => s.balance >= 100 * COIN },
  { id: 'whale', icon: '🐋', title: 'Whale', desc: 'Hold 10,000 GROAT', done: (s) => s.balance >= 10_000 * COIN },
  { id: 'ten_k', icon: '🏔️', title: 'Summit', desc: 'Mine 10,000 blocks', done: (s) => s.blocks >= 10_000 },
];

const TITLES: [number, string][] = [[1, 'Spark'], [5, 'Hummer'], [10, 'Buzz'], [20, 'Resonator'], [35, 'Thunder'], [50, 'Legend']];

/** Level n needs 100·(n-1)² XP: quick early levels, slower later. */
const levelFor = (xp: number) => Math.floor(Math.sqrt(xp / 100)) + 1;
const xpFor = (level: number) => 100 * (level - 1) ** 2;

export function profile(chain: Chain, names: NameIndex, addresses: string[], balance: number) {
  const mine = new Set(addresses);
  const s: Stats = { blocks: 0, bestStreak: 0, nightBlock: false, ogBlock: false, sent: 0, paidPeople: 0, received: 0, balance, named: false, sealed: false };
  const paid = new Set<string>();
  let streak = 0;
  // Mining rewards stay in memory for every block, so this walk never reads old blocks back from disk.
  for (let h = 1; h <= chain.height; h++) {
    if (mine.has(chain.minerAt(h))) {
      s.blocks++;
      streak++;
      s.bestStreak = Math.max(s.bestStreak, streak);
      if (h <= 100) s.ogBlock = true;
      if (new Date(chain.timeAt(h) * 1000).getHours() < 5) s.nightBlock = true;
    } else {
      streak = 0;
    }
  }
  // Payments: only the ones touching these addresses, found through the address index.
  const seen = new Set<string>();
  for (const a of mine) for (const loc of chain.addressIndex.get(a) ?? []) {
    if (loc.index === 0) continue;
    const key = `${loc.height}:${loc.index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const tx = chain.txAt(loc.height, loc.index);
    if (!tx) continue;
    const from = addressFromPublicKey(tx.from);
    if (mine.has(from)) {
      s.sent++;
      if (markOf(tx)) s.sealed = true;
      if (!mine.has(tx.to) && tx.to !== BURN_ADDRESS) paid.add(tx.to);
    } else if (mine.has(tx.to)) {
      s.received++;
    }
  }
  s.paidPeople = paid.size;
  const owned = addresses.map((a) => names.nameOf(a)).find(Boolean);
  s.named = !!owned;

  const achievements = ACHIEVEMENTS.map(({ done, ...a }) => ({ ...a, unlocked: done(s) }));
  const xp = s.blocks * 10 + s.sent * 25 + achievements.filter((a) => a.unlocked).length * 100;
  const level = levelFor(xp);
  return {
    name: owned?.name ?? null,
    avatar: owned?.avatar ?? null,
    address: owned?.address ?? addresses[0],
    pendingName: names.pendingClaim(mine),
    namePrice: NAME_PRICE,
    xp, level,
    title: [...TITLES].reverse().find(([l]) => level >= l)![1],
    levelXp: xpFor(level), nextLevelXp: xpFor(level + 1),
    achievements,
    stats: { blocks: s.blocks, bestStreak: s.bestStreak, sent: s.sent, received: s.received },
  };
}
