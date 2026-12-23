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
import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { cleanText, copyDurable, readJsonSafe, setAside, writeFileAtomic } from './safefile.ts';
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
  keys: WalletKey[];
}

/** The encrypted part of a wallet with a password: everything a plain wallet.json holds. */
interface LockBox { kdf: 'scrypt'; n: number; r: number; p: number; salt: string; iv: string; tag: string; data: string }
interface LockedFile {
  version: 3;
  phraseConfirmed?: string;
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
const WRONG = 'wrong password';

const isLocked = (v: any): v is LockedFile => !!v && typeof v.lock?.data === 'string' && Array.isArray(v.keys);

function passwordKey(password: string, salt: Buffer, box: { n: number; r: number; p: number }): Buffer {
  // The settings come from a file: refuse ones that would eat all the memory, or that aren't scrypt settings at all.
  if (![2 ** 15, 2 ** 16, 2 ** 17, 2 ** 18, 2 ** 19].includes(box.n) || box.r !== 8 || box.p !== 1) throw new Error('unknown password settings in the wallet file');
  return scryptSync(password.normalize('NFKC'), salt, 32, { N: box.n, r: box.r, p: box.p, maxmem: 256 * box.n * box.r });
}

/** A plain wallet file's text, locked. */
function seal(text: string, lock: Lock): string {
  const v = JSON.parse(cleanText(text));
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', lock.key, iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  const file: LockedFile = {
    version: 3, phraseConfirmed: v.phraseConfirmed,
    // Worked out again: copies from Hum have "hum…" addresses.
    keys: v.keys.map((k: WalletKey) => ({ label: k.label, address: checkKeyPair(k) ?? k.address, created: k.created, phrase: k.phrase, index: k.index })),
    lock: { kdf: 'scrypt', n: lock.n, r: lock.r, p: lock.p, salt: lock.salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') },
  };
  return JSON.stringify(file, null, 2);
}

/** The plain text inside a locked file. Throws if the key is wrong or the file was changed. */
function unseal(box: LockBox, key: Buffer): string {
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'), { authTagLength: 16 });
  d.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()]).toString('utf8');
}

/** Opens a locked file with a password: its contents and the key, or null if the password is wrong. */
function openWith(file: LockedFile, password: string): { text: string; lock: Lock } | null {
  const salt = Buffer.from(file.lock.salt, 'base64');
  const { n, r, p } = file.lock;
  const key = passwordKey(password, salt, { n, r, p });
  try { return { text: unseal(file.lock, key), lock: { key, salt, n, r, p } }; } catch { return null; }
}

/** "24 words" as typed -> the 32 bytes they stand for. */
function phraseBytes(text: string): Buffer {
  const words = String(text ?? '').toLowerCase().trim().split(/[\s,]+/).filter(Boolean).join(' ');
  if (words.split(' ').length !== 24) throw new Error(`a recovery phrase is 24 words (you entered ${words ? words.split(' ').length : 0})`);
  if (!validateMnemonic(words, wordlist)) throw new Error("those words aren't a valid recovery phrase: check the spelling and order");
  return Buffer.from(mnemonicToEntropy(words, wordlist));
}

const GAP = 20; // addresses checked past the last used one when looking for coins
const KEEP_BACKUPS = 30;
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const parsed = (file: string): any => { try { return JSON.parse(cleanText(readFileSync(file, 'utf8'))); } catch { return null; } };

export class Wallet {
  keys: WalletKey[] = [];
  phrases: Buffer[] = [];
  phraseConfirmed: string | undefined;
  /** Whether this wallet has a password, and the key it makes while unlocked. */
  hasPassword = false;
  private lock: Lock | null = null;
  readonly file: string;
  readonly backupDir: string;

  constructor(file: string) {
    this.file = file;
    this.backupDir = join(dirname(file), 'backups');
    const copies = [file, `${file}.bak`, `${file}.tmp`];
    if (!copies.some((f) => existsSync(f))) {
      // wallet.json and its twin are gone (deleted by hand?): bring back the newest dated copy, if any.
      const saved = existsSync(this.backupDir) ? readdirSync(this.backupDir).filter((f) => /^wallet-.*\.json$/.test(f)).sort().reverse() : [];
      const good = saved.find((f) => Array.isArray(readJsonSafe<any>(join(this.backupDir, f), null).value?.keys));
      if (!good) {
        this.start();
        return;
      }
      writeFileAtomic(file, readFileSync(join(this.backupDir, good)), { mode: 0o600 });
      console.log(`wallet.json was missing: restored it from backups/${good}`);
    }
    if (!existsSync(file) && !existsSync(`${file}.bak`) && readJsonSafe<any>(`${file}.tmp`, null).value?.keys === undefined) {
      // Only an unfinished first save exists (power cut while the wallet was first created). Its keys
      // were never shown or used, so set it aside and make a new wallet.
      renameSync(`${file}.tmp`, `${file}.tmp.damaged-${stamp()}`);
      this.start();
      return;
    }
    const { value, restored } = readJsonSafe<Partial<WalletFile> | null>(file, null);
    if (isLocked(value)) {
      this.showLocked(value);
      if (restored) console.log(`Wallet file was damaged (probably a power cut); using ${restored}`);
      return;
    }
    if (!value || !Array.isArray(value.keys)) {
      // Never carry on with an empty wallet here: a new one would be saved over the damaged file.
      throw new Error(`${file} is damaged and its backup could not be read either. Nothing was changed; restore it from your recovery phrase or a backup file (see "backups" in the same folder).`);
    }
    const renamed = this.adopt(value as WalletFile);
    if (renamed) console.log(`Gave ${renamed} address(es) the current address prefix (same keys)`);
    if (restored) console.log(`Wallet file was damaged (probably a power cut); restored ${this.keys.length} keys from ${restored}`);
    if (!this.phrases.length) {
      // A wallet from before recovery phrases: give it one, and make its first phrase address the main
      // one, so new mining rewards can always be recovered from the words.
      this.phrases.push(randomBytes(32));
      for (const k of this.keys) if (k.label === 'Mining rewards') k.label = 'Old mining address'; // rewards now go to Main
      this.keys.unshift(this.derive(0, 0, 'Main'));
      console.log('Your wallet now has a recovery phrase: open the dashboard to write it down.');
      this.save();
    } else if (renamed || restored || !existsSync(`${file}.bak`) || cleanText(readFileSync(`${file}.bak`, 'utf8')) !== cleanText(readFileSync(file, 'utf8'))) {
      try {
        this.save(); // refresh the backup copy
      } catch (e) {
        // Every key is loaded and the file they came from is untouched: a full disk mustn't lock you out of them.
        console.error(`Could not refresh the wallet's backup copy: ${(e as Error).message}`);
      }
    }
  }

  /** Takes over a plain wallet file's keys and phrases, checking every key. Returns how many got a new address prefix. */
  private adopt(value: WalletFile): number {
    // Addresses are worked out from each key again, so keys saved under Groat's earlier name (Hum, "hum…"
    // addresses) carry over with the same keys and new "groat…" addresses.
    const keys = value.keys.map((k) => ({ ...k, address: checkKeyPair(k)! }));
    if (keys.some((k) => !k.address)) throw new Error(`${this.file} holds keys that don't check out. Nothing was changed; restore from a backup.`);
    this.keys = keys;
    this.phrases = (value.phrases ?? []).filter((p) => /^[0-9a-f]{64}$/.test(p)).map((p) => Buffer.from(p, 'hex'));
    this.phraseConfirmed = value.phraseConfirmed;
    return keys.filter((k, i) => k.address !== value.keys[i].address).length;
  }

  // ---- password ----------------------------------------------------------------------------

  get locked(): boolean {
    return this.hasPassword && !this.lock;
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
    this.keys = v.keys.map(({ label, address, created, phrase, index }) => ({ label, address, created, phrase, index, publicKey: '', privateKey: '' }));
  }

  unlock(password: string) {
    if (!this.locked) return;
    const copies = this.lockedCopies();
    // Another copy is only a stand-in for a damaged first one if it has the same password (so the same salt). One with
    // an earlier password is out of date: opening it would lose what was saved since, and let that password back in.
    const same = copies.filter((c) => c.value.lock.salt === copies[0].value.lock.salt);
    let opened: ReturnType<typeof openWith> = null;
    let from = '';
    for (const c of same) if ((opened = openWith(c.value, String(password)))) { from = c.file; break; }
    if (!opened) throw new Error(WRONG);
    const shown = this.keys.map((k) => k.address).join();
    this.adopt(JSON.parse(opened.text));
    this.lock = opened.lock;
    if (from !== this.file && copies[0].file === this.file) {
      try { console.log(`wallet.json was damaged: using ${basename(from)}, and keeping the damaged one as ${basename(setAside(this.file, 'its locked part could not be opened'))}`); }
      catch (e) { console.error(`Could not keep a copy of the damaged wallet.json: ${(e as Error).message}`); }
    }
    if (this.keys.map((k) => k.address).join() !== shown) console.log('The list of addresses outside the locked part of the wallet file was out of date or changed; using the locked one');
    // A power cut while the password was being set can leave copies without it: finish the job.
    try {
      if (readFileSync(`${this.file}.bak`, 'utf8') !== readFileSync(this.file, 'utf8')) this.save();
    } catch { try { this.save(); } catch (e) { console.error(`Could not refresh the wallet's backup copy: ${(e as Error).message}`); } }
    this.convertCopies(null);
  }

  /** wallet.json, its twin and an unfinished save: those that are there and locked, in the order they're trusted. */
  private lockedCopies(): { file: string; value: LockedFile }[] {
    return [this.file, `${this.file}.bak`, `${this.file}.tmp`].map((file) => ({ file, value: parsed(file) })).filter((c) => isLocked(c.value));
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
    if (old && !timingSafeEqual(passwordKey(String(current), old.salt, old), old.key)) throw new Error(WRONG);
    if (!old && !next) throw new Error('this wallet has no password');
    // The words are the only way back from a forgotten password, so they come first.
    if (next && !this.phraseConfirmed) throw new Error('write down your 24-word recovery phrase first: it is the only way back in if you forget the password');
    if (next && next.normalize('NFKC').length < MIN_PASSWORD) throw new Error(`use at least ${MIN_PASSWORD} characters`);
    const plain = this.json();
    let lock: Lock | null = null;
    let text = plain;
    if (next) {
      const salt = randomBytes(16);
      lock = { ...SCRYPT, salt, key: passwordKey(next, salt, SCRYPT) };
      text = seal(plain, lock);
      // Never replace a good file with one that has not been shown to open again with this very password.
      if (openWith(JSON.parse(text), next)?.text !== plain) throw new Error('the locked wallet could not be opened again, so nothing was changed');
    }
    writeFileAtomic(this.file, text, { mode: 0o600 });
    this.lock = lock;
    this.hasPassword = !!lock;
    const unprotected: string[] = [];
    try { writeFileAtomic(`${this.file}.bak`, text, { mode: 0o600 }); } catch { unprotected.push(`${this.file}.bak`); }
    unprotected.push(...this.convertCopies(old));
    return { unprotected: lock ? unprotected : [] };
  }

  /**
   * Gives every copy Groat made (dated ones, and any left by an unfinished save) the password the wallet has now (or
   * none): plain ones, and ones locked with `old`. Copies are rewritten, never deleted: one may hold a key the wallet no
   * longer has. Returns every other file beside them that may still be readable, copies made by hand among them.
   */
  private convertCopies(old: Lock | null): string[] {
    const plain: string[] = [];
    const name = basename(this.file);
    const list = (dir: string) => {
      try { return readdirSync(dir, { withFileTypes: true }).filter((e) => !e.isDirectory() && e.name.startsWith('wallet')).map((e) => join(dir, e.name)); } catch { return []; }
    };
    const now = this.lock?.salt.toString('base64');
    let earlier = 0;
    for (const f of [...list(dirname(this.file)), ...list(this.backupDir)]) {
      const is = basename(f);
      if (is === name || is === `${name}.bak` || /\.damaged-.*\.txt$/.test(is)) continue; // saved already; a note about a damaged file
      const ours = (dirname(f) === this.backupDir && /^wallet-.*\.json$/.test(is)) || is.endsWith('.tmp') || is.startsWith(`${name}.forgotten-`);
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
    const before = { keys: [...this.keys], phrases: [...this.phrases], phraseConfirmed: this.phraseConfirmed };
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
    const kept = this.lockedCopies()[0]; // never a readable file: that would leave its keys lying about
    if (kept) copyDurable(kept.file, `${this.file}.forgotten-${stamp()}`);
    const before = { keys: this.keys, confirmed: this.phraseConfirmed };
    try {
      this.keys = rebuilt;
      this.phrases = [bytes];
      this.phraseConfirmed = new Date().toISOString(); // they just typed it in
      this.hasPassword = false;
      this.save();
    } catch (e) {
      Object.assign(this, { keys: before.keys, phraseConfirmed: before.confirmed, phrases: [], hasPassword: true });
      throw e;
    }
    return { lost };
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
    const data: WalletFile = { version: 2, phrases: this.phrases.map((p) => p.toString('hex')), phraseConfirmed: this.phraseConfirmed, keys: this.keys };
    return JSON.stringify(data, null, 2);
  }

  /**
   * Saves power-cut safely: wallet.json, its .bak twin, and a dated copy in backups/ whenever anything
   * changed (the newest 30 are kept), so even a deleted or overwritten wallet.json can be brought back.
   * It has worked once wallet.json is saved: a copy that can't be written is said, and tried again next time.
   */
  private save() {
    this.needUnlocked(); // a locked wallet has no keys in memory: saving it would lose them
    const text = this.lock ? seal(this.json(), this.lock) : this.json();
    writeFileAtomic(this.file, text, { mode: 0o600 });
    try { writeFileAtomic(`${this.file}.bak`, text, { mode: 0o600 }); } catch (e) { console.error(`Could not refresh the wallet's backup copy: ${(e as Error).message}`); }
    try {
      mkdirSync(this.backupDir, { recursive: true });
      const old = readdirSync(this.backupDir).filter((f) => /^wallet-.*\.json$/.test(f)).sort();
      const latest = old.at(-1);
      if (latest && cleanText(readFileSync(join(this.backupDir, latest), 'utf8')) === cleanText(text)) return;
      writeFileAtomic(join(this.backupDir, `wallet-${stamp()}.json`), text, { mode: 0o600 });
      for (const f of old.slice(0, Math.max(0, old.length + 1 - KEEP_BACKUPS))) rmSync(join(this.backupDir, f), { force: true });
    } catch (e) {
      console.error(`Could not write a wallet backup copy: ${(e as Error).message}`);
    }
  }

  /** A new address from this wallet's own phrase. */
  create(label: string): WalletKey {
    this.needUnlocked();
    const used = this.keys.filter((k) => k.phrase === 0).map((k) => k.index!);
    const key = this.derive(0, used.length ? Math.max(...used) + 1 : 0, label.slice(0, 40) || `Address ${this.keys.length + 1}`);
    // Not saved: don't show an address the wallet file doesn't have.
    return this.change(() => { this.keys.push(key); this.save(); return key; });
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
    const entries = Object.entries(answers ?? {});
    const ok = entries.length >= 3 && entries.every(([i, w]) => words[Number(i)] === String(w).trim().toLowerCase());
    if (ok) this.change(() => { this.phraseConfirmed = new Date().toISOString(); this.save(); });
    return ok;
  }

  /**
   * Looks for coins belonging to every phrase this wallet knows: makes addresses in order and keeps any
   * that the chain has seen, until 20 in a row are unused. Returns how many addresses were added.
   */
  rescan(seen: (address: string) => boolean): number {
    if (this.locked) return 0; // done as soon as it's unlocked
    return this.change(() => {
      const added = this.look(seen);
      if (added) this.save();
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
          if (seen(candidate.address) || (p > 0 && i === 0)) {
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
   * Restores from a recovery phrase. A wallet that has never been used takes the phrase as its own;
   * otherwise the phrase is added beside it, so nothing already here is lost either way.
   */
  restorePhrase(text: string, seen: (address: string) => boolean): { added: number; replaced: boolean } {
    this.needUnlocked();
    const bytes = phraseBytes(text);
    if (this.phrases.some((p) => p.equals(bytes))) return { added: this.rescan(seen), replaced: false };
    const fresh = this.keys.every((k) => k.phrase === 0 && !seen(k.address)) && this.keys.length <= 1;
    return this.change(() => {
      if (fresh) {
        this.phrases = [bytes];
        this.keys = [this.derive(0, 0, 'Main')];
        this.phraseConfirmed = new Date().toISOString(); // they just typed it in
      } else this.phrases.push(bytes);
      const added = this.look(seen) + (fresh ? 1 : 0);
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
  importBackup(file: any, password: string, seen: (address: string) => boolean): { added: number } {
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
    return this.change(() => this.merge(w, seen));
  }

  private merge(w: Partial<WalletFile>, seen: (address: string) => boolean): { added: number } {
    // On a wallet that has never been used (a new install), the backup simply becomes the wallet.
    // (One with a password never does: its owner's 24 words must stay the way back in.)
    const fresh = !this.hasPassword && this.keys.length <= 1 && this.keys.every((k) => k.phrase === 0 && !seen(k.address));
    if (fresh && w.phrases?.length) {
      this.phrases = [];
      this.keys = [];
      this.phraseConfirmed = w.phraseConfirmed;
    }
    const before = fresh && w.phrases?.length ? 0 : this.keys.length;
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
      const phrase = k.phrase === undefined ? undefined : phraseMap.get(k.phrase);
      this.keys.push({ label: String(k.label ?? 'Restored').slice(0, 40), address, created: String(k.created ?? new Date().toISOString()), publicKey: k.publicKey, privateKey: k.privateKey, ...(phrase === undefined ? {} : { phrase, index: k.index }) });
    }
    if (!w.keys?.length && !phraseMap.size) throw new Error('that backup file has no keys in it');
    this.look(seen);
    this.save();
    return { added: this.keys.length - before };
  }
}
