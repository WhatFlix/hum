// What makes a Groat release genuine: a small text file called RELEASE, signed with at least two of three keys.
//
//   groat-release-1
//   chain groat-1
//   number 7
//   version 1.7.0
//   commit <the exact source it was built from>
//   zip Groat.zip <size> <SHA-256>
//   zip Groat-Windows.zip <size> <SHA-256>
//   node 24.11.0 linux-x64 <SHA-256 of nodejs.org's download for servers>
//   node 24.11.0 linux-arm64 <SHA-256>
//
// Beside it are the signatures, RELEASE.a.sig, RELEASE.b.sig and RELEASE.r.sig (Ed25519, 64 bytes). Someone who takes over
// the GitHub account can publish anything there, but can't sign it: the keys never go near GitHub or a mining PC.
// server/setup.sh checks the same file with openssl. The tool for making and signing one is src/release-tool.ts.
//
// Replacing a key. Each list of keys has a number. A new list is a file of its own, signed with two keys of the list before it:
//
//   groat-keys-1
//   chain groat-1
//   list 2
//   key a MCow...
//   key b MCow...
//   key r MCow...
//
// Every later release carries all of them, KEYS.2, KEYS.3 and so on, with their signatures (KEYS.2.a.sig). So a PC that was
// off for a year goes from the list it knows to the newest one, step by step, and nobody has to remember who missed what.
// (The other way, signing with two old keys "for long enough", ends the day a second key is replaced.)
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { CHAIN_ID } from './config.ts';

export interface ReleaseKey { name: string; key: string }

/**
 * The public halves of the signing keys, as `npm run release -- new-key` prints them:
 *   { name: 'a', key: 'MCowBQYDK2VwAyEA...' },
 * Three keys, kept in three different places. While there are fewer than two, nothing can be installed. The same keys go in
 * PINNED_KEYS in server/setup.sh: `npm run release -- new-list` prints them the way it wants them.
 */
export const RELEASE_KEYS: readonly ReleaseKey[] = [];
/** The number of the list above. It goes up by one each time a key in it is replaced. */
export const KEY_LIST = 1;

export const NEEDED = 2;
export const KEY_NAMES = ['a', 'b', 'r'];
export const ZIPS = ['Groat.zip', 'Groat-Windows.zip'] as const;
/** How far the number may jump at once, so that nobody can use up the numbers and block every later release. */
export const MAX_JUMP = 100;
/** Three days between a PC first seeing a release and installing it: time for the owner to notice one they didn't make. */
export const WAIT_MS = 3 * 86_400_000;
export const MAX_ZIP = 250_000_000;

export interface ReleaseFile { size: number; sha256: string }
export interface Release {
  number: number;
  version: string;
  commit: string;
  zips: Record<(typeof ZIPS)[number], ReleaseFile>;
  node: { version: string; x64: string; arm64: string };
}

export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
/** A fingerprint in groups of four, to read aloud. */
export const spoken = (hash: string) => hash.toUpperCase().replace(/(.{4})(?=.)/g, '$1 ');

const NUMBER = '[1-9][0-9]{0,8}', PART = '(?:0|[1-9][0-9]{0,3})', HASH = '[0-9a-f]{64}';
const VERSION = `${PART}\\.${PART}\\.${PART}`;
const RELEASE = new RegExp(`^groat-release-1\nchain ${CHAIN_ID}\nnumber (${NUMBER})\nversion (${VERSION})\ncommit ([0-9a-f]{40})\n`
  + `zip Groat\\.zip (${NUMBER}) (${HASH})\nzip Groat-Windows\\.zip (${NUMBER}) (${HASH})\n`
  + `node (${VERSION}) linux-x64 (${HASH})\nnode (${VERSION}) linux-arm64 (${HASH})\n$`);

/** Reads a RELEASE file. There's exactly one way to write each one: anything else is refused, not guessed at. */
export function parseRelease(bytes: Buffer): Release {
  const m = bytes.length <= 2_000 && bytes.every((b) => b === 10 || (b >= 32 && b < 127)) ? RELEASE.exec(bytes.toString('latin1')) : null;
  if (!m || m[0].length !== bytes.length || m[8] !== m[10]) throw new Error("the RELEASE file isn't written the way it should be");
  const zip = (size: string, hash: string): ReleaseFile => {
    if (Number(size) > MAX_ZIP) throw new Error('the RELEASE file names a zip that is far too big');
    return { size: Number(size), sha256: hash };
  };
  return {
    number: Number(m[1]), version: m[2], commit: m[3],
    zips: { 'Groat.zip': zip(m[4], m[5]), 'Groat-Windows.zip': zip(m[6], m[7]) },
    node: { version: m[8], x64: m[9], arm64: m[11] },
  };
}

export function formatRelease(r: Release): Buffer {
  const text = ['groat-release-1', `chain ${CHAIN_ID}`, `number ${r.number}`, `version ${r.version}`, `commit ${r.commit}`,
    ...ZIPS.map((z) => `zip ${z} ${r.zips[z].size} ${r.zips[z].sha256}`),
    `node ${r.node.version} linux-x64 ${r.node.x64}`, `node ${r.node.version} linux-arm64 ${r.node.arm64}`, ''].join('\n');
  const bytes = Buffer.from(text);
  parseRelease(bytes); // never writes one that wouldn't be accepted
  return bytes;
}

/** An Ed25519 public key as pinned above, or null. Only its one proper spelling counts, so one key can't pass for two. */
export function readKey(text: string): KeyObject | null {
  if (!/^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/.test(text)) return null;
  const der = Buffer.from(text, 'base64');
  if (der.toString('base64') !== text) return null;
  try { return createPublicKey({ key: der, format: 'der', type: 'spki' }); } catch { return null; }
}

/** The pinned keys, each different one once. Empty if there are too few for any release to be accepted. */
export function usableKeys(keys: readonly ReleaseKey[] = RELEASE_KEYS): { name: string; key: KeyObject }[] {
  const all = new Map<string, { name: string; key: KeyObject }>();
  for (const k of keys) { const key = readKey(k.key); if (key && !all.has(k.key)) all.set(k.key, { name: k.name, key }); }
  return all.size >= NEEDED ? [...all.values()] : [];
}

export const NO_KEYS = "updates aren't set up yet: this Groat doesn't know who may sign new versions";

/** The names of the different pinned keys that signed exactly these bytes. */
export function signers(bytes: Buffer, signatures: readonly Buffer[], keys: readonly ReleaseKey[] = RELEASE_KEYS): string[] {
  return usableKeys(keys).filter(({ key }) => signatures.some((s) => s.length === 64 && verify(null, bytes, key, s))).map((k) => k.name);
}

/** The release these bytes describe, if at least two different pinned keys signed them. Throws otherwise. */
export function verifyRelease(bytes: Buffer, signatures: readonly Buffer[], keys: readonly ReleaseKey[] = RELEASE_KEYS): Release {
  if (!usableKeys(keys).length) throw new Error(NO_KEYS);
  const by = signers(bytes, signatures, keys);
  if (by.length < NEEDED) throw new Error(by.length ? 'only one of the three signing keys signed it, and it takes two' : "it isn't signed with Groat's signing keys");
  return parseRelease(bytes);
}

const KEYS = new RegExp(`^groat-keys-1\nchain ${CHAIN_ID}\nlist (${NUMBER})\nkey a (\\S+)\nkey b (\\S+)\nkey r (\\S+)\n$`);
/** Reads a list of keys. Like a RELEASE file, there's one way to write each. */
export function parseKeyList(bytes: Buffer): { list: number; keys: ReleaseKey[] } {
  const m = bytes.length <= 1_000 ? KEYS.exec(bytes.toString('latin1')) : null, keys = m ? KEY_NAMES.map((name, i) => ({ name, key: m[i + 2] })) : [];
  if (!m || m[0].length !== bytes.length || usableKeys(keys).length !== KEY_NAMES.length) throw new Error("the new list of signing keys isn't written the way it should be");
  return { list: Number(m[1]), keys };
}
export function formatKeyList(list: number, keys: readonly ReleaseKey[]): Buffer {
  const bytes = Buffer.from(['groat-keys-1', `chain ${CHAIN_ID}`, `list ${list}`, ...KEY_NAMES.map((n) => `key ${n} ${keys.find((k) => k.name === n)?.key}`), ''].join('\n'));
  parseKeyList(bytes);
  return bytes;
}
/** The keys on list `list`, if two different keys of the list before it, `keys`, signed it. Throws otherwise. */
export function nextKeys(bytes: Buffer, signatures: readonly Buffer[], keys: readonly ReleaseKey[], list: number): ReleaseKey[] {
  if (signers(bytes, signatures, keys).length < NEEDED) throw new Error("the new list of signing keys isn't signed with two of the old ones");
  const next = parseKeyList(bytes);
  if (next.list !== list) throw new Error("the new list of signing keys isn't the one it should be");
  return next.keys;
}

/** Throws unless `next` may follow `have`: a higher number, but not a huge jump. */
export function checkNumber(next: number, have: number) {
  if (!Number.isSafeInteger(next) || !Number.isSafeInteger(have) || next < 1 || have < 0) throw new Error("a release number isn't a number");
  if (next <= have) throw new Error("it isn't newer than the one you have");
  if (next > have + MAX_JUMP) throw new Error('its number is too far ahead to be right');
}

/** Throws unless `data` is exactly the zip the release names. */
export function checkZip(data: Buffer, want: ReleaseFile) {
  if (data.length !== want.size) throw new Error("the download doesn't have the size it should");
  if (sha256(data) !== want.sha256) throw new Error("the download isn't the file that was signed");
}
