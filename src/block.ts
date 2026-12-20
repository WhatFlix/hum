import { argon2, argon2Sync } from 'node:crypto';
import { POW } from './config.ts';
import { sha256 } from './crypto.ts';
import type { Tx } from './tx.ts';

/**
 * 80-byte header, all fields big-endian:
 *   version(4) prevHash(32) merkleRoot(32) time(4) bits(4) nonce(4)
 * The block's id is the SHA-256 of the header (cheap, used to link blocks).
 * Its proof of work is powHash(header) (memory-hard Argon2d), which must be <= the target.
 */
export interface BlockHeader {
  version: number;
  prevHash: string;
  merkleRoot: string;
  time: number;
  bits: number;
  nonce: number;
}

export interface Block {
  height: number;
  hash: string;
  header: BlockHeader;
  txs: Tx[];
}

export const ZERO_HASH = '0'.repeat(64);

export function serializeHeader(h: BlockHeader): Buffer {
  const b = Buffer.alloc(80);
  b.writeUInt32BE(h.version, 0);
  Buffer.from(h.prevHash, 'hex').copy(b, 4);
  Buffer.from(h.merkleRoot, 'hex').copy(b, 36);
  b.writeUInt32BE(h.time, 68);
  b.writeUInt32BE(h.bits, 72);
  b.writeUInt32BE(h.nonce, 76);
  return b;
}

export function hashHeader(h: BlockHeader): string {
  return sha256(serializeHeader(h)).toString('hex');
}

const POW_SALT = Buffer.from(POW.salt);

/** Memory-hard proof-of-work hash of a serialized header (~1-10 ms on a CPU). */
export function powHashBytes(header80: Buffer): Buffer {
  return argon2Sync(POW.algorithm, { message: header80, nonce: POW_SALT, parallelism: 1, tagLength: 32, memory: POW.memoryKiB, passes: POW.passes });
}

/** Same as powHashBytes, but on Node's worker pool so checking many blocks (syncing) doesn't freeze the node. */
export function powHashAsync(h: BlockHeader): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    argon2(POW.algorithm, { message: serializeHeader(h), nonce: POW_SALT, parallelism: 1, tagLength: 32, memory: POW.memoryKiB, passes: POW.passes },
      (err, out) => (err ? reject(err) : resolve(out))));
}

export function powHash(h: BlockHeader): string {
  return powHashBytes(serializeHeader(h)).toString('hex');
}

export function merkleRoot(txids: string[]): string {
  if (txids.length === 0) return ZERO_HASH;
  let level = txids.map((id) => Buffer.from(id, 'hex'));
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(sha256(Buffer.concat([level[i], level[i + 1] ?? level[i]])));
    }
    level = next;
  }
  return level[0].toString('hex');
}

// ---- Difficulty: compact "bits" encoding, same scheme as Bitcoin -----------

export function bitsToTarget(bits: number): bigint {
  const exponent = bits >>> 24;
  const mantissa = BigInt(bits & 0x007fffff);
  return exponent <= 3 ? mantissa >> BigInt(8 * (3 - exponent)) : mantissa << BigInt(8 * (exponent - 3));
}

/** Rounds down, so bitsToTarget(targetToBits(t)) <= t. */
export function targetToBits(target: bigint): number {
  let size = Math.ceil(target.toString(16).length / 2);
  let mantissa = size <= 3 ? target << BigInt(8 * (3 - size)) : target >> BigInt(8 * (size - 3));
  if (mantissa & 0x800000n) {
    mantissa >>= 8n;
    size++;
  }
  return ((size << 24) | Number(mantissa)) >>> 0;
}

export function targetHex(bits: number): string {
  return bitsToTarget(bits).toString(16).padStart(64, '0');
}

export function meetsTarget(hashHex: string, bits: number): boolean {
  return BigInt('0x' + hashHex) <= bitsToTarget(bits);
}

/** Expected number of hashes to find a block at this difficulty. */
export function workForBits(bits: number): bigint {
  return (1n << 256n) / (bitsToTarget(bits) + 1n);
}

/** Human difficulty: 1.0 = the easiest allowed target (~256 guesses). */
export function difficultyForBits(bits: number): number {
  return Number(workForBits(bits)) / 2 ** 8;
}
