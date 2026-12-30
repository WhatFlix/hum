// Groat's own zip files. Writing: the same files always give the same zip, byte for byte, so two people can build a
// release on their own and compare. Reading: only zips laid out exactly the way this file writes them, because the
// tricks that fool an unzipper (links, "..", two files with one name, hidden extra data) all need something else.
import { promisify } from 'node:util';
import { crc32, deflateRaw, inflateRaw } from 'node:zlib';

const deflate = promisify(deflateRaw);

export interface Entry { name: string; data: Buffer; exec?: boolean }

export const MAX_FILES = 5_000;
export const MAX_UNPACKED = 400_000_000;
/** The time stamped on every file: 20 December 2026, 00:00. */
const DATE = ((2026 - 1980) << 9) | (12 << 5) | 20;
const FLAGS = 0x0800; // names are UTF-8
const FILE = 0o100644, PROGRAM = 0o100755;
/** Windows keeps these names for devices, whatever comes after the first dot. */
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com\d|lpt\d)$/i;

/** Why a file name can't be in a Groat zip, or null if it's fine on Windows, Mac and Linux. */
export function badName(name: string): string | null {
  if (!name || name.length > 200) return 'its length';
  if (!/^[A-Za-z0-9@._+ /-]+$/.test(name)) return 'a character in it'; // so no \, no drive letter, no control characters
  for (const part of name.split('/')) {
    if (!part || part === '.' || part === '..') return 'where it points';
    if (part.length > 100 || /^ |[ .]$/.test(part)) return 'a space or dot at its end';
    if (RESERVED.test(part.split('.')[0].trim())) return 'a name Windows keeps for itself';
  }
  return null;
}

/** Refuses names that would clash once unpacked: Windows and Mac don't tell "A" from "a", and a file can't also be a folder. */
function checkNames(names: string[]) {
  const files = new Set<string>(), folders = new Set<string>();
  for (const name of names) {
    const why = badName(name);
    if (why) throw new Error(`the zip holds a file that isn't allowed, because of ${why}: ${JSON.stringify(name.slice(0, 100))}`);
    const n = name.toLowerCase();
    if (files.has(n)) throw new Error(`the zip holds ${name} twice`);
    files.add(n);
    for (let i = n.indexOf('/'); i >= 0; i = n.indexOf('/', i + 1)) folders.add(n.slice(0, i));
  }
  for (const f of files) if (folders.has(f)) throw new Error(`the zip holds ${f} as a file and as a folder`);
}

const byName = (a: Entry, b: Entry) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** Packs files into one top-level folder. */
export async function writeZip(entries: Entry[], folder: string): Promise<Buffer> {
  const all = entries.map((e) => ({ ...e, name: `${folder}/${e.name}` })).sort(byName);
  checkNames(all.map((e) => e.name));
  if (all.length > MAX_FILES || all.reduce((n, e) => n + e.data.length, 0) > MAX_UNPACKED) throw new Error('too much for one Groat zip');
  // Compress on zlib's worker threads, so a running node keeps serving while a package is built.
  const packs = await Promise.all(all.map((e) => deflate(e.data, { level: 9 })));
  const parts: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [i, e] of all.entries()) {
    const name = Buffer.from(e.name), packed = packs[i];
    const local = localHeader(name.length, crc32(e.data), packed.length, e.data.length);
    parts.push(local, name, packed);
    central.push(centralHeader(name.length, crc32(e.data), packed.length, e.data.length, e.exec ? PROGRAM : FILE, offset), name);
    offset += local.length + name.length + packed.length;
  }
  const cd = Buffer.concat(central);
  return Buffer.concat([...parts, cd, endRecord(all.length, cd.length, offset)]);
}

function localHeader(nameLength: number, crc: number, packed: number, size: number): Buffer {
  const b = Buffer.alloc(30);
  b.writeUInt32LE(0x04034b50, 0); b.writeUInt16LE(20, 4); b.writeUInt16LE(FLAGS, 6); b.writeUInt16LE(8, 8);
  b.writeUInt16LE(DATE, 12); b.writeUInt32LE(crc, 14); b.writeUInt32LE(packed, 18); b.writeUInt32LE(size, 22); b.writeUInt16LE(nameLength, 26);
  return b;
}

function centralHeader(nameLength: number, crc: number, packed: number, size: number, mode: number, offset: number): Buffer {
  const b = Buffer.alloc(46);
  b.writeUInt32LE(0x02014b50, 0); b.writeUInt16LE((3 << 8) | 20, 4); b.writeUInt16LE(20, 6); b.writeUInt16LE(FLAGS, 8); b.writeUInt16LE(8, 10);
  b.writeUInt16LE(DATE, 14); b.writeUInt32LE(crc, 16); b.writeUInt32LE(packed, 20); b.writeUInt32LE(size, 24); b.writeUInt16LE(nameLength, 28);
  b.writeUInt32LE((mode << 16) >>> 0, 38); b.writeUInt32LE(offset, 42);
  return b;
}

function endRecord(files: number, length: number, offset: number): Buffer {
  const b = Buffer.alloc(22);
  b.writeUInt32LE(0x06054b50, 0); b.writeUInt16LE(files, 8); b.writeUInt16LE(files, 10); b.writeUInt32LE(length, 12); b.writeUInt32LE(offset, 16);
  return b;
}

/** Unpacks exactly `size` bytes, using all of `packed`: a "bomb" that grows past what it says is stopped as it grows. */
function unpack(packed: Buffer, size: number): Promise<Buffer> {
  return new Promise((done, fail) => {
    inflateRaw(packed, { maxOutputLength: Math.max(1, size), info: true }, (e, r: any) => {
      if (e) return fail(new Error('a file in the zip is damaged, or bigger than it says'));
      if (r.buffer.length !== size || r.engine.bytesWritten !== packed.length) return fail(new Error('a file in the zip has the wrong size'));
      done(r.buffer);
    });
  });
}

/** Reads a zip written by writeZip. Every header is compared with the one writeZip would have made, so anything else is refused. */
export async function readZip(zip: Buffer, folder: string): Promise<Entry[]> {
  const odd = () => new Error("the zip isn't laid out like a Groat zip");
  if (zip.length < 22) throw odd();
  const end = zip.length - 22;
  const count = zip.readUInt16LE(end + 10), length = zip.readUInt32LE(end + 12), start = zip.readUInt32LE(end + 16);
  if (!zip.subarray(end).equals(endRecord(count, length, start)) || start + length !== end || !count || count > MAX_FILES) throw odd();
  const found: { name: string; exec: boolean; crc: number; size: number; from: number; to: number }[] = [];
  let p = start, offset = 0, total = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > end) throw odd();
    const crc = zip.readUInt32LE(p + 16), packed = zip.readUInt32LE(p + 20), size = zip.readUInt32LE(p + 24), n = zip.readUInt16LE(p + 28), mode = zip.readUInt16LE(p + 40);
    if (p + 46 + n > end) throw odd();
    if (mode !== FILE && mode !== PROGRAM) throw new Error("the zip holds a link or something else that isn't a plain file");
    const name = zip.subarray(p + 46, p + 46 + n);
    const from = offset + 30 + n, to = from + packed;
    if (to > start || !zip.subarray(p, p + 46).equals(centralHeader(n, crc, packed, size, mode, offset))
      || !zip.subarray(offset, offset + 30).equals(localHeader(n, crc, packed, size)) || !zip.subarray(offset + 30, from).equals(name)) throw odd();
    if ((total += size) > MAX_UNPACKED) throw new Error('the zip would unpack to far more than a Groat should be');
    found.push({ name: name.toString('latin1'), exec: mode === PROGRAM, crc, size, from, to });
    offset = to;
    p += 46 + n;
  }
  if (p !== end || offset !== start) throw odd(); // nothing in between, nothing left over
  checkNames(found.map((f) => f.name));
  const out: Entry[] = [];
  for (const f of found) {
    if (!f.name.startsWith(`${folder}/`)) throw new Error(`the zip holds something outside its ${folder} folder`);
    const data = await unpack(zip.subarray(f.from, f.to), f.size);
    if (crc32(data) !== f.crc) throw new Error(`${f.name} in the zip is damaged`);
    out.push({ name: f.name.slice(folder.length + 1), data, exec: f.exec });
  }
  return out;
}
