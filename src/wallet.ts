// The node's built-in wallet (ML-DSA-65 post-quantum keys).
//
// Every wallet has a 24-word recovery phrase. Its addresses are made from the phrase (see crypto.ts), so
// writing the phrase down on paper is enough to get every coin back on any computer, even if this PC
// and all its files are gone. Wallets from before 0.6 also hold older keys that were made at random; the
// phrase can't rebuild those, but backup files and the automatic copies in "backups" hold them.
//
// Private keys are stored UNENCRYPTED in wallet.json: anyone who copies that file can spend the coins.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { cleanText, readJsonSafe, writeFileAtomic } from './safefile.ts';
import { checkKeyPair, derivedKeyPair, generateKeyPair, type KeyPair } from './crypto.ts';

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

const GAP = 20; // addresses checked past the last used one when looking for coins
const KEEP_BACKUPS = 30;
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

export class Wallet {
  keys: WalletKey[] = [];
  phrases: Buffer[] = [];
  phraseConfirmed: string | undefined;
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
    if (!value || !Array.isArray(value.keys)) {
      // Never carry on with an empty wallet here: a new one would be saved over the damaged file.
      throw new Error(`${file} is damaged and its backup could not be read either. Nothing was changed; restore it from your recovery phrase or a backup file (see "backups" in the same folder).`);
    }
    // Addresses are worked out from each key again, so keys saved under Groat's earlier name (Hum, "hum…"
    // addresses) carry over with the same keys and new "groat…" addresses.
    const renamed = value.keys.filter((k) => { const a = checkKeyPair(k); return a !== null && a !== k.address; }).length;
    this.keys = value.keys.filter((k) => checkKeyPair(k) !== null).map((k) => ({ ...k, address: checkKeyPair(k)! }));
    if (this.keys.length !== value.keys.length) throw new Error(`${file} holds keys that don't check out. Nothing was changed; restore from a backup.`);
    this.phrases = (value.phrases ?? []).filter((p) => /^[0-9a-f]{64}$/.test(p)).map((p) => Buffer.from(p, 'hex'));
    this.phraseConfirmed = value.phraseConfirmed;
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
   */
  private save() {
    const text = this.json();
    writeFileAtomic(this.file, text, { mode: 0o600 });
    writeFileAtomic(`${this.file}.bak`, text, { mode: 0o600 });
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
    const used = this.keys.filter((k) => k.phrase === 0).map((k) => k.index!);
    const key = this.derive(0, used.length ? Math.max(...used) + 1 : 0, label.slice(0, 40) || `Address ${this.keys.length + 1}`);
    this.keys.push(key);
    try {
      this.save();
    } catch (e) {
      this.keys.pop(); // not saved: don't show an address the wallet file doesn't have
      throw e;
    }
    return key;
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
    return entropyToMnemonic(this.phrases[0], wordlist).split(' ');
  }

  /** The owner typed back the words asked for, so they have it written down. */
  confirmPhrase(answers: Record<string, string>): boolean {
    const words = this.phraseWords();
    const entries = Object.entries(answers ?? {});
    const ok = entries.length >= 3 && entries.every(([i, w]) => words[Number(i)] === String(w).trim().toLowerCase());
    if (ok) {
      this.phraseConfirmed = new Date().toISOString();
      this.save();
    }
    return ok;
  }

  /**
   * Looks for coins belonging to every phrase this wallet knows: makes addresses in order and keeps any
   * that the chain has seen, until 20 in a row are unused. Returns how many addresses were added.
   */
  rescan(seen: (address: string) => boolean): number {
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
    if (added) this.save();
    return added;
  }

  /**
   * Restores from a recovery phrase. A wallet that has never been used takes the phrase as its own;
   * otherwise the phrase is added beside it, so nothing already here is lost either way.
   */
  restorePhrase(text: string, seen: (address: string) => boolean): { added: number; replaced: boolean } {
    const words = String(text ?? '').toLowerCase().trim().split(/[\s,]+/).filter(Boolean).join(' ');
    if (words.split(' ').length !== 24) throw new Error(`a recovery phrase is 24 words (you entered ${words ? words.split(' ').length : 0})`);
    if (!validateMnemonic(words, wordlist)) throw new Error("those words aren't a valid recovery phrase: check the spelling and order");
    const bytes = Buffer.from(mnemonicToEntropy(words, wordlist));
    if (this.phrases.some((p) => p.equals(bytes))) return { added: this.rescan(seen), replaced: false };
    const fresh = this.keys.every((k) => k.phrase === 0 && !seen(k.address)) && this.keys.length <= 1;
    if (fresh) {
      this.phrases = [bytes];
      this.keys = [this.derive(0, 0, 'Main')];
      this.phraseConfirmed = new Date().toISOString(); // they just typed it in
      this.save();
      return { added: this.rescan(seen) + 1, replaced: true };
    }
    this.phrases.push(bytes);
    this.save();
    return { added: this.rescan(seen), replaced: false };
  }

  // ---- backup files ------------------------------------------------------------------------

  /** Everything needed to rebuild this wallet. With a password it's encrypted (scrypt + AES-256-GCM). */
  exportBackup(password: string): object {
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
    } else {
      w = kind === 'wallet-backup' ? file.wallet : file; // a plain backup, or a copy of wallet.json itself
    }
    // On a wallet that has never been used (a new install), the backup simply becomes the wallet.
    const fresh = this.keys.length <= 1 && this.keys.every((k) => k.phrase === 0 && !seen(k.address));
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
    this.save();
    return { added: this.keys.length - before + this.rescan(seen) };
  }
}
