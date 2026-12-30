// Copies this Groat program into a permanent folder (default: "Groat" in your user folder), with Start and
// Stop shortcuts, then starts it from there. Your wallet stays in "Groat Data" either way (see paths.ts).
//
//   npm run install-app                 install to C:\Users\<you>\Groat (or ~/Groat)
//   npm run install-app -- <folder>     install somewhere else
//
// Running it again updates the installed copy: program files are replaced, nothing in Groat Data is touched.
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { COIN_NAME } from './config.ts';
import { DEFAULT_DATA_DIR, PROGRAM_DIR, prepareDataDir } from './paths.ts';
import { FILE_LIST, LIBRARY_LIST, programFiles, sameAsCommit, writeList } from './files.ts';
import { starters } from './share.ts';

const target = resolve(process.argv[2] ?? join(homedir(), COIN_NAME));
const real = (p: string) => { try { return realpathSync.native(p).toLowerCase(); } catch { return resolve(p).toLowerCase(); } }; // sees through links
if (real(target) === real(PROGRAM_DIR)) {
  console.log(`${COIN_NAME} is already running from ${target}.`);
  process.exit(0);
}
if (target.toLowerCase() === DEFAULT_DATA_DIR.toLowerCase() || target.toLowerCase().startsWith(DEFAULT_DATA_DIR.toLowerCase() + '\\')) {
  console.error(`Don't install into ${DEFAULT_DATA_DIR}: that folder is for your wallet.`);
  process.exit(1);
}
// Program folders are replaced below, so never do that to someone else's folder.
if (existsSync(target) && readdirSync(target).length) {
  let name: unknown;
  try { name = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).name; } catch { /* not a program */ }
  if (name !== 'groat' && name !== 'hum') { // earlier versions were called Hum
    console.error(`${target} already has something else in it. Choose an empty or new folder.`);
    process.exit(1);
  }
}
mkdirSync(target, { recursive: true });
// Marks the folder as Groat's from the start, so an install that's cut off can be run again.
if (!existsSync(join(target, 'package.json'))) cpSync(join(PROGRAM_DIR, 'package.json'), join(target, 'package.json'));

// Program files only: never data folders, logs or old snapshots.
// "licenses" carries Node.js's licence, without which friend packages leave the built-in Node.js out; "runtime" is Node.js.
// Everything is copied in full first, while the old copy keeps running, and only then swapped in.
const dirs = ['src', 'public', 'node_modules', 'licenses', 'runtime'].filter((d) => existsSync(join(PROGRAM_DIR, d)));
const at = (dir: string, end = '') => join(target, dir + end);
const remove = (p: string) => rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
for (const d of dirs) {
  if (!existsSync(at(d)) && existsSync(at(d, '.old'))) renameSync(at(d, '.old'), at(d)); // a swap that was cut off
  for (const end of ['.new', '.old']) remove(at(d, end));
  cpSync(join(PROGRAM_DIR, d), at(d, '.new'), { recursive: true });
}

// Stop Groat before swapping: a running miner keeps its graphics-card driver file locked, and its chain file must not
// be copied half-written. Then hand this folder's wallet and chain over to Groat Data if they're still here
// (versions before 0.6). Nothing is deleted from here.
execFileSync(process.execPath, ['--no-warnings', join(PROGRAM_DIR, 'src', 'daemon.ts'), 'down'], { stdio: 'inherit' });
await new Promise((r) => setTimeout(r, 3000));
prepareDataDir(DEFAULT_DATA_DIR);

/** Windows won't rename a folder while anything (often antivirus) has a file in it open: keep trying for a while. */
async function rename(from: string, to: string) {
  for (let tries = 0; ; tries++) {
    try { return renameSync(from, to); } catch (e: any) {
      if (tries >= 40 || !['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(e?.code)) throw e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}
const start = () => execFileSync(process.execPath, ['--no-warnings', join(target, 'src', 'daemon.ts'), 'up'], { stdio: 'inherit' });
const swapped: string[] = [];
try {
  for (const d of dirs) {
    if (existsSync(at(d))) await rename(at(d), at(d, '.old'));
    swapped.push(d);
    await rename(at(d, '.new'), at(d));
  }
} catch (e: any) {
  // Put everything back as it was: half of each version wouldn't run.
  for (const d of swapped.reverse()) {
    try {
      if (existsSync(at(d))) await rename(at(d), at(d, '.new'));
      if (existsSync(at(d, '.old'))) await rename(at(d, '.old'), at(d));
    } catch { /* the next run sorts it out */ }
  }
  console.error(`Could not replace the program files in ${target}: ${e?.message ?? e}`);
  console.error('Something has them open (perhaps antivirus). Nothing was changed; try again in a minute.');
  if (existsSync(at('src'))) start();
  process.exit(1);
}
for (const f of ['package.json', 'package-lock.json', 'genesis.json', 'seeds.json', 'README.md', 'WHITEPAPER.md', 'PROTOCOL.md', 'LICENSE', LIBRARY_LIST]) {
  if (existsSync(join(PROGRAM_DIR, f))) cpSync(join(PROGRAM_DIR, f), join(target, f));
}
// The list of Groat's own files, so that this copy can be passed on to a friend (files.ts). It's left out if this copy can't
// vouch for them: when it was changed, or has no list itself.
remove(join(target, FILE_LIST));
try {
  const own = new Set(programFiles(PROGRAM_DIR).map((f) => f.name));
  if (existsSync(join(PROGRAM_DIR, '.git')) && !sameAsCommit(PROGRAM_DIR)) throw new Error('changed since the last commit');
  const files = [...own].filter((n) => n !== FILE_LIST && existsSync(join(target, n))).map((name) => ({ name, data: readFileSync(join(target, name)) }));
  writeFileSync(join(target, FILE_LIST), writeList(files));
} catch { /* this copy just can't make friend packages */ }
for (const s of starters()) {
  writeFileSync(join(target, s.name), s.data);
  if (s.exec) try { chmodSync(join(target, s.name), 0o755); } catch { /* Windows */ }
}
console.log(`Installed ${COIN_NAME} in ${target}`);
console.log(`Your wallet and chain stay in ${DEFAULT_DATA_DIR}`);


// Start the installed copy. It takes over from any Groat or Hum already running, and start-at-login follows it.
start();
for (const d of dirs) try { remove(at(d, '.old')); } catch { /* the next install removes it */ }
