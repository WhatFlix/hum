// Saving files so that a power cut can't leave them half-written.
//
// A plain writeFile that is cut off by a power failure can leave a file empty, cut short or full of
// zero bytes. Here every save goes to a temporary file first, is forced onto the disk (fsync), and only
// then replaces the real file in one step (rename). After a power cut you get either the old version or
// the new one, never a mix. Important files also keep a backup copy that loading falls back to.
import { appendFileSync, closeSync, copyFileSync, existsSync, fsyncSync, openSync, readFileSync, readSync, renameSync, rmSync, writeSync } from 'node:fs';

/**
 * Writes every byte of `data`, or throws. One writeSync call may write only part of it and still report success:
 * that is what a nearly full disk does, and a wallet cut short that way can't be opened again.
 */
function writeAll(fd: number, data: Buffer) {
  for (let at = 0; at < data.length;) {
    const n = writeSync(fd, data, at, data.length - at);
    if (!(n > 0)) throw Object.assign(new Error('could not write the whole file (is the disk full?)'), { code: 'ENOSPC' });
    at += n;
  }
}

/** Replaces `file` with `data` in one step, after the new contents are safely on the disk. */
export function writeFileAtomic(file: string, data: string | Buffer, opts: { mode?: number; backup?: boolean } = {}) {
  const tmp = `${file}.tmp`;
  try {
    const fd = openSync(tmp, 'w', opts.mode ?? 0o644);
    try {
      writeAll(fd, typeof data === 'string' ? Buffer.from(data) : data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Keep the previous good version as a backup before replacing it.
    if (opts.backup && existsSync(file) && isReadable(file)) copyDurable(file, `${file}.bak`);
    renameRetry(tmp, file);
  } catch (e) {
    removeQuietly(tmp); // `file` is still the last good version, and stays that way. A leftover could hold keys.
    throw e;
  }
}

/**
 * Windows refuses to replace a file that another program (antivirus, backup, cloud sync) has open at that
 * moment. That usually lasts milliseconds, so try again for about a second before giving up.
 */
export function renameRetry(from: string, to: string) {
  for (let i = 0; ; i++) {
    try {
      return renameSync(from, to);
    } catch (e: any) {
      if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/** Appends `data` and waits until it is on the disk (so a power cut loses at most what was being written), unless `wait` is false. */
export function appendDurable(file: string, data: string, wait = true) {
  const fd = openSync(file, 'a');
  try {
    writeAll(fd, Buffer.from(data));
    if (wait) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Adds what is in file `from` to the end of `to`, a piece at a time. */
export function appendFrom(from: string, to: string) {
  const a = openSync(from, 'r');
  try {
    const b = openSync(to, 'a');
    try {
      const piece = Buffer.alloc(4 * 1024 * 1024);
      for (let n; (n = readSync(a, piece, 0, piece.length, null)) > 0;) writeAll(b, piece.subarray(0, n));
    } finally { closeSync(b); }
  } finally { closeSync(a); }
}

/** The lines of a file, a piece at a time. What follows the last newline was cut off, and is left out. */
export function* linesOf(file: string): Generator<Buffer> {
  const fd = openSync(file, 'r');
  try {
    const piece = Buffer.alloc(4 * 1024 * 1024);
    let rest = Buffer.alloc(0);
    for (let n; (n = readSync(fd, piece, 0, piece.length, null)) > 0;) {
      const all = Buffer.concat([rest, piece.subarray(0, n)]);
      let at = 0;
      for (let end; (end = all.indexOf(10, at)) !== -1; at = end + 1) yield all.subarray(at, end);
      rest = all.subarray(at);
    }
  } finally { closeSync(fd); }
}

/**
 * Reads a JSON file, falling back to its backup (and then its unfinished temporary copy) if the file is
 * missing or damaged. Returns `fallback` when none of them can be read. `restored` says which copy was used.
 */
export function readJsonSafe<T>(file: string, fallback: T): { value: T; restored: string | null } {
  for (const candidate of [file, `${file}.bak`, `${file}.tmp`]) {
    if (!existsSync(candidate)) continue;
    try {
      const value = JSON.parse(cleanText(readFileSync(candidate, 'utf8'))) as T;
      return { value, restored: candidate === file ? null : candidate };
    } catch { /* damaged: try the next copy */ }
  }
  return { value: fallback, restored: null };
}

/** Power cuts on Windows often leave a run of zero bytes where the unfinished write was. */
export function cleanText(s: string): string {
  return s.replace(/\u0000+/g, '').trim();
}

function isReadable(file: string): boolean {
  try {
    JSON.parse(cleanText(readFileSync(file, 'utf8')));
    return true;
  } catch {
    return false;
  }
}

export function copyDurable(from: string, to: string) {
  const tmp = `${to}.tmp`;
  try {
    copyFileSync(from, tmp);
    const fd = openSync(tmp, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameRetry(tmp, to);
  } catch (e) {
    removeQuietly(tmp);
    throw e;
  }
}

export function removeQuietly(file: string) {
  try { rmSync(file, { force: true }); } catch { /* ignore */ }
}
