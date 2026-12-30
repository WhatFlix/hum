// Which files belong to Groat. Packages for friends and releases hold only files on a list of names and fingerprints,
// so a stray, damaged or changed file isn't passed on. (Not a defence against a virus made for Groat: whatever can change
// a file here can change the list beside it. The fingerprint read aloud, and two signatures, are.)
//   - in a copy made with git, the list is the last commit, and the files come from the commit itself;
//   - in an unpacked copy, it's FILES.sha256, written when the copy was packed;
//   - the libraries have a list of their own, libraries.sha256, made from a fresh, checked download.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { badName, type Entry } from './zip.ts';

export const FILE_LIST = 'FILES.sha256';
export const LIBRARY_LIST = 'libraries.sha256';
const INCLUDE = /^(?:(?:src|public|licenses)\/.+|package\.json|package-lock\.json|genesis\.json|README\.md|LICENSE|WHITEPAPER\.md|PROTOCOL\.md|server\/setup\.sh|libraries\.sha256)$/;
/** One-off tools for the owner's own past upgrades: nobody else needs them. */
export const OWNER_ONLY = new Set(['src/upgrade.ts']);
/** The graphics-card library ships a 20-40 MB build per system; packages carry the Windows one only. */
const OTHER_GPU_BUILDS = /^node_modules\/webgpu\/dist\/(?!win32-x64\/)/;
/** npm's own notes, and libraries' editor and CI folders: not needed to run anything. */
const LIBRARY_CLUTTER = /^node_modules\/(?:\.|(?:.+\/)?\.(?:vscode|github|idea)\/)/;
const libraryWanted = (name: string) => name.startsWith('node_modules/') && !OTHER_GPU_BUILDS.test(name) && !LIBRARY_CLUTTER.test(name);

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const lf = (data: Buffer) => Buffer.from(data.toString('utf8').replace(/\r\n/g, '\n'));
export const writeList = (files: Entry[]) => Buffer.from(files.map((f) => `${hash(f.data)}  ${f.name}\n`).sort((a, b) => (a.slice(66) < b.slice(66) ? -1 : 1)).join(''));

export function readList(data: Buffer): Map<string, string> {
  const list = new Map<string, string>();
  for (const line of data.toString('utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const m = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!m || badName(m[2]) || list.has(m[2])) throw new Error("this Groat's list of its own files is damaged");
    list.set(m[2], m[1]);
  }
  return list;
}

function git(root: string, args: string[], input?: string): Buffer {
  return execFileSync('git', ['-C', root, ...args], { input, maxBuffer: 500_000_000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}

export const commitOf = (root: string) => git(root, ['rev-parse', '--verify', 'HEAD']).toString().trim();
/** Whether the files on disk are the ones in the last commit. */
export function sameAsCommit(root: string): boolean {
  try { git(root, ['diff', '--quiet', 'HEAD', '--']); return true; } catch { return false; }
}

/** Every file Groat needs from the last commit, straight from git: what's on the disk doesn't matter. */
export function committedFiles(root: string): Entry[] {
  const wanted: { name: string; id: string }[] = [];
  for (const line of git(root, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD']).toString('utf8').split('\0')) {
    const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(line);
    if (!m || !INCLUDE.test(m[4]) || OWNER_ONLY.has(m[4])) continue;
    if (m[2] !== 'blob' || !m[1].startsWith('100')) throw new Error(`${m[4]} is a link, and those are never packed`);
    wanted.push({ name: m[4], id: m[3] });
  }
  const all = git(root, ['cat-file', '--batch'], wanted.map((w) => `${w.id}\n`).join(''));
  let at = 0;
  return wanted.map(({ name, id }) => {
    const end = all.indexOf(10, at), head = all.subarray(at, end).toString().split(' ');
    if (head[0] !== id || head[1] !== 'blob') throw new Error(`git could not give ${name}`);
    const data = Buffer.from(all.subarray(end + 1, end + 1 + Number(head[2])));
    at = end + 1 + data.length + 1;
    return { name, data };
  });
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** The libraries in a node_modules folder, as they'd be packed. */
export function libraryFiles(dir: string): Entry[] {
  return walk(dir).map((p) => ({ name: `node_modules/${relative(dir, p).split(sep).join('/')}`, path: p }))
    .filter((f) => libraryWanted(f.name)).map((f) => ({ name: f.name, data: readFileSync(f.path) }));
}

export function makeLibraryList(libraries: Entry[], lock: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`# The libraries Groat uses, file by file. Made by: npm run release -- libraries\n# for package-lock.json ${hash(lf(lock))}\n`), writeList(libraries)]);
}

/** Whether a list of libraries was made for this package-lock.json. */
export const listMatchesLock = (list: Buffer, lock: Buffer) => list.toString('utf8').includes(`\n# for package-lock.json ${hash(lf(lock))}`);

/** Reads the files on a list from `root`, and refuses if one is missing or isn't what the list says. */
function readListed(root: string, list: Map<string, string>): Entry[] {
  const wrong: string[] = [], out: Entry[] = [];
  for (const [name, want] of list) {
    let data: Buffer | null = null;
    try { data = readFileSync(join(root, name)); } catch { /* missing */ }
    if (data && hash(data) === want) out.push({ name, data }); else wrong.push(name);
  }
  if (wrong.length) throw new Error(`these files aren't the ones that came with Groat: ${wrong.slice(0, 5).join(', ')}${wrong.length > 5 ? ` and ${wrong.length - 5} more` : ''}. Don't pass this copy on. If you didn't change them yourself, something else on this computer did`);
  return out;
}

/** Everything this copy may pass on: files on its list, each checked. `runtime` files (the built-in Node.js) are included if listed. */
export function programFiles(root: string): Entry[] {
  if (existsSync(join(root, '.git'))) {
    let files: Entry[];
    try { files = committedFiles(root); } catch (e: any) { throw new Error(`git couldn't list Groat's files: ${String(e?.stderr || e?.message || e).trim().split('\n')[0]}`); }
    const get = (name: string) => files.find((f) => f.name === name)?.data;
    const list = get(LIBRARY_LIST), lock = get('package-lock.json');
    if (!list || !lock || !listMatchesLock(list, lock)) throw new Error('the list of libraries is out of date: run npm run release -- libraries, and commit libraries.sha256');
    return [...files, ...readListed(root, readList(list))];
  }
  if (existsSync(join(root, FILE_LIST)) && statSync(join(root, FILE_LIST)).isFile()) return readListed(root, readList(readFileSync(join(root, FILE_LIST))));
  throw new Error("this copy of Groat has no list of its own files, so there's no telling whether it's safe to pass on. Your friend can get Groat from the release page instead, on a call with you");
}
