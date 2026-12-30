// Who the owner has dealt with before: to notice a first payment, an address made to look like one they know, or an
// @name that has moved to somebody else, and to hide messages from strangers. Only for warnings: no chain rule.
// What counts is what the owner did: whom they paid, and best of all what they confirmed on this PC's screen. Who holds
// a name, who paid them and who was on the chain first is up to strangers: that can raise a warning, but never end one.
import type { Chain } from './chain.ts';
import { ADDRESS_PREFIX, MAX_REORG_DEPTH } from './config.ts';
import { addressFromPublicKey, BURN_ADDRESS, isValidAddress } from './crypto.ts';
import { PAYOUT_MEMO } from './pool.ts';
import { readJsonSafe, writeFileAtomic } from './safefile.ts';
import { NAME_RE, NameIndex } from './social.ts';

/**
 * Whether two different addresses could be taken for each other: people compare the start and the end, or only one of
 * them. By chance that's about one pair in 500,000; made on purpose it's cheap.
 */
export function looksLike(a: string, b: string): boolean {
  if (a === b) return false;
  let start = 0, end = 0;
  while (start < 6 && a[ADDRESS_PREFIX.length + start] === b[ADDRESS_PREFIX.length + start]) start++;
  while (end < 6 && a.at(-1 - end) === b.at(-1 - end)) end++;
  return start + end >= 6 || start >= 5 || end >= 5;
}

/** Whether any two of these addresses could be taken for each other. */
export const anyAlike = (list: string[]) => list.some((a) => list.some((b) => looksLike(a, b)));

/** Letters that are hard to tell apart become the same one, and doubled ones single. */
const plain = (s: string) => s.replace(/[0134567qi9]/g, (c) => ({ 0: 'o', 1: 'l', 3: 'e', 4: 'a', 5: 's', 6: 'g', 7: 't', 9: 'g', q: 'g', i: 'l' })[c]!)
  .replace(/rn/g, 'm').replace(/vv/g, 'w').replace(/(.)\1+/g, '$1');
// Not steam, whelp or badminton: a warning on ordinary names teaches people to ignore it.
const LONG = new RegExp(['groat', 'support', 'official', 'security', 'wallet', 'refund'].map(plain).join('|'));
const SHORT = /(?<!s)team|(?<!w)help|(?<!b)admln|update|^staf$/, SPLIT = /^(team|help|admln|update|staf)s?$/;

/** Whether an @name could pass for somebody official, also when written like gr0at_supp0rt, admln or h_e_l_p. */
export function soundsOfficial(name: string): boolean {
  const parts = name.toLowerCase().split('_').filter(Boolean);
  // A short word counts inside one part, or as exactly some whole parts: te_am does, scott_eames doesn't.
  return LONG.test(plain(parts.join(''))) || parts.some((p, i) => SHORT.test(plain(p)) || parts.some((_, j) => j > i && SPLIT.test(plain(parts.slice(i, j + 1).join('')))));
}

/** Where in the chain something is, as one number that grows. */
const placeOf = (height: number, index: number) => height * 65_536 + index;

export class Payees {
  private readonly chain: Chain;
  private readonly own: () => string[];
  private readonly file: string;
  private readonly names: NameIndex;
  private readonly paid = new Map<string, number>(); // address -> place of its first payment (see placeOf). Never shrinks: one that was undone was still the owner's own
  private readonly payers = new Set<string>(); // addresses that have paid the owner
  private readonly looked = new Set<string>(); // own addresses whose payments up to `last` are in the lists here
  private readonly saved: Map<string, string>; // @name -> the address the owner last confirmed for it here
  private last = { hash: '', height: 0, below: '' as string | undefined }; // `below`: the block MAX_REORG_DEPTH under it
  private sent = 0;

  constructor(chain: Chain, own: () => string[], file: string, names = new NameIndex(chain)) {
    this.chain = chain;
    this.own = own;
    this.file = file;
    this.names = names;
    const { value } = readJsonSafe<unknown>(file, {});
    this.saved = new Map(Object.entries(value && typeof value === 'object' ? value : {}).filter(([n, a]) => NAME_RE.test(n) && typeof a === 'string' && isValidAddress(a)));
  }

  private sync() {
    const { hash } = this.chain.tip, height = this.chain.height;
    const own = this.own(), last = this.last;
    if (hash === last.hash && own.every((a) => this.looked.has(a))) return;
    // Only the blocks since last time, unless some of those were replaced: then a day more. All of them after a deeper switch.
    const { blocks } = this.chain, deep = last.height - MAX_REORG_DEPTH;
    const from = blocks[last.height]?.hash === last.hash ? last.height : blocks[deep]?.hash === last.below ? deep : 0;
    for (const a of own) {
      const locs = this.chain.addressIndex.get(a) ?? [];
      for (let i = locs.length - 1; i >= 0; i--) {
        const loc = locs.at(i)!;
        if (this.looked.has(a) && loc.height <= from) break;
        const tx = loc.index ? this.chain.txAt(loc.height, loc.index) : undefined;
        if (!tx) continue;
        const payer = addressFromPublicKey(tx.from);
        if (payer !== a) { this.payers.add(payer); continue; }
        // The pool pays any phone that mines here by itself: that doesn't make its owner somebody you know.
        if (tx.memo === PAYOUT_MEMO || tx.to === BURN_ADDRESS) continue;
        this.note(tx.to, placeOf(loc.height, loc.index));
      }
      this.looked.add(a);
    }
    this.last = { hash, height, below: blocks[height - MAX_REORG_DEPTH]?.hash };
  }

  private note(to: string, at: number) {
    this.paid.set(to, Math.min(at, this.paid.get(to) ?? Infinity));
  }

  /** Remembers a payment the owner just made: after everything in the chain now, and in the order they were sent. */
  add(to: string) {
    if (to !== BURN_ADDRESS) this.note(to, placeOf(this.chain.height + 1, 0) - 1 + ++this.sent / 1e6);
  }

  /** The owner has paid this address, or it's one of their own. */
  known(address: string): boolean {
    this.sync();
    return this.paid.has(address) || this.own().includes(address);
  }

  /** Where an address was first seen: on the chain, or in a payment the owner just made. */
  private place(address: string): number {
    const loc = this.chain.addressIndex.get(address)?.at(0);
    return loc ? placeOf(loc.height, loc.index) : this.paid.get(address) ?? Infinity;
  }

  /**
   * An address the owner may know, that this one could be mistaken for. One never paid before is compared with everyone
   * they may know. One that was paid, only with addresses that were on the chain before it: so a thief's dust doesn't
   * cast doubt on a friend who was paid, and paying a copy once doesn't make it right.
   */
  lookalike(address: string): string | null {
    this.sync();
    const own = this.own();
    if (own.includes(address)) return null;
    const before = this.paid.has(address) ? this.place(address) : Infinity;
    const like = (list: Iterable<string>) => [...list].find((a) => looksLike(a, address) && (before === Infinity || this.place(a) < before));
    return own.find((a) => looksLike(a, address)) ?? like(this.paid.keys()) ?? like(this.payers) ?? like(this.names.all().map((n) => n.address)) ?? null;
  }

  /**
   * Whether to say that the `like` found for this address could itself be the copy. Not if it's the owner's own, or if they
   * paid it, it's the older, and all that's known of this one is that it looks the same. Otherwise nothing tells: a thief
   * who saw an address in a chat can get a copy onto the chain first, and be paid by mistake.
   */
  eitherFake(address: string, like: string): boolean {
    return !this.own().includes(like) && (!this.paid.has(like) || this.paid.has(address) || this.place(like) > this.place(address)
      || this.payers.has(address) || !!this.names.nameOf(address));
  }

  /** How the owner may know an address, to end a sentence like "it looks like ...". */
  relation(address: string): string {
    if (this.own().includes(address)) return 'one of your own addresses';
    if (this.known(address)) return 'an address you paid before';
    return this.payers.has(address) ? 'an address that paid you before' : `the address of @${this.names.nameOf(address)?.name}`;
  }

  /**
   * The addresses the owner may know for this @name, if they didn't confirm here the one it points to `now`: the one they
   * did confirm, and every one they paid, before or after it claimed the name. Any of them may be a thief's.
   * A payment to the new holder doesn't end this: the chain can't tell whether the owner meant the name, and a thief can
   * take it just before being paid for something else.
   */
  movedFrom(name: string, now?: string): string[] {
    this.sync();
    const confirmed = this.saved.get(name), own = this.own();
    if (confirmed && confirmed === now) return [];
    const paid = [...this.paid].filter(([a]) => a !== now && !own.includes(a) && this.names.had(a, name)).sort((x, y) => x[1] - y[1]).map(([a]) => a);
    return [...new Set(confirmed ? [confirmed, ...paid] : paid)];
  }

  /** The owner confirmed on screen that this is who they mean by @name. */
  remember(name: string, address: string) {
    if (this.saved.get(name) === address) return;
    this.saved.set(name, address);
    try {
      writeFileAtomic(this.file, JSON.stringify(Object.fromEntries(this.saved), null, 2), { backup: true });
    } catch (e) {
      console.error(`Could not save which address @${name} was paid at: ${(e as Error).message}`);
    }
  }
}
