// Packs Groat into one zip a friend can unzip and double-click: the code, its libraries, double-click
// starters for Windows / Mac / Linux, a "START HERE" guide, and your node's internet address as a seed.
// Your keys, chain data, phone password and settings are never included (checked before writing).
//
//   npm run share            writes Groat-for-friends.zip to your Desktop
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { crc32, deflateRaw } from 'node:zlib';

const deflateRawAsync = promisify(deflateRaw);
import { COIN_NAME, DEFAULT_PORT, TEST_CHAIN } from './config.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const INCLUDE_DIRS = ['src', 'public', 'node_modules', 'licenses'];
/** The graphics-card library ships a 20-40 MB build per system; packages carry the Windows one only. */
const OTHER_GPU_BUILDS = /^node_modules\/webgpu\/dist\/(?!win32-x64\/)/;
/** Libraries' own editor and CI folders (hash-wasm ships a .vscode/settings.json): not needed to run anything. */
const LIBRARY_CLUTTER = /^node_modules\/(?:.+\/)?\.(?:vscode|github|idea)\//;

/** One-off tools for this PC's own past upgrades: nobody else needs them. */
export const OWNER_ONLY = new Set(['src/upgrade.ts']);
const INCLUDE_FILES = ['package.json', 'package-lock.json', 'genesis.json', 'README.md', 'LICENSE', 'WHITEPAPER.md', 'PROTOCOL.md', 'server/setup.sh'];
/** Never shipped, wherever they turn up. */
const SECRET = /^(data[^/]*|logs|tools|upgrade-snapshot)\/|(wallet\.json|phone-password\.txt|phone-sessions\.json|settings\.json|peers\.json|daemon\.json|rebrand\.json|pool\.json|seals\.json|tunnel\.json|cloudflared(\.exe)?|\.jsonl|\.env)(\.bak|\.tmp|\.damaged.*|\.forgotten.*)?$/i;

interface Entry { name: string; data: Buffer; exec?: boolean }

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n');
const lf = (s: string) => s.replace(/\r\n/g, '\n');
const NODE_OK = `node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>24||(a===24&&b>=7)?0:1)"`;

export function starters(): Entry[] {
  // A package of the test chain starts the test chain, whatever the computer it lands on has set.
  const batTest = TEST_CHAIN ? 'set "GROAT_TEST=1"\n' : '', shTest = TEST_CHAIN ? 'export GROAT_TEST=1\n' : '';
  const bat = crlf(`@echo off
title ${COIN_NAME}
${batTest}cd /d "%~dp0"
if not exist "src\\daemon.ts" goto notunzipped
set "NODE=node"
if exist "runtime\\node.exe" set "NODE=%~dp0runtime\\node.exe"
if exist "runtime\\node.exe" goto haveNode
where node >nul 2>nul
if errorlevel 1 goto nonode
:haveNode
${NODE_OK.replace(/^node /, '"%NODE%" ')}
if errorlevel 1 goto oldnode
"%NODE%" --no-warnings src\\daemon.ts up
if errorlevel 1 goto failed
echo.
echo Opening your ${COIN_NAME} dashboard...
timeout /t 5 /nobreak >nul
start "" http://127.0.0.1:${DEFAULT_PORT}
exit /b

:notunzipped
echo Unzip first: right-click the zip file, choose "Extract All", then open the new folder and double-click "Start ${COIN_NAME}" there.
pause
exit /b
:nonode
echo ${COIN_NAME} needs Node.js (version 24.7 or newer). Opening nodejs.org now:
echo install it, then double-click "Start ${COIN_NAME}" again.
start "" https://nodejs.org
pause
exit /b
:oldnode
echo Your Node.js is too old: ${COIN_NAME} needs version 24.7 or newer. Opening nodejs.org now:
echo install the newest version, then double-click "Start ${COIN_NAME}" again.
start "" https://nodejs.org
pause
exit /b
:failed
echo ${COIN_NAME} did not start. The details are in the "logs" folder inside "${COIN_NAME} Data" in your user folder.
pause
`);
  const stopBat = crlf(`@echo off
${batTest}cd /d "%~dp0"
set "NODE=node"
if exist "runtime\\node.exe" set "NODE=%~dp0runtime\\node.exe"
"%NODE%" --no-warnings src\\daemon.ts down
timeout /t 3 >nul
`);
  const sh = lf(`#!/bin/sh
# Starts ${COIN_NAME} in the background and opens the dashboard.
${shTest}cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1 || ! ${NODE_OK}; then
  echo "${COIN_NAME} needs Node.js 24.7 or newer: https://nodejs.org"
  exit 1
fi
node --no-warnings src/daemon.ts up || exit 1
sleep 5
(open "http://127.0.0.1:${DEFAULT_PORT}" || xdg-open "http://127.0.0.1:${DEFAULT_PORT}") >/dev/null 2>&1
`);
  const stopSh = lf(`#!/bin/sh
${shTest}cd "$(dirname "$0")" || exit 1
node --no-warnings src/daemon.ts down
`);
  return [
    { name: `Start ${COIN_NAME}.bat`, data: Buffer.from(bat) },
    { name: `Stop ${COIN_NAME}.bat`, data: Buffer.from(stopBat) },
    { name: `Start ${COIN_NAME}.command`, data: Buffer.from(sh), exec: true },
    { name: `Stop ${COIN_NAME}.command`, data: Buffer.from(stopSh), exec: true },
  ];
}

function guide(seeds: string[], bundledNode = false): string {
  const join = seeds.length
    ? `Your node connects to the network by itself (the address of a node to start from is built in).
If the dashboard still shows 0 peers after a minute, ask them for their current address and paste it
in: Network tab -> Link another PC.`
    : `Ask the friend who sent you this for their node's address, then paste it in:
Network tab -> Link another PC.`;
  return `${COIN_NAME.toUpperCase()}: a quantum-safe coin you mine on your own computer
========================================================

WINDOWS${bundledNode ? `
  Nothing to install: Node.js comes built in (the "runtime" folder).
  1. Right-click this zip -> "Extract All". Keep the folder somewhere like Documents.
  2. Open the folder` : `
  1. Install Node.js (version 24 or newer) from https://nodejs.org
  2. Right-click this zip -> "Extract All". Keep the folder somewhere like Documents.
  3. Open the folder`} and double-click "Start ${COIN_NAME}". Your dashboard opens in the browser.
     If Windows asks whether to allow "Node.js" on networks, choose Private networks only.
     If Windows says it protected your PC: click "More info" -> "Run anyway".

MAC
  ${bundledNode ? 'Install Node.js (version 24 or newer) from https://nodejs.org, then unzip and' : 'Same steps, but'} double-click "Start ${COIN_NAME}.command". The first time, macOS may block it:
  right-click it -> Open -> Open.

LINUX
  Run ./"Start ${COIN_NAME}.command" in a terminal.

JOINING THE NETWORK
${join}

YOUR COINS ARE SAFE IN "${COIN_NAME.toUpperCase()} DATA"
  - Your wallet and your copy of the chain live in a folder called "${COIN_NAME} Data" in your user
    folder (Windows: C:\\Users\\<you>\\${COIN_NAME} Data). Deleting or replacing THIS program folder never
    touches it. Never send anyone that folder: it holds your keys.
  - The first time you open the dashboard, it asks you to write down a 24-word recovery phrase.
    DO IT: on paper, not a photo. Those words get every coin back on any computer if yours dies.
    Anyone who sees them can take your coins, and nobody will ever need to ask you for them.
  - Wallet tab -> Backup & restore also lets you download a backup file (you can lock it with a
    password) and restore a wallet from your phrase or a file.

UPDATING TO A NEW VERSION
  Unzip the new version anywhere and double-click "Start ${COIN_NAME}" in the new folder. It stops the
  old one by itself and uses the same wallet. When it's running, you can delete the old folder.

GOOD TO KNOW
  - On Windows, Groat mines on your graphics card if it has one (about 60x faster than the processor on
    our test PC). On Mac and Linux it mines on the processor; to use the graphics card there, open a
    terminal in this folder and run: npm install
    Choose processor / graphics card / both and the mining power (pause to max) on the dashboard.
  - Stop ${COIN_NAME} with "Stop ${COIN_NAME}". It keeps your coins; start it again any time.
  - ${COIN_NAME} is an experiment between friends. Its coins aren't for sale and may never be worth money.
`;
}

/** The README minus notes that only make sense on the PC it was written on (old chains, backup folders, its address). */
export function publicReadme(md: string): string {
  return md
    .replace(/\n## v1 → v2 upgrade[\s\S]*?(?=\n## )/, '\n')
    .replace(/\n- The GPU-mined Groat chain that came before[^\n]*\n[^\n]*/, '')
    .replace(/\n- \*\*`data-(clc|v1)\/wallet\.json`[^\n]*/g, '')
    .replace(/ \(without `data\/`, `data-v1\/` and `data-clc\/`, but \*\*with\*\* `genesis\.json`\)/, ' (without `data/`, but **with** `genesis.json`)')
    .replace(/192\.168\.\d+\.\d+/g, '192.168.1.20');
}

/** Minimal zip writer (deflate), so this needs no extra tools. Entries go in one top-level folder. */
async function zip(entries: Entry[], folder: string): Promise<Buffer> {
  // Compress on zlib's worker threads, so a running node keeps serving while a package is built.
  const packs = await Promise.all(entries.map((e) => deflateRawAsync(e.data, { level: 9 })));
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const [i, e] of entries.entries()) {
    const name = Buffer.from(`${folder}/${e.name}`);
    const packed = packs[i];
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(e.data.length, 22); local.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE((3 << 8) | 20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt16LE(time, 12); c.writeUInt16LE(date, 14); c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(packed.length, 20); c.writeUInt32LE(e.data.length, 24); c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(((e.exec ? 0o100755 : 0o100644) << 16) >>> 0, 38); c.writeUInt32LE(offset, 42);
    parts.push(local, name, packed);
    central.push(c, name);
    offset += local.length + name.length + packed.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

export function desktopDir(): string {
  if (process.platform === 'win32') {
    try {
      const p = execFileSync('powershell.exe', ['-NoProfile', '-Command', "[Environment]::GetFolderPath('Desktop')"], { windowsHide: true, timeout: 15_000 }).toString().trim();
      if (p && existsSync(p)) return p;
    } catch { /* fall through */ }
  }
  const d = join(homedir(), 'Desktop');
  return existsSync(d) ? d : homedir();
}

/** Node's licence (with its third-party notices), shipped beside a bundled node.exe. */
const NODE_LICENSE = join(root, 'licenses', 'node.txt');

/** The official Node.js runtime running this, to bundle into Windows packages, or null if it can't be. */
export function bundledRuntime(): Entry[] | null {
  if (process.platform !== 'win32' || !/(^|[\\/])node\.exe$/i.test(process.execPath) || !existsSync(NODE_LICENSE)) return null;
  const note = `This is the official Node.js runtime (${process.version}, by the OpenJS Foundation), so ${COIN_NAME} runs
without installing anything. "Start ${COIN_NAME}" uses it automatically. It is free software under the
licence in LICENSE.txt; the original comes from https://nodejs.org.
`;
  return [
    { name: 'runtime/node.exe', data: readFileSync(process.execPath) },
    { name: 'runtime/LICENSE.txt', data: readFileSync(NODE_LICENSE) },
    { name: 'runtime/README.txt', data: Buffer.from(crlf(note)) },
  ];
}

/** Builds the zip. `invite`: internet addresses of your node to build in as seeds. `runtime`: bundle Node (Windows). */
export async function makeSharePackage(invite: string[], outDir = desktopDir(), opts: { runtime?: boolean } = {}) {
  const entries: Entry[] = [];
  const runtime = opts.runtime === false ? null : bundledRuntime();
  if (runtime) entries.push(...runtime);
  for (const d of INCLUDE_DIRS) {
    if (!existsSync(join(root, d))) continue;
    for (const p of walk(join(root, d))) {
      const name = relative(root, p).split(sep).join('/');
      if (!OWNER_ONLY.has(name) && !OTHER_GPU_BUILDS.test(name) && !LIBRARY_CLUTTER.test(name)) entries.push({ name, data: readFileSync(p) });
    }
  }
  for (const f of INCLUDE_FILES) {
    if (!existsSync(join(root, f))) continue;
    const raw = readFileSync(join(root, f));
    const data = f.endsWith('.sh') ? Buffer.from(lf(raw.toString('utf8'))) : raw; // it runs on Linux, wherever this is packed
    entries.push({ name: f, data: f === 'README.md' ? Buffer.from(publicReadme(data.toString('utf8'))) : data });
  }
  let seeds: string[] = [];
  try { seeds = JSON.parse(readFileSync(join(root, 'seeds.json'), 'utf8')); } catch { /* none */ }
  seeds = [...new Set([...invite, ...seeds.filter((s) => typeof s === 'string')])];
  entries.push({ name: 'seeds.json', data: Buffer.from(JSON.stringify(seeds, null, 2) + '\n') });
  entries.push({ name: 'START HERE.txt', data: Buffer.from(crlf(guide(invite, !!runtime))) });
  entries.push(...starters());

  // Last line of defence: refuse to write anything that looks like keys or private data.
  const leaked = entries.filter((e) => SECRET.test(e.name));
  if (leaked.length) throw new Error(`refusing to share private files: ${leaked.map((e) => e.name).join(', ')}`);

  const data = await zip(entries, COIN_NAME);
  const path = join(outDir, `${COIN_NAME}-for-friends.zip`);
  writeFileSync(path, data);
  return { path, bytes: data.length, files: entries.length, seeds: invite };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // Ask the running node for its internet address, if it's open.
  let invite: string[] = [];
  try {
    const n: any = await (await fetch(`http://127.0.0.1:${DEFAULT_PORT}/api/network`, { signal: AbortSignal.timeout(3000) })).json();
    if (n.publicNode) invite = [n.publicNode.address];
    else if (n.openToInternet) {
      const v4 = n.publicIp && !String(n.publicIp).includes(':') ? `${n.publicIp}:${n.port}` : '';
      invite = v4 ? [v4] : (n.ipv6 ?? []).slice(0, 1);
    }
  } catch { /* node not running: no address built in */ }
  const r = await makeSharePackage(invite);
  console.log(`Made ${r.path}  (${(r.bytes / 1e6).toFixed(1)} MB, ${r.files} files)`);
  console.log(r.seeds.length ? `It joins through: ${r.seeds.join(', ')}` : `No address built in (open Groat to the internet first, or your friend pastes your address in).`);
  console.log('No keys, wallet or chain data are included. Send it to a friend however you like.');
}
