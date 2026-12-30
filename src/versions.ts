// The versions of Groat on this PC. An update is unpacked into a folder of its own, "Groat Data/versions/<number>-<version>",
// and the one before it is kept to go back to. version.json says which one runs: Start Groat in any older folder reads it
// and starts that one instead, so shortcuts keep working and never bring an old version back.
//
// The version in use is always in one of three stages. daemon.ts moves it along:
//
//   trial  someone asked for the change, and it hasn't answered yet. It answers: new. It keeps stopping, or never answers:
//          back to the one before. The change is cut off (a power cut): a step to a newer one is undone, a step back is finished.
//   new    it has answered. It runs for an hour in all: good. It keeps stopping before that: back to the one before.
//   good   it stays, whatever happens. From here on only you can change the version.
//
// Only stops that are the version's own fault count (see OUTSIDE). And whoever loses its place is kept in `previous`, so
// that there's always a way to the other one.
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, rmSync, statfsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { COIN_NAME } from './config.ts';
import { DEFAULT_DATA_DIR, PROGRAM_DIR } from './paths.ts';
import { readJsonSafe, writeFileAtomic } from './safefile.ts';

export interface Copy { folder: string; number: number; version: string }
export interface Current extends Copy {
  /** The other copy that was kept: the one before, or the newer one this PC went back from. */
  previous?: Copy;
  /** The highest release number that has run here. */
  highest: number;
  /** Absent when it's good. */
  stage?: 'trial' | 'new';
  /** How many seconds a new version has run and answered so far. */
  ran?: number;
  /** What went wrong the last time a version was changed. */
  trouble?: string;
  /** The heights at which its rules change, for when its files are gone (see leftBehind). */
  rules?: number[];
}

const isNumber = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const isCopy = (c: any): c is Copy => !!c && typeof c.folder === 'string' && isNumber(c.number) && typeof c.version === 'string';

/** What a program folder says it is: `release` in package.json is the release number, which only ever goes up. */
export function describeCopy(folder = PROGRAM_DIR): Copy {
  let p: any = {};
  try { p = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')); } catch { /* unknown */ }
  return { folder, number: isNumber(p.release) ? p.release : 0, version: typeof p.version === 'string' ? p.version : '' };
}

/** Whether a copy's phone wallet is from before 1.6: it takes PINs of up to 12 digits, and no passphrases. */
export const onlyPins = (folder: string) => { const has = (f: string) => existsSync(join(folder, 'public', 'pocket', f)); return has('app.js') && !has('safe.js'); };

export const versionsDir = (data = DEFAULT_DATA_DIR) => join(data, 'versions');
const file = (data: string) => join(data, 'version.json');
export function readCurrent(data = DEFAULT_DATA_DIR): Current | null {
  const { value } = readJsonSafe<any>(file(data), null);
  if (!isCopy(value)) return null;
  const v = value as any;
  return { folder: v.folder, number: v.number, version: v.version, highest: Math.max(v.number, isNumber(v.highest) ? v.highest : 0),
    ...(isCopy(v.previous) ? { previous: v.previous } : {}), ...(v.stage === 'trial' || v.stage === 'new' ? { stage: v.stage } : {}), ...(isNumber(v.ran) ? { ran: v.ran } : {}), ...(typeof v.trouble === 'string' ? { trouble: v.trouble } : {}),
    ...(Array.isArray(v.rules) && v.rules.every(isNumber) ? { rules: v.rules } : {}) };
}
export function writeCurrent(c: Current, data = DEFAULT_DATA_DIR) {
  const rules = ruleHeights(c.folder);
  writeFileAtomic(file(data), JSON.stringify(rules.length ? { ...c, rules } : c, null, 2));
}

export const sameFolder = (a: string, b: string) => join(a, '.').toLowerCase() === join(b, '.').toLowerCase();
export const runs = (folder: string) => existsSync(join(folder, 'src', 'daemon.ts'));
/** The Node.js to run a copy with: its own, if it came with one. */
export function nodeFor(folder: string): string {
  const own = join(folder, 'runtime', 'node.exe');
  return process.platform === 'win32' && existsSync(own) ? own : process.execPath;
}

/** Whether the version in use is an older one that this PC went back to, or is going back to. */
const steppedBack = (c: Current) => !!c.previous && c.previous.number > c.number;

/** The copy that should run instead of this one, or null. Its files may be gone. */
export function inCharge(own = describeCopy(), data = DEFAULT_DATA_DIR): string | null {
  const c = readCurrent(data);
  if (!c || sameFolder(c.folder, own.folder) || own.number > c.highest || (own.number === c.highest && c.number === c.highest)) return null;
  // While a newer version is on trial, its first start may have been cut off: then the one before it, which works, runs.
  const to = c.stage === 'trial' && !steppedBack(c) ? c.previous?.folder : c.folder;
  return to && !sameFolder(to, own.folder) ? to : null;
}
/** The same, if it can run. */
export function handOver(own = describeCopy(), data = DEFAULT_DATA_DIR): string | null {
  const to = inCharge(own, data);
  return to && runs(to) ? to : null;
}

/** Whether this copy is on trial. Until that's over, start-at-login has to go on opening the one that works. */
export const onTrial = (folder: string, data = DEFAULT_DATA_DIR) => { const c = readCurrent(data); return c?.stage === 'trial' && sameFolder(c.folder, folder); };

// ---- from one stage to the next ----

/** Someone asked for this change: from `own`, which works, to `next`. */
export function startTrial(own: Copy, next: Copy, data = DEFAULT_DATA_DIR) {
  writeCurrent({ ...next, previous: own, highest: Math.max(next.number, own.number, readCurrent(data)?.highest ?? 0), stage: 'trial' }, data);
}

/** It answered. An older one that you went back to is good at once: there's nothing to go back to from there. */
export function passTrial(data = DEFAULT_DATA_DIR) {
  const c = readCurrent(data);
  if (c?.stage !== 'trial') return;
  const { stage, ran, ...rest } = c;
  writeCurrent(steppedBack(c) || !c.previous ? rest : { ...rest, stage: 'new' }, data);
}

export const PROVEN = 3_600;
/** It ran and answered for some seconds more. Whether the stages are over now. */
export function addRun(seconds: number, data = DEFAULT_DATA_DIR): boolean {
  const c = readCurrent(data);
  if (!c?.stage) return true;
  const { stage, ...rest } = c, ran = (c.ran ?? 0) + seconds;
  if (ran >= PROVEN) delete rest.ran;
  // On trial that long? Then whoever watched the trial is gone.
  writeCurrent(ran >= PROVEN ? rest : { ...rest, stage: stage === 'trial' && ran >= 600 ? 'new' : stage, ran }, data);
  return ran >= PROVEN;
}

/** Trades places with the copy that was kept, which is good from then on. */
function trade(c: Current, trouble: string | undefined, data: string): Copy {
  const { folder, number, version } = c, to = c.previous!;
  writeCurrent({ ...to, previous: { folder, number, version }, highest: c.highest, ...(trouble ? { trouble } : {}) }, data);
  return to;
}

/** The trial failed: the copy that ran before is in use again. */
export function failTrial(data = DEFAULT_DATA_DIR) {
  const c = readCurrent(data);
  if (c?.stage === 'trial' && c.previous) trade(c, `${COIN_NAME} ${c.version} didn't start on this PC, so ${c.previous.version} is back. Phone the owner.`, data);
}

/** A change that nobody is watching any more: undone, or finished if it was a step back, which you asked for. */
export function settleTrial(data = DEFAULT_DATA_DIR) {
  const c = readCurrent(data);
  if (c?.stage !== 'trial') return;
  if (steppedBack(c) || !c.previous || !runs(c.previous.folder)) passTrial(data);
  else trade(c, `The change to ${COIN_NAME} ${c.version} was cut off, so ${c.previous.version} is back. You can try it again.`, data);
}

/**
 * Goes back to the older copy that was kept, and returns it: because the newer one failed (`what` it did), or because you
 * asked. Null if that can't be. By itself it never leaves a version that is good, and never goes to one that doesn't know
 * a rule that already counts. It never goes to a newer one either, so two bad copies can't take turns.
 * If you asked, and the files of the one in use are gone, any copy that's left will do, even `here`, the one you asked it from.
 */
export function putBack(what = '', data = DEFAULT_DATA_DIR, here?: Copy): Copy | null {
  const c = readCurrent(data), to = c?.previous, gone = !!c && !what && !runs(c.folder);
  if (gone && here && !(to && runs(to.folder)) && runs(here.folder)) { writeCurrent({ ...here, highest: Math.max(c.highest, here.number) }, data); return here; }
  if (!c || !to || (to.number >= c.number && !gone) || !runs(to.folder) || (what && (!c.stage || leftBehind(to.folder, c.folder, data)))) return null;
  return trade(c, what && `${COIN_NAME} ${c.version} ${what}, so ${to.version} is back. Phone the owner.`, data);
}

// ---- whose fault is it? ----

/** What server.ts ends with when something outside Groat stops it. That says nothing about the version, so it never counts. */
export const PORT_TAKEN = 71, DISK_FULL = 72;
export const OUTSIDE: Record<number, string> = {
  [PORT_TAKEN]: `Another program on this computer is using a port that ${COIN_NAME} needs. Close that program, or restart the computer: ${COIN_NAME} opens by itself once it's free.`,
  [DISK_FULL]: `The disk is full, or can't be written to. Make some room: ${COIN_NAME} opens by itself after that.`,
};
export const exitCode = (e: any): number => (['ENOSPC', 'EDQUOT', 'EROFS', 'EIO'].includes(e?.code) ? DISK_FULL : e?.cause ? exitCode(e.cause) : 1);
/** For a program that must end with the right number after an error nobody caught. Otherwise it ends as it always did. */
export const endHonestly = () => process.on('uncaughtException', (e) => { console.error(e); process.exit(exitCode(e)); });
export const diskFull = (dir: string) => { try { const s = statfsSync(dir); return s.bavail * s.bsize < 20_000_000; } catch { return false; } };

/** The heights at which a copy's rules change: every constant in its src/config.ts with a name that ends in _HEIGHT. */
export function ruleHeights(folder: string): number[] {
  try { return [...readFileSync(join(folder, 'src', 'config.ts'), 'utf8').matchAll(/^export const \w+_HEIGHT = ([\d_]+);/gm)].map((m) => Number(m[1].replaceAll('_', ''))); } catch { return []; }
}
/** The height of the last block on the disk, read from the end of the chain file. It has to work when no version of Groat will start. */
export function savedHeight(data = DEFAULT_DATA_DIR): number {
  try {
    const fd = openSync(join(data, 'blocks.jsonl'), 'r');
    try {
      const { size } = fstatSync(fd), tail = Buffer.alloc(Math.min(size, 4_000_000)); // a full block is about half a million
      readSync(fd, tail, 0, tail.length, size - tail.length);
      return Number([...tail.toString('latin1').matchAll(/"height":(\d+)/g)].pop()?.[1] ?? 0);
    } finally { closeSync(fd); }
  } catch { return 0; }
}
/** Whether copy `to` doesn't know a rule of copy `from` that counts by now: it would refuse everyone else's blocks. */
export function leftBehind(to: string, from: string, data = DEFAULT_DATA_DIR): boolean {
  const known = ruleHeights(to), next = savedHeight(data) + 1, there = ruleHeights(from), c = there.length ? null : readCurrent(data);
  return (c && sameFolder(c.folder, from) ? c.rules ?? [] : there).some((h) => h > 0 && h <= next && !known.includes(h));
}

/** Removes unpacked versions that are neither the one in use nor the one before it. */
export function tidyVersions(data = DEFAULT_DATA_DIR) {
  const c = readCurrent(data), dir = versionsDir(data);
  if (!c || c.stage === 'trial' || !existsSync(dir) || !lstatSync(dir).isDirectory()) return;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (!/^(\d{1,9}-\d+\.\d+\.\d+|\.new-[A-Za-z0-9]+)$/.test(name) || dirname(p) !== dir || !lstatSync(p).isDirectory()) continue;
    if ([c.folder, c.previous?.folder, PROGRAM_DIR].some((keep) => keep && sameFolder(keep, p))) continue;
    try { rmSync(p, { recursive: true, force: true }); } catch { /* the next update tries again */ }
  }
}
