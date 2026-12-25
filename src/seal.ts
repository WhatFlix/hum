// Seals: proof that something existed, without showing it to anyone.
//
// A seal is a tiny payment with the memo "seal <64 hex>". The hex is a fingerprint of the file (or text) mixed with a
// secret, so nobody can tell from the chain what was sealed, or test guesses. Later the owner shows the file and the
// seal code (transaction id and secret). Anyone can then work out the same fingerprint and see since when it's been in
// the chain. The file itself never leaves the computer it's on. None of this changes what makes a block valid.
import { createHash, randomBytes } from 'node:crypto';
import type { Chain } from './chain.ts';
import { addressFromPublicKey } from './crypto.ts';
import { readJsonSafe, writeFileAtomic } from './safefile.ts';
import { COINBASE, type Tx } from './tx.ts';

const HEX64 = /^[0-9a-f]{64}$/;
const MEMO = /^seal ([0-9a-f]{64})$/;
/** Longest text that can be sealed as it is; anything longer can be sealed as a file. */
export const SEAL_TEXT_MAX = 2_000;
const BOOK_MAX = 1_000;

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
  const m = /(?<![0-9a-f])([0-9a-f]{64})\.([0-9a-f]{32})(?![0-9a-f])/i.exec(typeof raw === 'string' ? raw : '');
  return m && { txid: m[1].toLowerCase(), secret: m[2].toLowerCase() };
}

export interface FoundSeal {
  mark: string;
  by: string;
  /** null: still waiting for a block */
  height: number | null;
  time: number | null;
  confirmations: number;
}

/** The mark a transaction carries, if it is a seal. */
export function markOf(tx: Tx): string | null {
  return tx.from === COINBASE ? null : MEMO.exec(tx.memo)?.[1] ?? null;
}

/**
 * Where and since when a transaction is in the chain, or null. Its time is the latest among its block and the thousand before it: a miner
 * can put an early time on a block of its own, but not on everyone else's, so a seal can't be made to look older.
 */
export function sealedAt(chain: Chain, txid: string): { height: number; time: number } | null {
  const height = chain.txIndex.get(txid)?.height;
  if (height === undefined) return null;
  let time = 0;
  for (let h = height; h >= Math.max(0, height - 1_000); h--) time = Math.max(time, chain.timeAt(h));
  return { height, time };
}

/** The seal in transaction `txid`, or null. */
export function findSeal(chain: Chain, txid: string): FoundSeal | null {
  if (!HEX64.test(txid)) return null;
  const loc = chain.txIndex.get(txid);
  const tx = loc ? chain.txAt(loc.height, loc.index) : chain.mempool.get(txid);
  const mark = tx && markOf(tx);
  if (!mark) return null;
  const by = addressFromPublicKey(tx.from);
  if (!loc) return { mark, by, height: null, time: null, confirmations: 0 };
  return { mark, by, ...sealedAt(chain, txid)!, confirmations: chain.height - loc.height + 1 };
}

export interface Seal { txid: string; secret: string; sha256: string; name: string; text?: string; made: number }

/** The owner's own seals. The secrets are only here and wherever the owner keeps the codes. */
export class SealBook {
  private readonly file: string;
  readonly seals: Seal[];

  constructor(file: string) {
    this.file = file;
    const { value } = readJsonSafe<unknown>(file, []);
    this.seals = (Array.isArray(value) ? value : []).filter((s) => s && HEX64.test(s.txid) && HEX64.test(s.sha256)
      && /^[0-9a-f]{32}$/.test(s.secret) && typeof s.name === 'string' && Number.isFinite(s.made) && (s.text === undefined || typeof s.text === 'string'));
  }

  private save() {
    writeFileAtomic(this.file, JSON.stringify(this.seals, null, 1), { mode: 0o600, backup: true });
  }

  /**
   * Seals `what`. `pay` signs and sends the payment, and must call `keep` with its id before sending it: the secret has
   * to be on the disk first, or a power cut in between would leave a seal nobody can ever open.
   */
  make(what: { sha256: string; name: string; text?: string }, pay: (memo: string, keep: (txid: string) => void) => void): Seal {
    if (this.seals.length >= BOOK_MAX) throw new Error(`this wallet already keeps ${BOOK_MAX.toLocaleString('en-GB')} seals`);
    const secret = randomBytes(16).toString('hex');
    let seal: Seal | undefined;
    try {
      pay(sealMemo(sealMark(what.sha256, secret)), (txid) => {
        seal = { txid, secret, ...what, made: Math.floor(Date.now() / 1000) };
        this.seals.push(seal);
        this.save();
      });
    } catch (e) {
      if (seal) { // nothing was sent
        this.seals.splice(this.seals.indexOf(seal), 1);
        try { this.save(); } catch { /* it stays in the file, marked as not in the chain */ }
      }
      throw e;
    }
    return seal!;
  }
}
