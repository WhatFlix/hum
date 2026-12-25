import { CHAIN_ID, COIN, MAX_MEMO_LENGTH, STEP_TEXT_MAX, STEPS } from './config.ts';
import { isPublicKey, isValidAddress, sha256, signMessage, verifySignature, type KeyPair } from './crypto.ts';

/**
 * Account-model transaction. `from` is the sender's ML-DSA-65 public key (base64) or "coinbase"
 * for the miner reward. `nonce` must equal the sender's count of previous
 * transactions, which stops replays. Amounts are integer base units.
 */
export interface Tx {
  from: string;
  to: string;
  amount: number;
  fee: number;
  nonce: number;
  memo: string;
  sig: string;
  /** Something other than a payment, as text (safe.ts, pots.ts). `to` is then the sender's own address, and the amount goes into a pot. */
  step?: string;
}

export const COINBASE = 'coinbase';

/** The bytes that get signed. The txid is the hash of this, so it doesn't depend on the signature. */
export function txPayload(tx: Tx): Buffer {
  const fields = [CHAIN_ID, tx.from, tx.to, tx.amount, tx.fee, tx.nonce, tx.memo];
  if (STEPS && tx.step !== undefined) fields.push(tx.step);
  return Buffer.from(JSON.stringify(fields));
}

export function txId(tx: Tx): string {
  return sha256(txPayload(tx)).toString('hex');
}

export function signTx(unsigned: Omit<Tx, 'sig'>, keys: KeyPair): Tx {
  const tx: Tx = { ...unsigned, sig: '' };
  tx.sig = signMessage(txPayload(tx), keys);
  return tx;
}

const isUnits = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/** Copies only the known fields, so stray properties never end up in a block. */
export function normalizeTx(raw: any): Tx {
  // Anything that isn't a plain string or number becomes null (and fails checkTx), so crafted values such as
  // deeply nested arrays can never reach JSON.stringify in txPayload and throw.
  const str = (v: unknown) => (typeof v === 'string' ? v : null) as string;
  const num = (v: unknown) => (typeof v === 'number' ? v : null) as number;
  return {
    from: str(raw?.from),
    to: str(raw?.to),
    amount: num(raw?.amount),
    fee: num(raw?.fee),
    nonce: num(raw?.nonce),
    memo: str(raw?.memo ?? ''),
    sig: str(raw?.sig ?? ''),
    // On the real chain it's dropped like any stray property, as every node there does: refusing it would
    // let a miner add one to a good block and split the network.
    ...(STEPS && raw?.step !== undefined ? { step: str(typeof raw.step === 'string' && raw.step.length > STEP_TEXT_MAX ? null : raw.step) } : {}),
  };
}

/** Stateless checks: field types, address format, signature. Returns an error message or null. */
export function checkTx(tx: Tx): string | null {
  if (!isValidAddress(tx.to)) return 'invalid recipient address';
  if (!isUnits(tx.amount)) return 'invalid amount';
  if (!isUnits(tx.fee)) return 'invalid fee';
  if (!isUnits(tx.nonce)) return 'invalid nonce';
  if (typeof tx.memo !== 'string' || tx.memo.length > MAX_MEMO_LENGTH) return `memo must be at most ${MAX_MEMO_LENGTH} characters`;
  if (tx.from === COINBASE) return tx.sig === '' && tx.fee === 0 && tx.step === undefined ? null : 'malformed coinbase';
  if (tx.step !== undefined && !STEPS) return 'this chain has only payments';
  if (tx.amount <= 0 && tx.step === undefined) return 'amount must be positive';
  if (!isPublicKey(tx.from)) return 'invalid sender public key (must be ML-DSA-65)';
  if (!verifySignature(txPayload(tx), tx.sig, tx.from)) return 'bad signature';
  return null;
}

/** "1.5" → 150000000. Strict: up to 8 decimals, no exponents or signs. */
export function parseCoins(s: unknown): number | null {
  const str = String(s ?? '').trim();
  const m = /^(\d{1,8})(?:\.(\d{1,8}))?$/.exec(str);
  if (!m) return null;
  const units = Number(m[1]) * COIN + Number((m[2] ?? '').padEnd(8, '0'));
  return Number.isSafeInteger(units) ? units : null;
}

export function formatCoins(units: number): string {
  const whole = Math.floor(units / COIN);
  const frac = String(units % COIN).padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}
