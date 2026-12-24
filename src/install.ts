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
// Stop Groat first: a running miner keeps its graphics-card driver file locked, and its chain file must not be
// copied half-written. Then hand this folder's wallet and chain over to Groat Data if they're still here
// (versions before 0.6). Nothing is deleted from here.
execFileSync(process.execPath, ['--no-warnings', join(PROGRAM_DIR, 'src', 'daemon.ts'), 'down'], { stdio: 'inherit' });
await new Promise((r) => setTimeout(r, 3000));
prepareDataDir(DEFAULT_DATA_DIR);
mkdirSync(target, { recursive: true });

// Program files only: never data folders, logs or old snapshots.
// "licenses" carries Node.js's licence, without which friend packages leave the built-in Node.js out.
for (const dir of ['src', 'public', 'node_modules', 'licenses']) {
  if (!existsSync(join(PROGRAM_DIR, dir))) continue;
  const fresh = join(target, `${dir}.new`); // copied in full before the old one goes
  rmSync(fresh, { recursive: true, force: true });
  cpSync(join(PROGRAM_DIR, dir), fresh, { recursive: true });
  rmSync(join(target, dir), { recursive: true, force: true });
  renameSync(fresh, join(target, dir));
}
for (const f of ['package.json', 'package-lock.json', 'genesis.json', 'seeds.json', 'README.md', 'WHITEPAPER.md', 'LICENSE']) {
  if (existsSync(join(PROGRAM_DIR, f))) cpSync(join(PROGRAM_DIR, f), join(target, f));
}
for (const s of starters()) {
  writeFileSync(join(target, s.name), s.data);
  if (s.exec) try { chmodSync(join(target, s.name), 0o755); } catch { /* Windows */ }
}
console.log(`Installed ${COIN_NAME} in ${target}`);
console.log(`Your wallet and chain stay in ${DEFAULT_DATA_DIR}`);


// Start the installed copy. It takes over from any Groat or Hum already running, and start-at-login follows it.
execFileSync(process.execPath, ['--no-warnings', join(target, 'src', 'daemon.ts'), 'up'], { stdio: 'inherit' });
