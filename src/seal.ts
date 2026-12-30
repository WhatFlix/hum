// Seals: proof that something existed, without showing it to anyone.
//
// A seal is a tiny payment with the memo "seal <64 hex>". The hex is a fingerprint of the file (or text) mixed with a
// secret, so nobody can tell from the chain what was sealed, or test guesses. Later the owner shows the file and the
// seal code (transaction id and secret). Anyone can then work out the same fingerprint and see since when it's been in
// the chain. The file itself never leaves the computer it's on. None of this changes what makes a block valid.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import type { Chain } from './chain.ts';
import { addressFromPublicKey } from './crypto.ts';
import { cleanText, writeFileAtomic } from './safefile.ts';
import { COINBASE, type Tx } from './tx.ts';

const HEX64 = /^[0-9a-f]{64}$/;
const MEMO = /^seal ([0-9a-f]{64})$/;
/** Longest text that can be sealed as it is; anything longer can be sealed as a file. */
export const SEAL_TEXT_MAX = 2_000;
const BOOK_MAX = 5_000;

const sha256hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

/** Text as it's sealed, so that a copy pasted from a message gives the same fingerprint. */
export const cleanSealText = (s: string) => s.replace(/\r\n?/g, '\n').trim().normalize('NFC');
export const textFingerprint = (s: string) => sha256hex(cleanSealText(s));
/** What goes into the chain: `sha256` is the file's own fingerprint, `secret` 32 hex digits. */
export const sealMark = (sha256: string, secret: string) => sha256hex(`groat-seal-1:${secret}:${sha256}`);
export const sealMemo = (mark: string) => `seal ${mark}`;
export const sealCode = (txid: string, secret: string) => `${txid}.${secret}`;

/** Finds the code in whatever was pasted: the code alone, a link that ends in it, or a whole message around it. */
export function parseSealCode(raw: unknown): { txid: string; secret: string } | null {
  const m = /(?:^|[^0-9a-f])([0-9a-f]{64})\.([0-9a-f]{32})(?![0-9a-f])/i.exec(typeof raw === 'string' ? raw : '');
  return m && { txid: m[1].toLowerCase(), secret: m[2].toLowerCase() };
}

export interface FoundSeal {
  mark: string;
  by: string;
  /** null: still waiting for a block */
  height: number | null;
  time: number | null;
  /** its date counts (see sealedAt) */
  settled: boolean;
  confirmations: number;
}

/** The mark a transaction carries, if it is a seal. */
export function markOf(tx: Tx): string | null {
  return tx.from === COINBASE ? null : MEMO.exec(tx.memo)?.[1] ?? null;
}

/** Blocks that must follow a seal before its date counts. */
export const SEAL_SETTLE = 100;

/**
 * Where a transaction is in the chain and by when it was there, or null. The rules let a miner put an old time on a
 * block, above all after a pause in mining, so a seal's own block can't be trusted with its date. The latest time among
 * the thousand blocks before it, itself and the hundred after it is used instead: to make something look older,
 * somebody would have to mine all of those hundred themselves. `settled` says whether they are there yet.
 */
export function sealedAt(chain: Chain, txid: string): { height: number; time: number; settled: boolean } | null {
  const height = chain.txIndex.get(txid)?.height;
  if (height === undefined) return null;
  let time = 0;
  for (let h = Math.max(0, height - 1_000); h <= Math.min(chain.height, height + SEAL_SETTLE); h++) time = Math.max(time, chain.timeAt(h));
  return { height, time, settled: chain.height >= height + SEAL_SETTLE };
}

/** The seal in transaction `txid`, or null. */
export function findSeal(chain: Chain, txid: string): FoundSeal | null {
  if (!HEX64.test(txid)) return null;
  const loc = chain.txIndex.get(txid);
  const tx = loc ? chain.txAt(loc.height, loc.index) : chain.mempool.get(txid);
  const mark = tx && markOf(tx);
  if (!mark) return null;
  const by = addressFromPublicKey(tx.from);
  if (!loc) return { mark, by, height: null, time: null, settled: false, confirmations: 0 };
  return { mark, by, ...sealedAt(chain, txid)!, confirmations: chain.height - loc.height + 1 };
}

export interface Seal { txid: string; secret: string; sha256: string; name: string; text?: string; made: number }

/** A file name fit to show and keep: no invisible characters, and if it's very long, shortened in the middle. */
export function sealName(raw: unknown): string {
  const s = [...String(raw ?? '').replace(/[\p{Cc}\p{Cs}\p{Co}\p{Cn}\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu, '').trim()];
  return (s.length > 200 ? [...s.slice(0, 150), '…', ...s.slice(-49)] : s).join('') || 'File';
}

const isSeal = (s: any): s is Seal => !!s && HEX64.test(s.txid) && HEX64.test(s.sha256) && /^[0-9a-f]{32}$/.test(s.secret)
  && typeof s.name === 'string' && Number.isFinite(s.made) && (s.text === undefined || typeof s.text === 'string');

const isLockedBook = (v: any): v is { lock: { iv: string; tag: string; data: string } } =>
  !!v && typeof v.lock?.iv === 'string' && typeof v.lock?.tag === 'string' && typeof v.lock?.data === 'string';

/** How the wallet lets the seal list use its password: locked, no password, or the AES key while unlocked. */
export interface SealAccess {
  locked(): boolean;
  key(): Buffer | null;
}

const OPEN: SealAccess = { locked: () => false, key: () => null };

function lockList(list: Seal[], key: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(JSON.stringify(list), 'utf8'), c.final()]);
  return JSON.stringify({ version: 1, lock: { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') } }, null, 1);
}

function unlockList(value: { lock: { iv: string; tag: string; data: string } }, key: Buffer): Seal[] {
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(value.lock.iv, 'base64'), { authTagLength: 16 });
  d.setAuthTag(Buffer.from(value.lock.tag, 'base64'));
  const list = JSON.parse(cleanText(Buffer.concat([d.update(Buffer.from(value.lock.data, 'base64')), d.final()]).toString('utf8')));
  if (!Array.isArray(list) || list.some((s) => !isSeal(s))) throw new Error('damaged');
  return list;
}

const looksPlain = (text: string) => {
  try { return Array.isArray(JSON.parse(cleanText(text))); } catch { return false; }
};

/**
 * The owner's own seals. The secrets are only here and wherever the owner keeps the codes: the 24 words can't bring
 * them back. So a file that is there but can't be read is never replaced, and a damaged one is kept beside it.
 * If the wallet has a password, the list is locked with the same key and stays hidden until the wallet is unlocked.
 */
export class SealBook {
  private readonly file: string;
  private readonly access: SealAccess;
  private list: Seal[] = [];
  /** What the owner should know: the list came from a backup, or can't be read at all right now. */
  problem: string | null = null;
  private unreadable = false;
  private hidden = false;

  constructor(file: string, access: SealAccess = OPEN) {
    this.file = file;
    this.access = access;
    this.load();
  }

  /** After the wallet is locked, unlocked, or given a new password. */
  sync() {
    if (this.access.locked()) {
      this.list = [];
      this.hidden = true;
      this.unreadable = false;
      this.problem = existsSync(this.file) || existsSync(`${this.file}.bak`) ? 'unlock the wallet to see your seals' : null;
      return;
    }
    // Unlocking reads the file again. A new password rewrites the list already in memory: the old key is gone.
    if (this.hidden || this.unreadable) this.load();
    if (!this.unreadable && !this.hidden) this.save();
  }

  private load() {
    this.unreadable = false;
    this.hidden = false;
    this.problem = null;
    if (this.access.locked()) {
      this.list = [];
      this.hidden = true;
      this.problem = existsSync(this.file) || existsSync(`${this.file}.bak`) ? 'unlock the wallet to see your seals' : null;
      return;
    }
    const key = this.access.key();
    for (const f of [this.file, `${this.file}.bak`]) {
      let text: string;
      try { text = readFileSync(f, 'utf8'); } catch (e: any) {
        if (e?.code === 'ENOENT') continue;
        // Another program (antivirus, backup) has it open, or it's not ours to read. Going on without it could lose it.
        this.unreadable = true;
        this.list = [];
        this.problem = `your seals can't be read at the moment (${e?.code ?? e}). They're still in ${f}: close other programs that may be using it`;
        return;
      }
      let value: unknown = null;
      try { value = JSON.parse(cleanText(text)); } catch { /* damaged */ }
      if (isLockedBook(value)) {
        if (!key) {
          this.list = [];
          this.problem = 'your seals are locked with a wallet password that is no longer on this wallet';
          return;
        }
        try {
          this.list = unlockList(value, key);
          if (f !== this.file) {
            this.problem = 'your list of seals was damaged and came back from its backup: the newest one may be missing';
            this.repair();
          }
          return;
        } catch { /* try the backup, or keep the damaged file */ }
      } else if (Array.isArray(value)) {
        this.list = value.filter(isSeal);
        if (f !== this.file) this.problem = 'your list of seals was damaged and came back from its backup: the newest one may be missing';
        if (this.list.length === value.length) {
          if (f !== this.file || key) this.repair();
          return;
        }
      }
      // A locked file that will not open is left alone: rewriting it could throw the secrets away.
      if (isLockedBook(value)) {
        this.problem = 'your list of seals could not be opened with this wallet password';
        continue;
      }
      // Something in it couldn't be used: keep it as it is, for whoever tries to rescue it.
      const kept = `${f}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      try { copyFileSync(f, kept); } catch { /* the disk may be full */ }
      this.problem = `your list of seals was damaged. The damaged file is kept as ${kept}`;
      if (Array.isArray(value)) return this.repair();
    }
  }

  /** Puts what could be read back in place, so the next start doesn't find the same damage again. */
  private repair() {
    try { this.save(); } catch { /* the disk may be full: next time */ }
  }

  get seals(): readonly Seal[] {
    if (this.unreadable || this.hidden !== this.access.locked()) this.load();
    return this.list;
  }

  private save() {
    if (this.access.locked()) throw new Error('unlock the wallet to see your seals');
    const key = this.access.key();
    const body = key ? lockList(this.list, key) : JSON.stringify(this.list, null, 1);
    writeFileAtomic(this.file, body, { mode: 0o600, backup: true });
    // A password must not leave the previous plain copy sitting beside the locked file.
    const bak = `${this.file}.bak`;
    if (key && existsSync(bak)) {
      try { if (looksPlain(readFileSync(bak, 'utf8'))) writeFileAtomic(bak, body, { mode: 0o600 }); } catch { /* next save */ }
    }
  }

  /**
   * Seals `what`. `pay` signs and sends the payment, and must call `keep` with its id before sending it: the secret has
   * to be on the disk first, or a power cut in between would leave a seal nobody can ever open.
   */
  make(what: { sha256: string; name: string; text?: string }, pay: (memo: string, keep: (txid: string) => void) => void): Seal {
    if (this.seals.length >= BOOK_MAX) throw new Error(`this wallet already keeps ${BOOK_MAX.toLocaleString('en-GB')} seals`);
    if (this.unreadable || this.hidden) throw new Error(this.problem!);
    const secret = randomBytes(16).toString('hex');
    let seal: Seal | undefined;
    try {
      pay(sealMemo(sealMark(what.sha256, secret)), (txid) => {
        seal = { txid, secret, ...what, made: Math.floor(Date.now() / 1000) };
        this.list.push(seal);
        this.save();
      });
    } catch (e) {
      if (seal) try { this.remove(seal.txid); } catch { /* it stays in the file, marked as not in the chain */ } // nothing was sent
      throw e;
    }
    return seal!;
  }

  /** Forgets one. Only for seals that never got into the chain. */
  remove(txid: string) {
    if (this.unreadable || this.hidden) throw new Error(this.problem!);
    this.list = this.list.filter((s) => s.txid !== txid);
    this.save();
  }
}
