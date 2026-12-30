// The node's built-in wallet (ML-DSA-65 post-quantum keys).
//
// Every wallet has a 24-word recovery phrase. Its addresses are made from the phrase (see crypto.ts), so
// writing the phrase down on paper is enough to get every coin back on any computer, even if this PC
// and all its files are gone. Wallets from before 0.6 also hold older keys that were made at random; the
// phrase can't rebuild those, but backup files and the automatic copies in "backups" hold them.
//
// Private keys are stored UNENCRYPTED in wallet.json, unless the owner sets a password: anyone who copies the
// unencrypted file can spend the coins. With a password, the keys and phrases in wallet.json, its .bak twin and
// the dated copies are encrypted (scrypt + AES-256-GCM). Addresses stay readable, so that after a restart the node
// can mine, take payments and show balances while it waits for the password. Only spending needs it.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { cleanText, copyDurable, removeQuietly, writeFileAtomic } from './safefile.ts';
import { checkKeyPair, derivedKeyPair, isValidAddress, type KeyPair } from './crypto.ts';

export interface WalletKey extends KeyPair {
  label: string;
  address: string;
  created: string;
  /** Which recovery phrase made this key (index into `phrases`) and its number; absent for older random keys. */
  phrase?: number;
  index?: number;
}

interface WalletFile {
  version: 2;
  /** Recovery phrases as hex (32 bytes each). [0] is this wallet's own; others were restored into it. */
  phrases: string[];
  /** Set once the owner has shown they wrote [0] down. */
  phraseConfirmed?: string;
  /** Set once a phrase or backup was restored into it, so another restore is added beside it, never put in its place. */
  restored?: string;
  /** Goes up with every change, so the newest copy can be told without trusting the PC's clock. Absent before 1.1. */
  saves?: number;
  keys: WalletKey[];
}

/** The encrypted part of a wallet with a password: everything a plain wallet.json holds. */
interface LockBox { kdf: 'scrypt'; n: number; r: number; p: number; salt: string; iv: string; tag: string; data: string; sum?: string }
interface LockedFile {
  version: 3;
  phraseConfirmed?: string;
  saves?: number;
  /** Addresses and labels only, for showing while locked. The real list is inside `lock`. */
  keys: Pick<WalletKey, 'label' | 'address' | 'created' | 'phrase' | 'index'>[];
  lock: LockBox;
}
/** The key a password makes and the settings it was made with, kept in memory while the wallet is unlocked. */
interface Lock { key: Buffer; salt: Buffer; n: number; r: number; p: number }

export const MIN_PASSWORD = 10;
const SCRYPT = { n: 2 ** 17, r: 8, p: 1 }; // 128 MB and about half a second per guess
/** Spending or changing the wallet needs its password first. */
export class LockedError extends Error {
  constructor() { super('the wallet is locked: enter its password on your PC first (Wallet tab)'); }
}
export const WRONG = 'wrong password';
/** Asked before a restore gives the wallet another Main address. It stops the restore by throwing. */
export type Replacing = (from: string, to: string) => void;

const isLocked = (v: any): v is LockedFile => !!v && typeof v.lock?.data === 'string' && Array.isArray(v.keys);

/** A checksum of a locked file, kept in it: it tells a damaged file from a wrong password. It holds nothing secret. */
const sumOf = (v: LockedFile): string => {
  const { n, r, p, salt, iv, tag, data } = v.lock;
  return createHash('sha256').update(JSON.stringify([n, r, p, salt, iv, tag, data, v.keys])).digest('hex');
};
const sound = (v: LockedFile) => v.lock.sum === sumOf(v);

/** Said while the wallet is locked, about copies of a different one: see `otherWallets`. */
const TRY_ITS_PASSWORD = 'enter its password instead and Groat opens it';

function passwordKey(password: string, salt: Buffer, box: { n: number; r: number; p: number }): Buffer {
  // The settings come from a file: refuse ones that would eat all the memory, or that aren't scrypt settings at all.
  if (![2 ** 15, 2 ** 16, 2 ** 17, 2 ** 18, 2 ** 19].includes(box.n) || box.r !== 8 || box.p !== 1) throw new Error('unknown password settings in the wallet file');
  return scryptSync(password.normalize('NFKC'), salt, 32, { N: box.n, r: box.r, p: box.p, maxmem: 256 * box.n * box.r });
}

/** A plain wallet file's text, locked. Zero bytes a power cut left in it are taken out first: inside the lock nothing would. */
function seal(raw: string, lock: Lock): string {
  const text = cleanText(raw);
  const v = JSON.parse(text);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', lock.key, iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  const file: LockedFile = {
    version: 3, phraseConfirmed: v.phraseConfirmed, saves: savesOf(v) || undefined,
    // Worked out again: copies from Hum have "hum…" addresses.
    keys: v.keys.map((k: WalletKey) => ({ label: k.label, address: checkKeyPair(k) ?? k.address, created: k.created, phrase: k.phrase, index: k.index })),
    lock: { kdf: 'scrypt', n: lock.n, r: lock.r, p: lock.p, salt: lock.salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') },
  };
  file.lock.sum = sumOf(JSON.parse(JSON.stringify(file)));
  return JSON.stringify(file, null, 2);
}

/** The plain text inside a locked file. Throws if the key is wrong or the file was changed. */
function unseal(box: LockBox, key: Buffer): string {
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'), { authTagLength: 16 });
  d.setAuthTag(Buffer.from(box.tag, 'base64'));
  return cleanText(Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()]).toString('utf8'));
}

/** Opens a locked file with a password: its contents and the key, or null if the password is wrong. */
function openWith(file: LockedFile, password: string): { text: string; lock: Lock } | null {
  const salt = Buffer.from(file.lock.salt, 'base64');
  const { n, r, p } = file.lock;
  const key = passwordKey(password, salt, { n, r, p });
  try { return { text: unseal(file.lock, key), lock: { key, salt, n, r, p } }; } catch { return null; }
}

/** Whether a wallet file can be shown and used: every address in a locked one is whole, and every key in a plain one checks out. */
function usable(v: any): boolean {
  if (isLocked(v)) return v.keys.length > 0 && v.keys.every((k) => isValidAddress(k?.address));
  return !!v && Array.isArray(v.keys) && worked(v).every((a) => !!a);
}
/** The address each key in a plain wallet file makes, or null for one that doesn't check out. Slow, so done once for each file read. */
const workedOut = new WeakMap<object, (string | null)[]>();
function worked(v: { keys: WalletKey[] }): (string | null)[] {
  let list = workedOut.get(v);
  if (!list) workedOut.set(v, list = v.keys.map((k) => (k ? checkKeyPair(k) : null)));
  return list;
}

/** A wallet file's save number; 0 if it has none. */
const savesOf = (v: any): number => (Number.isInteger(v?.saves) && v.saves > 0 && v.saves < 2 ** 50 ? v.saves : 0);

/** The addresses in a wallet file. */
const addressesOf = (v: any): string[] => (isLocked(v) ? v.keys.map((k) => k?.address) : worked(v).map((a, i) => a ?? v.keys[i]?.address));
const share = (a: any, b: any): boolean => { const has = new Set(addressesOf(a)); return addressesOf(b).some((x) => has.has(x)); };
const covers = (a: any, b: any): boolean => { const has = new Set(addressesOf(a)); return addressesOf(b).every((x) => has.has(x)); };

/** The part of each address that every prefix has in common (copies from Hum have "hum…" ones), without working any out. */
const named = (v: any): string[] => (Array.isArray(v?.keys) ? v.keys.map((k: any) => String(k?.address ?? '').slice(-72, -8)).filter((a: string) => a.length === 64) : []);

/** Whether a copy's addresses are readable and, if it's locked, its checksum is right. */
const intact = (c: Copy | undefined): boolean => !!c && usable(c.value) && (!isLocked(c.value) || sound(c.value));

/**
 * The locks (by their salt) of passwords that a later one took the place of: an undamaged copy that comes first has another
 * lock and an address in common with a copy that has this one.
 */
function replacedLocks(copies: Copy[]): Set<string> {
  const out = new Set<string>();
  const seen = new Map<string, string>(); // address -> the lock of the first undamaged copy that has it
  for (const c of copies) {
    const { salt } = (c.value as LockedFile).lock;
    const has = named(c.value);
    if (has.some((a) => seen.has(a) && seen.get(a) !== salt)) out.add(salt);
    if (sound(c.value)) for (const a of has) if (!seen.has(a)) seen.set(a, salt);
  }
  return out;
}

/** Whether these words make this key at the number it says. */
const makes = (phrase: Buffer | undefined, k: WalletKey): boolean => (
  !!phrase && Number.isInteger(k.index) && k.index! >= 0 && derivedKeyPair(phrase, k.index!).publicKey === k.publicKey);
const phraseIn = (hex: unknown): Buffer | undefined => (typeof hex === 'string' && /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : undefined);

/** Whether a plain wallet's recovery phrases are whole: each makes at least one of the keys said to come from it. */
function phrasesFit(v: WalletFile): boolean {
  const phrases = v.phrases ?? [];
  return phrases.every((_, i) => phraseFits(v, i)) && v.keys.every((k) => k.phrase === undefined || k.phrase in phrases);
}
function phraseFits(v: WalletFile, i: number): boolean {
  const said = v.keys.filter((k) => k.phrase === i);
  const p = phraseIn(v.phrases?.[i]);
  return !!p && (!said.length || said.some((k) => makes(p, k)));
}

/** "24 words" as typed -> the 32 bytes they stand for. */
function phraseBytes(text: string): Buffer {
  const words = String(text ?? '').toLowerCase().trim().split(/[\s,]+/).filter(Boolean).join(' ');
  if (words.split(' ').length !== 24) throw new Error(`a recovery phrase is 24 words (you entered ${words ? words.split(' ').length : 0})`);
  if (!validateMnemonic(words, wordlist)) throw new Error("those words aren't a valid recovery phrase: check the spelling and order");
  return Buffer.from(mnemonicToEntropy(words, wordlist));
}

const GAP = 100; // addresses checked past the last used one when looking for coins (about 0.1 s of work)
const KEEP_BACKUPS = 30;
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const parsed = (file: string): any => { try { return JSON.parse(cleanText(readFileSync(file, 'utf8'))); } catch { return null; } };
/** When a dated copy was made, from its name (the file's own time changes when its password does). 0 if the name doesn't say. */
const madeAt = (name: string): number => {
  const m = /^wallet-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.json$/.exec(name);
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : 0;
};
/** Whether a file can be opened and what's in it is cut short or damaged. */
const halfWritten = (file: string): boolean => {
  let text: string;
  try { text = cleanText(readFileSync(file, 'utf8')); } catch { return false; }
  try { JSON.parse(text); return false; } catch { return true; }
};
/** Whether a damaged file is what's left of a locked one, so it holds no key anyone can read. */
const lockedPart = (file: string): boolean => {
  try { const t = readFileSync(file, 'utf8'); return /^\s*\{\s*"version":\s*3\b/.test(t) && !/privateKey|phrases/.test(t); } catch { return false; }
};
interface Copy { file: string; text: string; value: any }
/** Which password a copy opens with, by its salt; '' for one without. */
const lockOf = (c: Copy): string => (isLocked(c.value) ? String(c.value.lock.salt) : '');
/** What a readable key or phrase looks like, in a file of any name. */
const KEYS = /"privateKey"\s*:\s*"[A-Za-z0-9+/=]{100}|"phrases"\s*:\s*\[\s*"[0-9a-f]{64}/;
const MOST = 8 * 1024 * 1024; // a wallet of a thousand keys. Bigger files are the chain's.

export class Wallet {
  keys: WalletKey[] = [];
  phrases: Buffer[] = [];
  phraseConfirmed: string | undefined;
  private restored: string | undefined;
  /** Whether this wallet has a password, and the key it makes while unlocked. */
  hasPassword = false;
  private lock: Lock | null = null;
  /** Things that went wrong with the wallet's files since the start, for the owner to read on the dashboard. */
  notices: string[] = [];
  /** The twin (wallet.json.bak) couldn't be written, so it's out of date. */
  twinStuck = false;
  /** wallet.json on the disk is damaged and hasn't been kept under another name yet: the next save does that first. */
  private damaged = false;
  /** This wallet's save number, and the highest in any of its copies. */
  private saves = 0;
  private top = 0;
  /** If the file in use is older than another copy, the copy of this same wallet with the highest one: a dated one if it can be, as the twin is saved over. */
  private newest: Copy | undefined;
  /** Dated copies without a save number that may be newer than the numbered ones, but don't hold everything those do. */
  private doubt: Copy[] = [];
  /** The addresses in each dated copy, so that they aren't all read again at every save. */
  private seen = new Map<string, string[]>();
  /** What was said about the copy shown while the wallet is locked: the password may open another one. */
  private guessed: string[] = [];
  /** The copy the wallet was read from. */
  private from: string;
  readonly file: string;
  readonly backupDir: string;

  constructor(file: string) {
    this.file = file;
    this.from = file;
    this.backupDir = join(dirname(file), 'backups');
    const own = [file, `${file}.bak`, `${file}.tmp`];
    const all = this.copies();
    let best = all.find((c) => usable(c.value));
    const twin = all.find((c) => c.file === `${file}.bak`);
    let wrongWords = false;
    if (best && !isLocked(best.value) && !phrasesFit(best.value)) {
      // Its keys are fine but its recovery words are damaged. A whole copy is better, if it has every key this one has.
      const { value } = best;
      const whole = all.find((c) => usable(c.value) && !isLocked(c.value) && phrasesFit(c.value) && covers(c.value, value));
      best = whole ?? best;
      wrongWords = !whole;
    }
    this.top = Math.max(0, ...all.map((c) => savesOf(c.value)));
    if (best && savesOf(best.value) && savesOf(best.value) < this.top) {
      // Only looked for when it's needed: checking every key in every copy is slow.
      const { value } = best;
      this.newest = all.filter((c) => savesOf(c.value) > savesOf(value))
        .sort((a, b) => savesOf(b.value) - savesOf(a.value) || Number(this.isDated(b)) - Number(this.isDated(a)))
        .find((c) => usable(c.value) && share(value, c.value));
    }
    if (!best) {
      if (!own.some((f) => existsSync(f))) {
        this.start();
        return;
      }
      if (!existsSync(file) && !existsSync(`${file}.bak`) && parsed(`${file}.tmp`)?.keys === undefined) {
        // Only an unfinished first save exists (power cut while the wallet was first created). Its keys
        // were never shown or used, so set it aside and make a new wallet.
        renameSync(`${file}.tmp`, `${file}.tmp.damaged-${stamp()}`);
        this.start();
        return;
      }
      // Never carry on with an empty wallet here: a new one would be saved over the damaged file.
      throw new Error(`${file} is damaged and no copy of it could be read either. Nothing was changed; restore it from your recovery phrase or a backup file (see "backups" in the same folder).`);
    }
    this.from = best.file;
    const restored = best.file === file ? null : basename(best.file);
    if (restored) {
      const missing = !existsSync(file);
      this.damaged = !missing;
      if (best.file === `${file}.tmp`) {
        // Saving writes to this very file first, and removes it if the disk is full: give it its own name before that.
        if (this.damaged) renameSync(file, `${file}.damaged-${stamp()}`);
        renameSync(best.file, file);
        this.from = file;
        this.damaged = false;
      } else if (missing && !(isLocked(best.value) && this.isDated(best) && !intact(twin) && this.strangers(best, all).length) && ![twin, ...this.doubt].some((c) => c && c !== best && usable(c.value) && (lockOf(c) !== lockOf(best!) || !covers(best!.value, c.value)))) {
        // Not if another copy has another password, or an address this one lacks: this one may be another PC's, and once it's
        // wallet.json nothing would look at the others again. Nor a locked one while there are copies of a different wallet
        // and no twin to say which is the owner's: only its password would be let in from then on.
        try { writeFileAtomic(file, best.text, { mode: 0o600 }); } catch (e) { console.error(`Could not put wallet.json back: ${(e as Error).message}`); }
      }
      const before = this.notices.length;
      this.usedOlder(best.file, missing ? 'missing' : 'damaged');
      if (isLocked(best.value)) this.showLocked(best.value);
      if (this.isDated(best)) this.otherWallets(best, all, !intact(twin));
      this.guessed = this.notices.slice(before);
    }
    if (isLocked(best.value)) {
      if (!restored) this.showLocked(best.value);
      return;
    }
    const { renamed, relabelled } = this.adopt(best.value as WalletFile);
    if (wrongWords) this.damaged = existsSync(file); // kept under another name before it's saved over
    if (wrongWords && !phraseFits(best.value, 0)) this.notice("The recovery words in wallet.json were damaged, and no copy had them whole. Your keys are fine, but words you wrote down before may not match this wallet: keep them, save a backup file, and write down the words Groat shows now as well.");
    this.otherWords(best.value);
    const gathered = this.gather([twin, ...this.doubt]);
    if (renamed) console.log(`Gave ${renamed} address(es) the current address prefix (same keys)`);
    if (!this.phrases.length) {
      // A wallet from before recovery phrases: give it one, and make its first phrase address the main
      // one, so new mining rewards can always be recovered from the words.
      this.phrases.push(randomBytes(32));
      for (const k of this.keys) if (k.label === 'Mining rewards') k.label = 'Old mining address'; // rewards now go to Main
      this.keys.unshift(this.derive(0, 0, 'Main'));
      console.log('Your wallet now has a recovery phrase: open the dashboard to write it down.');
      this.save();
    } else if (this.ownMain() || relabelled || gathered || wrongWords || this.saves < this.top) {
      // Another copy has a higher number than the file in use (one put back by hand, say): this one is what counts now.
      this.olderInUse();
      try { this.save(); } catch (e) { console.error(`Could not save the wallet: ${(e as Error).message}`); }
    } else if (renamed || restored || !existsSync(`${file}.bak`) || !this.twinIsSame()) {
      try {
        this.save(false); // refresh the backup copy
      } catch (e) {
        // Every key is loaded and the file they came from is untouched: a full disk mustn't lock you out of them.
        console.error(`Could not refresh the wallet's backup copy: ${(e as Error).message}`);
      }
    }
  }

  /**
   * Every copy of the wallet that can be read, the most trusted first: wallet.json, then whichever is newer of its twin
   * and the dated copies (the twin can be stuck in the past while another program holds it), then an unfinished save.
   * Newer means a higher save number. Copies from before those go by the clock, which may have been wrong: then a dated
   * one comes first only if it holds every address the twin does. One from another wallet never does. In the same way, a
   * dated copy without a number comes before the numbered ones only if it's later than all of them and holds everything
   * the newest of them does (an earlier version of Groat was used again for a while), or has nothing to do with them (the
   * numbered ones are from another wallet). The other later ones are looked at again once a copy is chosen: see `doubt`.
   */
  private copies(): Copy[] {
    const read = (file: string): Copy[] => {
      try { const text = cleanText(readFileSync(file, 'utf8')); return [{ file, text, value: JSON.parse(text) }]; } catch { return []; }
    };
    let names: string[] = [];
    try { names = readdirSync(this.backupDir).filter((f) => /^wallet-.*\.json$/.test(f)); } catch { /* none, or it can't be looked in */ }
    const when = (c: Copy) => madeAt(basename(c.file));
    const byClock = names.flatMap((f) => read(join(this.backupDir, f))).sort((a, b) => when(b) - when(a) || (a.file < b.file ? 1 : -1));
    const numbered = byClock.filter((c) => savesOf(c.value)).sort((a, b) => savesOf(b.value) - savesOf(a.value));
    const last = Math.max(0, ...numbered.map(when));
    let later = numbered.length ? byClock.filter((c) => !savesOf(c.value) && when(c) > last) : [];
    this.doubt = [];
    const top = later.length ? numbered.find((c) => usable(c.value)) : undefined; // checking keys is slow, so only when there's one
    if (top) {
      const sharing = later.filter((c) => usable(c.value) && share(top.value, c.value));
      this.doubt = sharing.filter((c) => lockOf(c) !== lockOf(top) || !covers(c.value, top.value));
      later = later.filter((c) => usable(c.value) && !this.doubt.includes(c));
    }
    const dated = [...later, ...numbered, ...byClock.filter((c) => !savesOf(c.value) && !later.includes(c))];
    const twin = read(`${this.file}.bak`);
    let newer: Copy[] = [];
    if (twin.length && usable(twin[0].value)) {
      const { value, text } = twin[0];
      let twinTime = 0;
      try { twinTime = statSync(`${this.file}.bak`).mtimeMs; } catch { /* gone */ }
      const has = new Set(addressesOf(value));
      newer = dated.filter((c) => {
        if (c.text === text) return false;
        const [mine, its] = [savesOf(c.value), savesOf(value)];
        if (mine && its ? mine <= its : when(c) <= twinTime) return false;
        // Only its date says it's newer, and a clock can be wrong: that's not enough to bring back an earlier password.
        if (its && !mine && lockOf(c) !== lockOf(twin[0])) {
          // It may have an address the twin lacks all the same (another PC's, say): look at it again once a copy is open.
          if (!this.doubt.includes(c) && usable(c.value) && share(value, c.value)) this.doubt.push(c);
          return false;
        }
        return usable(c.value) && (mine && its ? addressesOf(c.value).some((x) => has.has(x)) : covers(c.value, value));
      });
    }
    const main = read(this.file);
    const rest = [...read(`${this.file}.tmp`), ...dated.filter((c) => !newer.includes(c))];
    if (![...main, ...twin].some((c) => usable(c.value))) {
      // Only other copies are left, and they may be of different wallets. What can still be read of the damaged files says which
      // one this is: copies with an address seen there come first.
      const seen = new Set<string>();
      for (const f of [this.file, `${this.file}.bak`]) {
        try { for (const m of readFileSync(f, 'utf8').matchAll(/"address":\s*"[a-z]+?([0-9a-f]{64})[0-9a-f]{8}"/g)) seen.add(m[1]); } catch { /* gone, or it can't be opened */ }
      }
      const mine = (c: Copy) => named(c.value).some((a) => seen.has(a));
      if (seen.size) {
        const order = [...rest.filter(mine), ...rest.filter((c) => !mine(c))];
        // This can put another copy in front of the newest numbered one, which may have an address that one lacks.
        const first = order.find((c) => usable(c.value));
        const next = first && numbered.find((c) => usable(c.value) && share(first.value, c.value));
        if (next && next !== first && !this.doubt.includes(next)) this.doubt.push(next);
        return [...main, ...twin, ...order];
      }
    }
    return [...main, ...newer, ...twin, ...rest];
  }

  /** Whether the twin holds what wallet.json does. One that can't be opened (another program has it) doesn't. */
  private twinIsSame(): boolean {
    try { return cleanText(readFileSync(`${this.file}.bak`, 'utf8')) === cleanText(readFileSync(this.file, 'utf8')); } catch { return false; }
  }

  private notice(text: string) {
    if (!this.notices.includes(text)) this.notices.push(text);
    console.log(text);
  }

  private isDated(c: Copy): boolean {
    return dirname(c.file) === this.backupDir;
  }

  private olderInUse() {
    const { newest } = this;
    if (this.from !== this.file || !this.saves || !newest || savesOf(newest.value) <= this.saves) return;
    // Only the twin has it, and that's about to be saved over: keep it, as it may hold the only copy of a key.
    if (!this.isDated(newest)) newest.file = this.keep(newest, 'newer') ?? newest.file;
    const named = this.isDated(newest) || newest.file.startsWith(`${this.file}.kept-`);
    this.notice(`wallet.json is older than its ${named ? `copy ${newest.file}` : 'newest copy'}, as if an earlier one was put back. Groat is using it as it is: check that your addresses are all here. If one is missing, restore it from its words${named ? ', or import that copy' : ' or a backup file'}.`);
  }

  /**
   * Keeps a copy that's about to be saved over: with the dated ones, or beside wallet.json if that can't be done. Never
   * readable if the wallet has a password. Returns its file, or null if it couldn't be kept.
   */
  private keep(c: Copy, why: string): string | null {
    const at = stamp();
    for (const file of [join(this.backupDir, `wallet-${at}-${why}.json`), `${this.file}.kept-${at}`]) {
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileAtomic(file, this.lock && !isLocked(c.value) ? seal(c.text, this.lock) : c.text, { mode: 0o600 });
        return file;
      } catch { /* try the next place */ }
    }
    return null;
  }

  /**
   * After a dated copy was used instead of a damaged or missing wallet.json: the twin, which is about to be saved over, and
   * any copy that may be newer may have addresses that one lacks (it can be from another PC with the same words). Adds
   * them if the copy can be opened, and otherwise keeps it and says so. Returns whether any were added.
   */
  private gather(copies: (Copy | undefined)[]): boolean {
    return copies.filter((c) => c && this.gatherFrom(c)).length > 0;
  }

  private gatherFrom(twin: Copy): boolean {
    if (this.from === this.file || this.from === twin.file || !usable(twin.value)) return false;
    const has = new Set(this.keys.map((k) => k.address));
    const lacks = addressesOf(twin.value).filter((a) => !has.has(a));
    if (!lacks.length) return false;
    if (lacks.length < addressesOf(twin.value).length) try { // one with no address in common is another wallet's
      const inside = !isLocked(twin.value) ? twin.value : this.lock && lockOf(twin) === this.lock.salt.toString('base64') ? JSON.parse(unseal(twin.value.lock, this.lock.key)) : null;
      if (inside) {
        this.addFrom(inside);
        this.notice(`${lacks.length} address${lacks.length === 1 ? '' : 'es'} that copy didn't have ${lacks.length === 1 ? 'was' : 'were'} added from ${basename(twin.file)}.`);
        return true;
      }
    } catch { /* it can't be opened after all: keep it */ }
    const file = this.isDated(twin) ? twin.file : this.keep(twin, 'other');
    // Its own password was just tried on it, or its checksum is wrong: importing it wouldn't work.
    const spoilt = isLocked(twin.value) && (!sound(twin.value) || (!!this.lock && lockOf(twin) === this.lock.salt.toString('base64')));
    if (spoilt) this.notice(`${basename(twin.file)} has ${lacks.length} address${lacks.length === 1 ? '' : 'es'} this wallet doesn't, ending ${lacks.slice(0, 5).map((a) => a.slice(-6)).join(', ')}${lacks.length > 5 ? ' and more' : ''}, but it may be damaged.${file ? ` It's kept as ${file}.` : ''} Restore ${lacks.length === 1 ? 'it' : 'them'} from the words or a backup file, or import an older copy from the backups folder.`);
    else this.notice(`${basename(twin.file)} has ${lacks.length} address${lacks.length === 1 ? '' : 'es'} this wallet doesn't, ending ${lacks.slice(0, 5).map((a) => a.slice(-6)).join(', ')}${lacks.length > 5 ? ' and more' : ''}. ${file ? `It's kept as ${file}: to bring ${lacks.length === 1 ? 'it' : 'them'} back, import that file${isLocked(twin.value) ? ' with the password it had' : ''}.` : 'Restore them from their words or a backup file.'}`);
    return false;
  }

  /** After a dated copy was used: says so if some of the others are from a different wallet, as it may have been the wrong one. */
  private otherWallets(used: Copy, all: Copy[], canOpen = false) {
    const others = this.strangers(used, all);
    if (!others.length) return;
    const replaced = this.replaced(all);
    const ends = [...new Set(others.map((c) => String(c.value.keys.find((k: any) => named({ keys: [k] }).length)?.address).slice(-6)))];
    this.notice(`The backups folder also has ${others.length === 1 ? 'a copy' : 'copies'} of a different wallet, with the address ending ${ends.slice(0, 5).join(' or ')}${ends.length > 5 ? ' and more' : ''}: ${basename(others[0].file)}${others.length > 1 ? ` and ${others.length - 1} more` : ''}. If that one is yours and the one shown here isn't, ${!this.locked ? 'import that file' : !canOpen ? 'unlock this one, then import that file' : others.some((c) => isLocked(c.value) && !replaced.has(c.value.lock.salt)) ? TRY_ITS_PASSWORD : `move the locked copies of the one shown here, such as ${used.file}, out of the backups folder and start Groat again`}.`);
  }

  /**
   * The locks of passwords that were replaced. The copies that show it are cleared away in time, but the file a reset with
   * the words sets aside is not.
   */
  private replaced(all: Copy[]): Set<string> {
    const out = replacedLocks(all.filter((c) => isLocked(c.value)));
    const dir = dirname(this.file);
    try {
      for (const f of readdirSync(dir)) {
        const v = f.startsWith(`${basename(this.file)}.forgotten-`) ? parsed(join(dir, f)) : undefined;
        if (isLocked(v)) out.add(v.lock.salt);
      }
    } catch { /* the copies have to do */ }
    return out;
  }

  /** The dated copies of other wallets than this copy's: those that share no address with it. */
  private strangers(used: Copy, all: Copy[]): Copy[] {
    const has = new Set(named(used.value));
    return all.filter((c) => this.isDated(c) && named(c.value).length > 0 && !named(c.value).some((a) => has.has(a)));
  }

  /** Says so if words restored from another wallet are damaged, or don't make the keys said to come from them. */
  private otherWords(v: WalletFile) {
    if ((v.phrases ?? []).some((_, i) => i > 0 && !phraseFits(v, i))) this.notice("Recovery words you restored from another wallet are damaged here, or don't match their addresses any more. Your keys and this wallet's own 24 words are not affected, but keep the paper with those other words, and save a backup file.");
  }

  private usedOlder(from: string, why: string) {
    this.notice(`wallet.json was ${why}, so Groat used its copy ${basename(from)}. That copy may be older: check that your addresses are all here. If one is missing, restore it from its words or a backup file.`);
  }

  /**
   * Takes over a plain wallet file's keys and phrases, checking every key, and that the words really make the keys said to
   * come from them: the 24 words are the way back from a forgotten password. Returns how many keys got a new address
   * prefix, and whether any turned out not to come from the words.
   */
  private adopt(value: WalletFile): { renamed: number; relabelled: boolean } {
    // Addresses are worked out from each key again, so keys saved under Groat's earlier name (Hum, "hum…"
    // addresses) carry over with the same keys and new "groat…" addresses.
    const checked = value.keys.map((k) => ({ ...k, address: checkKeyPair(k)! }));
    if (checked.some((k) => !k.address)) throw new Error(`${this.file} holds keys that don't check out. Nothing was changed; restore from a backup.`);
    const phrases: Buffer[] = [];
    const at = new Map<number, number>();
    for (const [i, hex] of (value.phrases ?? []).entries()) {
      const p = phraseIn(hex);
      if (p) at.set(i, phrases.push(p) - 1);
    }
    let relabelled = false;
    const keys = checked.map((k): WalletKey => {
      if (k.phrase === undefined) return k;
      const phrase = at.get(k.phrase);
      if (phrase !== undefined && makes(phrases[phrase], k)) return phrase === k.phrase ? k : { ...k, phrase };
      relabelled = true;
      const { phrase: _p, index: _i, ...rest } = k;
      return rest;
    });
    // Words that make none of the keys they should aren't the ones written down.
    const own = value.keys.some((k) => k.phrase === 0) && !keys.some((k) => k.phrase === 0);
    this.keys = keys;
    this.phrases = phrases;
    this.phraseConfirmed = own || !at.has(0) ? undefined : value.phraseConfirmed;
    this.restored = value.restored;
    this.saves = savesOf(value);
    return { renamed: keys.filter((k, i) => k.address !== value.keys[i].address).length, relabelled };
  }

  /** If a key here is the one these words make at this number, says so on it. True if it is. */
  private claim(made: WalletKey): boolean {
    const i = this.keys.findIndex((k) => k.address === made.address);
    if (i < 0) return false;
    this.keys[i] = { ...this.keys[i], phrase: made.phrase, index: made.index };
    return true;
  }

  /** The words must always make at least one address: rewards go there, and it's how a forgotten password is checked. */
  private ownMain(): boolean {
    if (this.keys.some((k) => k.phrase === 0)) return false;
    const main = this.derive(0, 0, 'Main');
    if (!this.claim(main)) this.keys.unshift(main);
    return true;
  }

  // ---- password ----------------------------------------------------------------------------

  get locked(): boolean {
    return this.hasPassword && !this.lock;
  }

  /** AES key for other secrets in the data folder, such as seals.json. Null if this wallet has no password. */
  secretsKey(): Buffer | null {
    if (!this.hasPassword) return null;
    this.needUnlocked();
    return this.lock!.key;
  }

  private needUnlocked() {
    if (this.locked) throw new LockedError();
  }

  /** Shows a locked wallet's addresses. They have no keys until unlock(). */
  private showLocked(v: LockedFile) {
    if (!v.keys.length || v.keys.some((k) => !isValidAddress(k.address))) throw new Error(`${this.file} is damaged. Nothing was changed; restore from your recovery phrase or a backup file.`);
    this.hasPassword = true;
    this.lock = null;
    this.phrases = [];
    this.phraseConfirmed = v.phraseConfirmed;
    this.saves = savesOf(v);
    this.keys = v.keys.map(({ label, address, created, phrase, index }) => ({ label, address, created, phrase, index, publicKey: '', privateKey: '' }));
  }

  /** Returns files that may still hold keys without a password, for the owner to look at. */
  unlock(password: string): { unprotected: string[] } {
    if (!this.locked) return { unprotected: [] };
    const copies = this.copies();
    const twin = copies.find((c) => c.file === `${this.file}.bak`);
    const all = copies.filter((c) => isLocked(c.value));
    // The first undamaged copy decides which password is the right one, by its salt. One with another salt has an earlier
    // password: opening it would lose what was saved since, and let that password back in. So one of those only gets a try:
    // - if it has the password of this wallet's latest save, by its number (an older wallet.json was put back by hand);
    // - if neither wallet.json nor its twin can be trusted and it shares no address with the first, which may be another
    //   wallet's. Never with a password that was replaced: copies from before a forgotten one keep it (see `replaced`);
    // - if nothing says which copies are damaged.
    const salt = (c: Copy) => (c.value as LockedFile).lock.salt;
    const whole = all.find((c) => sound(c.value));
    const first = whole ?? all[0];
    const same = all.filter((c) => salt(c) === salt(first));
    const sure = first.file === this.file || first.file === `${this.file}.bak`;
    const later = (c: Copy) => sound(c.value) && savesOf(first.value) > 0 && savesOf(c.value) > savesOf(first.value) && share(first.value, c.value);
    const latest = all.filter(later).sort((a, b) => savesOf(b.value) - savesOf(a.value))[0];
    const strangers = !sure && !intact(twin);
    const replaced = this.replaced(all);
    const others = all.filter((c) => !same.includes(c) && (whole ? (later(c) && salt(c) === salt(latest)) || (strangers && !replaced.has(salt(c)) && !share(first.value, c.value)) : same.length === 1));
    const keys = new Map<string, Buffer>(); // making a key takes half a second, and most copies share one
    const open = (copy: Copy): { lock: Lock; text: string } => {
      const box = (copy.value as LockedFile).lock;
      const { n, r, p } = box;
      const id = JSON.stringify([box.salt, n, r, p]);
      const bytes = Buffer.from(box.salt, 'base64');
      const key = keys.get(id) ?? passwordKey(String(password), bytes, { n, r, p });
      keys.set(id, key);
      return { lock: { key, salt: bytes, n, r, p }, text: unseal(box, key) };
    };
    const opens = (copy: Copy) => { try { return !!open(copy); } catch { return false; } };
    let opened: { copy: Copy; lock: Lock; inside: WalletFile; relabelled: boolean } | null = null;
    for (const copy of [...same, ...others]) {
      try {
        const { lock, text } = open(copy);
        const inside = JSON.parse(text) as WalletFile;
        const { relabelled } = this.adopt(inside);
        opened = { copy, lock, inside, relabelled };
        break;
      } catch { /* the wrong password, or a damaged copy: try the next */ }
    }
    if (!opened) {
      // A dated copy decided, and it may be one brought here from another PC: then the right password was just refused.
      // The others still aren't opened, as this may be an earlier password. But say what to do.
      for (const c of sure ? [] : [twin, ...this.doubt]) {
        if (!c || !usable(c.value) || lockOf(c) === salt(first) || (isLocked(c.value) && !(sound(c.value) && opens(c)))) continue;
        const ahead = copies.slice(0, copies.indexOf(c)).filter((o) => this.isDated(o) && isLocked(o.value) && lockOf(o) !== lockOf(c)).map((o) => o.file);
        const names = ahead.length > 5 ? `${ahead.slice(0, 5).join(', ')} and ${ahead.length - 5} more` : ahead.join(', ');
        throw new Error(`${WRONG} for the newest ${ahead.length === 1 ? 'copy' : 'copies'} of this wallet: ${names}. ${isLocked(c.value) ? 'It does open an earlier copy, so if you have changed the password since, use the new one' : 'An earlier copy has no password'}. If you put ${ahead.length === 1 ? 'that file' : 'any of those files'} there from another computer, move ${ahead.length === 1 ? 'it' : 'them'} out of the backups folder and start Groat again.`);
      }
      // The password of a copy passed over because a later one seems to have replaced it. That can't be told from another
      // wallet's copy in front that shares an address with this one, so say what to do then.
      const passed = strangers ? all.find((c) => !same.includes(c) && replaced.has(salt(c)) && !share(first.value, c.value) && opens(c)) : undefined;
      if (passed) {
        const ahead = all.slice(0, all.indexOf(passed)).filter((c) => this.isDated(c) && salt(c) !== salt(passed)).map((c) => c.file);
        const names = ahead.length > 5 ? `${ahead.slice(0, 5).join(', ')} and ${ahead.length - 5} more` : ahead.join(', ');
        throw new Error(`${WRONG} for the newest ${ahead.length === 1 ? 'copy' : 'copies'} in the backups folder: ${names}. It does open an earlier copy, so if you have changed the password since, use the new one. Only if ${ahead.length === 1 ? "that file isn't your wallet's, move it" : "some of those files aren't your wallet's, move those"} out of the backups folder and start Groat again.`);
      }
      // It may be a different wallet's, in front of the owner's own copies without a password. Those aren't opened by themselves.
      if (!sure && this.isDated(first) && this.strangers(first, copies).some((c) => !isLocked(c.value) && usable(c.value))) {
        const ahead = copies.filter((c) => this.isDated(c) && isLocked(c.value) && share(first.value, c.value)).map((c) => c.file);
        throw new Error(`${WRONG} for ${ahead.slice(0, 5).join(', ')}${ahead.length > 5 ? ` and ${ahead.length - 5} more` : ''}. If you typed it right, that may be somebody else's: the backups folder also has copies of a different wallet, without a password. Only if that one is yours, move ${ahead.length === 1 ? 'the file named here' : 'the files named here'} out of the backups folder and start Groat again.`);
      }
      throw new Error(WRONG);
    }
    this.lock = opened.lock;
    const { copy, inside } = opened;
    this.from = copy.file;
    if (copy.file !== this.file) this.notices = this.notices.filter((n) => !this.guessed.includes(n)); // said again below, about the copy that was opened
    this.guessed = [];
    let rewrite = copy.file !== this.file || !sound(copy.value);
    if (copy.file !== this.file) {
      this.damaged = existsSync(this.file); // kept, whatever is wrong with it
      const main = parsed(this.file);
      if (isLocked(main) && sound(main) && savesOf(main) < savesOf(copy.value)) this.notice(`wallet.json was an older one, as if it had been put back by hand, so Groat used its newer copy ${basename(copy.file)}. The older one is kept beside it.`);
      else this.usedOlder(copy.file, this.damaged ? 'damaged' : 'missing');
      if (this.isDated(copy) && !sure) this.otherWallets(copy, copies);
    }
    const list = (keys: Partial<WalletKey>[]) => JSON.stringify(keys.map((k, i) => [k?.address, inside.keys[i]?.phrase, inside.keys[i]?.index]));
    if (JSON.stringify((copy.value as LockedFile).keys.map((k) => [k?.address, k?.phrase, k?.index])) !== list(this.keys)) {
      rewrite = true;
      this.notice("The list of addresses kept outside the wallet's locked part was damaged or had been changed, so an address shown while it was locked may not have been yours. It's right now. If you gave one out or mined to it before unlocking, check it against the list here.");
    }
    this.otherWords(inside);
    const gathered = this.gather([twin, ...this.doubt]);
    const changed = (this.phrases.length > 0 && this.ownMain()) || opened.relabelled || gathered || this.saves < this.top;
    // Only wallet.json and its twin: nothing in the wallet has changed, so another dated copy would just push out an old one.
    if (changed) {
      this.olderInUse();
      try { this.save(); } catch (e) { console.error(`Could not save the wallet: ${(e as Error).message}`); }
    } else try {
      const text = rewrite ? seal(this.json(), this.lock) : readFileSync(this.file, 'utf8');
      if (rewrite) this.writeMain(text);
      this.writeTwin(text);
    } catch (e) { console.error(`Could not refresh the wallet's files: ${(e as Error).message}`); }
    return { unprotected: this.convertCopies(null) };
  }

  /** Throws unless this is the password. The wallet must be unlocked. */
  checkPassword(password: string) {
    this.needUnlocked();
    if (this.lock && !timingSafeEqual(passwordKey(String(password), this.lock.salt, this.lock), this.lock.key)) throw new Error(WRONG);
  }

  /** Forgets the keys until the password is entered again. */
  lockNow() {
    if (!this.hasPassword) throw new Error('this wallet has no password');
    if (this.locked) return;
    this.lock = null;
    this.phrases = [];
    this.keys = this.keys.map((k) => ({ ...k, publicKey: '', privateKey: '' }));
  }

  /**
   * Sets, changes or (with an empty `next`) removes the password, on wallet.json, its twin and every dated copy.
   * Returns files that may still hold keys without a password, for the owner to look at.
   */
  setPassword(next: string, current = ''): { unprotected: string[] } {
    this.needUnlocked();
    const old = this.lock;
    this.checkPassword(current);
    if (!old && !next) throw new Error('this wallet has no password');
    // The words are the only way back from a forgotten password, so they come first.
    if (next && !this.phraseConfirmed) throw new Error('write down your 24-word recovery phrase first: it is the only way back in if you forget the password');
    if (next && next.normalize('NFKC').length < MIN_PASSWORD) throw new Error(`use at least ${MIN_PASSWORD} characters`);
    const before = this.saves;
    this.number();
    const plain = this.json();
    let lock: Lock | null = null;
    let text = plain;
    try {
      if (next) {
        const salt = randomBytes(16);
        lock = { ...SCRYPT, salt, key: passwordKey(next, salt, SCRYPT) };
        text = seal(plain, lock);
        // Never replace a good file with one that has not been shown to open again with this very password.
        if (openWith(JSON.parse(text), next)?.text !== plain) throw new Error('the locked wallet could not be opened again, so nothing was changed');
      }
      this.writeMain(text);
    } catch (e) {
      this.saves = before;
      throw e;
    }
    this.lock = lock;
    this.hasPassword = !!lock;
    this.writeTwin(text);
    const unprotected = this.convertCopies(old);
    this.writeDated(text); // so the newest dated copy always has the newest password
    return { unprotected: lock ? unprotected : [] };
  }

  /**
   * Gives every copy Groat made (dated ones, and any left by an unfinished save) the password the wallet has now (or
   * none): plain ones, and ones locked with `old`. Copies are rewritten, never deleted: one may hold a key the wallet no
   * longer has. Returns every other place that may still hold readable keys: copies made by hand, whatever they're called,
   * and folders that weren't looked in (ones that can't be opened, are links to somewhere else, or are very deep).
   */
  private convertCopies(old: Lock | null): string[] {
    const plain: string[] = [];
    const name = basename(this.file);
    const list = (dir: string, depth = 0): { f: string; link: boolean }[] => {
      try {
        return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
          const f = join(dir, e.name);
          const link = e.isSymbolicLink(); // Windows folder junctions too
          let folder = e.isDirectory();
          if (link) try { folder = statSync(f).isDirectory(); } catch { return []; } // it leads nowhere
          if (!folder) return [{ f, link }];
          // Groat's own backups folder is always looked in, wherever it really is.
          if (f === this.backupDir || (!link && depth < 4)) return list(f, depth + 1);
          plain.push(f);
          return [];
        });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') plain.push(dir); // whatever is in it can't be checked
        return [];
      }
    };
    /** A file that isn't called a wallet counts if there are keys in it. */
    const holdsKeys = (f: string) => {
      try { const s = statSync(f); return s.isFile() && s.size <= MOST && KEYS.test(readFileSync(f, 'utf8')); } catch { return false; }
    };
    const main = parsed(this.file);
    const saved = usable(main) && isLocked(main) === !!this.lock;
    const now = this.lock?.salt.toString('base64');
    let earlier = 0;
    for (const { f, link } of list(dirname(this.file))) {
      const is = basename(f);
      const beside = dirname(f) === dirname(this.file);
      if ((beside && is === name) || /\.damaged-.*\.txt$/.test(is)) continue; // saved already; a note about a damaged file
      if (!/wallet/i.test(is) && !(this.lock && holdsKeys(f))) continue;
      const unfinished = beside && (is === `${name}.tmp` || is === `${name}.bak.tmp`);
      const inBackups = dirname(f) === this.backupDir;
      // Never through a link: the file it leads to would stay as it is.
      const ours = !link && (unfinished || (inBackups && /^wallet-.*\.json(\.tmp)?$/.test(is)) || (beside && (is.startsWith(`${name}.forgotten-`) || is.startsWith(`${name}.kept-`))));
      const v = parsed(f);
      if (isLocked(v)) {
        if (ours && old && v.lock.salt === old.salt.toString('base64')) {
          try {
            const inside = unseal(v.lock, old.key);
            writeFileAtomic(f, this.lock ? seal(inside, this.lock) : inside, { mode: 0o600 });
          } catch { earlier++; } // still locked, with the password it had
        } else if (now && v.lock.salt !== now && !is.includes('.forgotten-')) earlier++;
        continue;
      }
      if (!this.lock || (v?.groat ?? v?.hum) === 'wallet-backup' && v.encrypted) continue; // no password to put on, or locked with its own
      if (v === null) {
        // Half a save of Groat's own, cut off by a power cut: wallet.json is whole, so this is only half of what it already
        // has. Never a file with another name, or one that just couldn't be opened: it may hold the only copy of a key.
        if (saved && ours && (unfinished || (inBackups && madeAt(is.replace(/\.tmp$/, '')) && is.endsWith('.tmp'))) && halfWritten(f)) removeQuietly(f);
        if (!existsSync(f) || lockedPart(f)) continue;
      }
      let done = false;
      if (ours && Array.isArray(v?.keys)) {
        try {
          writeFileAtomic(f, seal(readFileSync(f, 'utf8'), this.lock), { mode: 0o600 });
          done = true;
        } catch { /* said below */ }
      }
      if (done) continue;
      plain.push(f);
      // Never the reason: an error about a file that can't be read can quote what's in it.
      console.error(`Could not put the wallet's password on ${f}: it may still hold keys anyone can read`);
    }
    if (earlier) console.log(`${earlier} wallet cop${earlier === 1 ? 'y' : 'ies'} beside this one still open${earlier === 1 ? 's' : ''} only with an earlier password`);
    return plain;
  }

  /** Makes a change that ends in a save. If any of it fails, the wallet in memory goes back to what it was. */
  private change<T>(make: () => T): T {
    const before = { keys: [...this.keys], phrases: [...this.phrases], phraseConfirmed: this.phraseConfirmed, restored: this.restored, saves: this.saves };
    try {
      return make();
    } catch (e) {
      Object.assign(this, before);
      throw e;
    }
  }

  /**
   * Forgotten password: the 24 words rebuild this wallet's own addresses, without a password. The locked file is kept
   * beside it. Returns addresses the words can't rebuild (random older keys, or ones from another phrase).
   */
  resetWithPhrase(text: string): { lost: string[] } {
    if (!this.locked) throw new Error('the wallet is not locked');
    const bytes = phraseBytes(text);
    const own = this.keys.filter((k) => k.phrase === 0);
    const rebuilt = own.map((k) => ({ ...k, ...derivedKeyPair(bytes, k.index!) }));
    if (!own.length || rebuilt.some((k) => checkKeyPair(k) !== k.address)) throw new Error("those words belong to a different wallet, so nothing was changed");
    const lost = this.keys.filter((k) => k.phrase !== 0).map((k) => k.address);
    // Never a readable file: that would leave its keys lying about. All that differ: one may be damaged. The copy in use
    // too, if it's a dated one: those are cleared away in time.
    const kept = [...new Set([this.file, `${this.file}.bak`, `${this.file}.tmp`, this.from])].map((file) => ({ file, value: parsed(file) })).filter((c) => isLocked(c.value))
      .filter((c, i, all) => all.findIndex((o) => JSON.stringify(o.value) === JSON.stringify(c.value)) === i);
    const at = stamp();
    const twin = this.copies().find((c) => c.file === `${this.file}.bak`);
    kept.forEach((c, i) => copyDurable(c.file, `${this.file}.forgotten-${at}${i ? `-${i + 1}` : ''}`));
    const before = { keys: this.keys, confirmed: this.phraseConfirmed, saves: this.saves };
    try {
      this.keys = rebuilt;
      this.phrases = [bytes];
      this.phraseConfirmed = new Date().toISOString(); // they just typed it in
      this.hasPassword = false;
      if (this.newest && !isLocked(this.newest.value)) this.olderInUse(); // a readable twin isn't one of those kept above
      this.gather([twin, ...this.doubt]);
      this.save();
    } catch (e) {
      Object.assign(this, { keys: before.keys, phraseConfirmed: before.confirmed, saves: before.saves, phrases: [], hasPassword: true });
      throw e;
    }
    this.notices = this.notices.map((n) => (this.guessed.includes(n) ? n.replace(TRY_ITS_PASSWORD, 'import that file') : n));
    this.guessed = [];
    return { lost: lost.filter((a) => !this.get(a)) };
  }

  /** A brand-new wallet: one phrase, one address. */
  private start() {
    this.phrases = [randomBytes(32)];
    this.keys = [this.derive(0, 0, 'Main')];
    this.save();
  }

  private derive(phrase: number, index: number, label: string): WalletKey {
    const kp = derivedKeyPair(this.phrases[phrase], index);
    return { label, address: checkKeyPair(kp)!, created: new Date().toISOString(), phrase, index, ...kp };
  }

  private json(): string {
    const data: WalletFile = { version: 2, phrases: this.phrases.map((p) => p.toString('hex')), phraseConfirmed: this.phraseConfirmed, restored: this.restored, saves: this.saves || undefined, keys: this.keys };
    return JSON.stringify(data, null, 2);
  }

  /**
   * Saves power-cut safely: wallet.json, its .bak twin, and a dated copy in backups/ whenever anything
   * changed (the newest 30 are kept, and any with an address this wallet lacks), so even a deleted or overwritten
   * wallet.json can be brought back.
   * It has worked once wallet.json is saved: a copy that can't be written is said, and tried again next time.
   * `changed` is false when only the copies need refreshing.
   */
  private save(changed = true) {
    this.needUnlocked(); // a locked wallet has no keys in memory: saving it would lose them
    if (changed) this.number();
    const text = this.lock ? seal(this.json(), this.lock) : this.json();
    this.writeMain(text);
    this.writeTwin(text);
    this.writeDated(text);
  }

  /** The next save number: higher than any copy has. */
  private number() {
    this.saves = Math.max(this.saves, this.top) + 1;
  }

  /** wallet.json itself. A damaged one is kept under another name first, whatever is being saved. */
  private writeMain(text: string) {
    if (this.damaged && existsSync(this.file)) copyDurable(this.file, `${this.file}.damaged-${stamp()}`);
    writeFileAtomic(this.file, text, { mode: 0o600 });
    this.damaged = false;
    this.top = Math.max(this.top, this.saves);
  }

  private writeTwin(text: string) {
    const twin = `${this.file}.bak`;
    try {
      let there = '';
      try { there = readFileSync(twin, 'utf8'); } catch { /* none */ }
      if (there !== text) writeFileAtomic(twin, text, { mode: 0o600 });
      this.twinStuck = false;
    } catch (e) {
      this.twinStuck = true;
      console.error(`Could not refresh the wallet's backup copy: ${(e as Error).message}`);
    }
  }

  private writeDated(text: string) {
    try {
      mkdirSync(this.backupDir, { recursive: true });
      const old = readdirSync(this.backupDir).filter((f) => /^wallet-.*\.json$/.test(f)).sort();
      const latest = old.at(-1);
      if (latest && cleanText(readFileSync(join(this.backupDir, latest), 'utf8')) === cleanText(text)) return;
      writeFileAtomic(join(this.backupDir, `wallet-${stamp()}.json`), text, { mode: 0o600 });
      if (old.length < KEEP_BACKUPS) return;
      // Never one with an address this wallet lacks: it may be the only copy of that key. Those don't count towards the 30.
      const has = new Set(named(this));
      const spare = old.filter((f) => {
        let inside = this.seen.get(f);
        if (!inside) {
          // One that can't be read, or only in part, may hold a key this wallet lacks: it stays, and is looked at again.
          const v = parsed(join(this.backupDir, f));
          inside = named(v);
          if (!Array.isArray(v?.keys) || inside.length !== v.keys.length) return false;
          this.seen.set(f, inside);
        }
        return inside.every((a) => has.has(a));
      });
      for (const f of spare.slice(0, Math.max(0, spare.length + 1 - KEEP_BACKUPS))) {
        rmSync(join(this.backupDir, f), { force: true });
        this.seen.delete(f);
      }
    } catch (e) {
      console.error(`Could not write a wallet backup copy: ${(e as Error).message}`);
    }
  }

  /** A new address from this wallet's own phrase. */
  create(label: string): WalletKey {
    this.needUnlocked();
    // Not saved: don't show an address the wallet file doesn't have.
    return this.change(() => {
      let key: WalletKey;
      do {
        const used = this.keys.filter((k) => k.phrase === 0).map((k) => k.index!);
        key = this.derive(0, used.length ? Math.max(...used) + 1 : 0, label.slice(0, 40) || `Address ${this.keys.length + 1}`);
      } while (this.claim(key)); // already here, without saying it came from the words
      this.keys.push(key);
      this.save();
      return key;
    });
  }

  get(address: string): WalletKey | undefined {
    return this.keys.find((k) => k.address === address);
  }

  /** The address mining rewards go to: always one the recovery phrase can rebuild. */
  get main(): WalletKey {
    return this.keys.find((k) => k.phrase === 0) ?? this.keys[0];
  }

  // ---- recovery phrase -------------------------------------------------------------------

  phraseWords(): string[] {
    this.needUnlocked();
    return entropyToMnemonic(this.phrases[0], wordlist).split(' ');
  }

  /** The owner typed back the words asked for, so they have it written down. */
  confirmPhrase(answers: Record<string, string>): boolean {
    const words = this.phraseWords();
    const entries = Object.entries(answers ?? {}).filter(([i]) => /^\d{1,2}$/.test(i));
    // Three different words, or one could be asked for three times under other names until it's found.
    const ok = new Set(entries.map(([i]) => Number(i))).size >= 3 && entries.every(([i, w]) => words[Number(i)] === String(w).trim().toLowerCase());
    if (ok) this.change(() => { this.phraseConfirmed = new Date().toISOString(); this.save(); });
    return ok;
  }

  /**
   * Looks for coins belonging to every phrase this wallet knows: makes addresses in order and keeps any
   * that the chain has seen, until GAP in a row are unused. Returns how many addresses were added.
   */
  rescan(seen: (address: string) => boolean): number {
    if (this.locked) return 0; // done as soon as it's unlocked
    return this.change(() => {
      const before = [...this.keys];
      const added = this.look(seen);
      if (added || this.keys.some((k, i) => k !== before[i])) this.save();
      return added;
    });
  }

  /** rescan() without the save. */
  private look(seen: (address: string) => boolean): number {
    let added = 0;
    for (let p = 0; p < this.phrases.length; p++) {
      let unused = 0;
      for (let i = 0; unused < GAP; i++) {
        let key = this.keys.find((k) => k.phrase === p && k.index === i);
        if (!key) {
          const candidate = this.derive(p, i, p === 0 ? `Address ${i + 1}` : `Restored ${p}.${i + 1}`);
          if (this.claim(candidate)) key = this.get(candidate.address);
          else if (seen(candidate.address) || (p > 0 && i === 0)) {
            this.keys.push(candidate);
            added++;
            key = candidate;
          }
        }
        unused = key && seen(key.address) ? 0 : unused + 1;
      }
    }
    return added;
  }

  /**
   * Whether nobody would miss this wallet: one address nothing was sent to, words never written down, and nothing restored
   * into it. The chain alone can't tell: before it has downloaded, every address looks unused.
   */
  private untouched(seen: (address: string) => boolean): boolean {
    return !this.phraseConfirmed && !this.restored && this.keys.length <= 1 && this.keys.every((k) => k.phrase === 0 && !seen(k.address));
  }

  /**
   * Restores from a recovery phrase. A wallet that has never been used takes the phrase as its own;
   * otherwise the phrase is added beside it, so nothing already here is lost either way.
   */
  restorePhrase(text: string, seen: (address: string) => boolean, replacing?: Replacing): { added: number; replaced: boolean } {
    this.needUnlocked();
    const bytes = phraseBytes(text);
    if (this.phrases.some((p) => p.equals(bytes))) return { added: this.rescan(seen), replaced: false };
    const fresh = this.untouched(seen);
    const main = this.main.address;
    return this.change(() => {
      this.restored = new Date().toISOString();
      if (fresh) {
        this.phrases = [bytes];
        this.keys = [this.derive(0, 0, 'Main')];
        this.phraseConfirmed = new Date().toISOString(); // they just typed it in
      } else this.phrases.push(bytes);
      const added = this.look(seen) + (fresh ? 1 : 0);
      if (this.main.address !== main) replacing?.(main, this.main.address);
      this.save();
      return { added, replaced: fresh };
    });
  }

  // ---- backup files ------------------------------------------------------------------------

  /** Everything needed to rebuild this wallet. With a password it's encrypted (scrypt + AES-256-GCM). */
  exportBackup(password: string): object {
    this.needUnlocked();
    const plain = Buffer.from(this.json());
    const base = { groat: 'wallet-backup', version: 1, created: new Date().toISOString(), addresses: this.keys.map((k) => k.address) };
    if (!password) return { ...base, encrypted: false, wallet: JSON.parse(plain.toString()) };
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = scryptSync(password, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const c = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([c.update(plain), c.final()]);
    return { ...base, encrypted: true, kdf: 'scrypt-N32768-r8-p1', salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
  }

  /** Adds every key and phrase from a backup file. Never removes anything. */
  importBackup(file: any, password: string, seen: (address: string) => boolean, replacing?: Replacing): { added: number } {
    this.needUnlocked();
    const kind = file?.groat ?? file?.hum; // Hum was Groat's earlier name; its backups work too
    if (kind !== 'wallet-backup' && !Array.isArray(file?.keys)) throw new Error("that isn't a Groat wallet backup file");
    let w: Partial<WalletFile>;
    if (kind === 'wallet-backup' && file.encrypted) {
      if (!password) throw new Error('this backup is locked: enter its password');
      try {
        const key = scryptSync(String(password), Buffer.from(file.salt, 'base64'), 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
        const d = createDecipheriv('aes-256-gcm', key, Buffer.from(file.iv, 'base64'));
        d.setAuthTag(Buffer.from(file.tag, 'base64'));
        w = JSON.parse(Buffer.concat([d.update(Buffer.from(file.data, 'base64')), d.final()]).toString());
      } catch {
        throw new Error('wrong password (or the file is damaged)');
      }
    } else if (isLocked(file)) {
      // A copy of a wallet.json that has a password.
      if (!password) throw new Error('this wallet file is locked: enter its password');
      const opened = openWith(file, password);
      if (!opened) throw new Error('wrong password (or the file is damaged)');
      w = JSON.parse(opened.text);
    } else {
      w = kind === 'wallet-backup' ? file.wallet : file; // a plain backup, or a copy of wallet.json itself
    }
    return this.change(() => this.merge(w, seen, replacing));
  }

  /** Adds the phrases and keys in `w` that aren't here yet. Returns where each of its phrases is now. */
  private addFrom(w: Partial<WalletFile>): Map<number, number> {
    const phraseMap = new Map<number, number>();
    for (const [i, hex] of (w.phrases ?? []).entries()) {
      if (!/^[0-9a-f]{64}$/.test(hex)) continue;
      const b = Buffer.from(hex, 'hex');
      let at = this.phrases.findIndex((p) => p.equals(b));
      if (at < 0) at = this.phrases.push(b) - 1;
      phraseMap.set(i, at);
    }
    for (const k of w.keys ?? []) {
      const address = checkKeyPair(k); // worked out again: backups from Hum have "hum…" addresses
      if (!address || this.get(address)) continue;
      let phrase = k.phrase === undefined ? undefined : phraseMap.get(k.phrase);
      // Believed only if the words really make this key: the 24 words are the way back from a forgotten password.
      if (phrase !== undefined && !makes(this.phrases[phrase], k)) phrase = undefined;
      this.keys.push({ label: String(k.label ?? 'Restored').slice(0, 40), address, created: String(k.created ?? new Date().toISOString()), publicKey: k.publicKey, privateKey: k.privateKey, ...(phrase === undefined ? {} : { phrase, index: k.index }) });
    }
    return phraseMap;
  }

  private merge(w: Partial<WalletFile>, seen: (address: string) => boolean, replacing?: Replacing): { added: number } {
    const main = this.main.address;
    // On a wallet that has never been used (a new install), the backup simply becomes the wallet.
    // (One with a password never does: its owner's 24 words must stay the way back in.)
    const fresh = !this.hasPassword && this.untouched(seen);
    this.restored = new Date().toISOString();
    const own = { phrase: this.phrases[0], confirmed: this.phraseConfirmed };
    if (fresh && w.phrases?.length) {
      this.phrases = [];
      this.keys = [];
      this.phraseConfirmed = w.phraseConfirmed;
    }
    const before = fresh && w.phrases?.length ? 0 : this.keys.length;
    const phraseMap = this.addFrom(w);
    if (!w.keys?.length && !phraseMap.size) throw new Error('that backup file has no keys in it');
    if (fresh && w.phrases?.length) {
      // Words that are damaged in the file, or make none of the keys they should, aren't the ones written down.
      if (!phraseMap.has(0) || (w.keys?.some((k) => k?.phrase === 0) && !this.keys.some((k) => k.phrase === 0))) {
        this.phraseConfirmed = this.phrases[0]?.equals(own.phrase) ? own.confirmed : undefined; // unless they're this wallet's already
      }
      if (!this.phrases.length) this.phrases.push(randomBytes(32));
    }
    this.ownMain();
    this.look(seen);
    if (this.main.address !== main) replacing?.(main, this.main.address);
    this.save();
    return { added: this.keys.length - before };
  }
}
