// Post-quantum cryptography.
//
// Signatures use ML-DSA-65 (NIST FIPS 204, "Dilithium"), a lattice-based scheme designed to
// stay secure against quantum computers, which would break the elliptic-curve (ECDSA)
// signatures that Bitcoin and our v1 chain used. Hashing (addresses, transaction ids,
// proof of work) uses SHA-256, which quantum computers only weaken to ~128-bit security.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { ADDRESS_PREFIX } from './config.ts';

export const SIGNATURE_SCHEME = 'ML-DSA-65';
const KEY_TYPE = 'ml-dsa-65';
/** Sizes fixed by FIPS 204 for ML-DSA-65 (public key in SPKI DER wrapping). */
export const PUBLIC_KEY_BYTES = 1974;
export const SIGNATURE_BYTES = 3309;

export function sha256(data: Buffer | Uint8Array | string): Buffer {
  return createHash('sha256').update(data).digest();
}

/** ML-DSA-65 key pair, base64: publicKey is SPKI DER, privateKey is PKCS#8 DER. */
export interface KeyPair {
  publicKey: string;
  privateKey: string;
}

const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function decodeB64(s: unknown, bytes: number): Buffer | null {
  if (typeof s !== 'string' || !B64_RE.test(s)) return null;
  const buf = Buffer.from(s, 'base64');
  return buf.length === bytes && buf.toString('base64') === s ? buf : null; // canonical encoding only
}

/** Parses a public key, accepting nothing but a well-formed ML-DSA-65 key. */
function publicKeyObject(pub: unknown): KeyObject | null {
  const der = decodeB64(pub, PUBLIC_KEY_BYTES);
  if (!der) return null;
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    return key.asymmetricKeyType === KEY_TYPE ? key : null; // never fall back to a weaker key type
  } catch {
    return null;
  }
}

export function isPublicKey(s: unknown): s is string {
  return publicKeyObject(s) !== null;
}

export function generateKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync(KEY_TYPE);
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}

/** Signs with ML-DSA-65; returns the signature as base64. */
export function signMessage(message: Buffer, keys: KeyPair): string {
  const key = createPrivateKey({ key: Buffer.from(keys.privateKey, 'base64'), format: 'der', type: 'pkcs8' });
  if (key.asymmetricKeyType !== KEY_TYPE) throw new Error('wallet key is not an ML-DSA-65 key');
  return sign(null, message, key).toString('base64');
}

export function verifySignature(message: Buffer, sig: unknown, pub: unknown): boolean {
  const key = publicKeyObject(pub);
  const sigBytes = decodeB64(sig, SIGNATURE_BYTES);
  if (!key || !sigBytes) return false;
  try {
    return verify(null, message, key, sigBytes);
  } catch {
    return false;
  }
}

/**
 * Address = prefix + hex(32-byte SHA-256 of the public key + 4-byte checksum).
 * The full 256-bit hash keeps addresses at ~128-bit security even against quantum search,
 * and the checksum catches typos.
 */
export function addressFromHash(hash32: Buffer): string {
  const checksum = sha256(hash32).subarray(0, 4);
  return ADDRESS_PREFIX + Buffer.concat([hash32, checksum]).toString('hex');
}

export function addressFromPublicKey(pub: string): string {
  return addressFromHash(sha256(Buffer.from(pub, 'base64')));
}

const ADDRESS_RE = new RegExp(`^${ADDRESS_PREFIX}[0-9a-f]{72}$`);

export function isValidAddress(a: unknown): a is string {
  if (typeof a !== 'string' || !ADDRESS_RE.test(a)) return false;
  const raw = Buffer.from(a.slice(ADDRESS_PREFIX.length), 'hex');
  return sha256(raw.subarray(0, 32)).subarray(0, 4).equals(raw.subarray(32));
}

/** The genesis block's first transaction pays this unspendable address (nobody has its key). */
export const BURN_ADDRESS = addressFromHash(Buffer.alloc(32));
