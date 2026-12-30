// Packs Groat into one zip for a friend's first install: the code, its libraries, double-click starters for
// Windows / Mac / Linux, a "START HERE" guide, and your node's internet address as a seed.
// Only files on Groat's own list go in, each compared with its fingerprint (files.ts). Your keys, chain data, phone
// password and settings are never on it, and are refused by name as well.
//
//   npm run share            writes Groat-for-friends.zip to your Desktop
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COIN_NAME, DEFAULT_PORT } from './config.ts';
import { FILE_LIST, programFiles, writeList } from './files.ts';
import { normalizePeer } from './p2p.ts';
import { sha256, spoken } from './release.ts';
import { writeZip, type Entry } from './zip.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Never shipped, wherever they turn up. */
const SECRET = /^(data[^/]*|logs|tools|upgrade-snapshot|versions|backups|branch[^/]*|chain-check)\/|(wallet\.json|phone-password\.txt|phone-sessions\.json|settings\.json|peers\.json|daemon\.json|rebrand\.json|pool\.json|seals\.json|tunnel\.json|chain-watch\.json|names-paid\.json|waiting\.json|updates\.json|version\.json|wrong-passwords\.json|on-trial\.json|runner\.sock|cloudflared(\.exe)?|\.jsonl|\.env)(\.bak|\.tmp|\.damaged.*|\.forgotten.*)?$/i;

const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n');
const lf = (s: string) => s.replace(/\r\n/g, '\n');
const NODE_OK = `node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>24||(a===24&&b>=7)?0:1)"`;

export function starters(): Entry[] {
  const bat = crlf(`@echo off
title ${COIN_NAME}
cd /d "%~dp0"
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
if errorlevel 3 goto waiting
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
:waiting
pause
exit /b
:failed
echo ${COIN_NAME} did not start. The details are in the "logs" folder inside "${COIN_NAME} Data" in your user folder.
pause
`);
  const stopBat = crlf(`@echo off
cd /d "%~dp0"
set "NODE=node"
if exist "runtime\\node.exe" set "NODE=%~dp0runtime\\node.exe"
"%NODE%" --no-warnings src\\daemon.ts down
timeout /t 3 >nul
`);
  const sh = lf(`#!/bin/sh
# Starts ${COIN_NAME} in the background and opens the dashboard.
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1 || ! ${NODE_OK}; then
  echo "${COIN_NAME} needs Node.js 24.7 or newer: https://nodejs.org"
  exit 1
fi
node --no-warnings src/daemon.ts up || exit 1
sleep 5
(open "http://127.0.0.1:${DEFAULT_PORT}" || xdg-open "http://127.0.0.1:${DEFAULT_PORT}") >/dev/null 2>&1
`);
  const stopSh = lf(`#!/bin/sh
cd "$(dirname "$0")" || exit 1
node --no-warnings src/daemon.ts down
`);
  const backBat = stopBat.replace('daemon.ts down', 'daemon.ts back').replace('timeout /t 3 >nul', 'pause');
  const backSh = stopSh.replace('daemon.ts down', 'daemon.ts back');
  return [
    { name: `Start ${COIN_NAME}.bat`, data: Buffer.from(bat) },
    { name: `Stop ${COIN_NAME}.bat`, data: Buffer.from(stopBat) },
    { name: `Start ${COIN_NAME}.command`, data: Buffer.from(sh), exec: true },
    { name: `Stop ${COIN_NAME}.command`, data: Buffer.from(stopSh), exec: true },
    { name: `Go back to the old ${COIN_NAME}.bat`, data: Buffer.from(backBat) },
    { name: `Go back to the old ${COIN_NAME}.command`, data: Buffer.from(backSh), exec: true },
  ];
}

function guide(seeds: string[], bundledNode = false): string {
  const join = seeds.length
    ? `Your node connects to the network by itself (the address of a node to start from is built in).
If the dashboard still shows 0 peers after a minute, ask the friend who invited you for their current address and paste it
in: Network tab -> Link another PC.`
    : `Ask the friend who sent you this for their node's address, then paste it in:
Network tab -> Link another PC.`;
  return `${COIN_NAME.toUpperCase()}: a quantum-safe coin you mine on your own computer
========================================================

FIRST, THE PHONE CALL
  A ${COIN_NAME} file that arrives in chat is fake until you have phoned me. Phone me yourself, on the number you
  already have, before you open "Start ${COIN_NAME}". Then we compare the zip's fingerprint, read aloud:
    Windows: right-click the Start button -> Terminal (or PowerShell), type  Get-FileHash  and a space, drag the
             zip onto the window and press Enter.
    Mac:     open Terminal, type  shasum -a 256  and a space, drag the zip onto the window and press Enter.
  All 64 letters and digits must be the same as mine. If even one differs, delete the file and tell me.
  You do this once. After that, new versions only come from inside ${COIN_NAME}.

WINDOWS${bundledNode ? `
  Nothing to install: Node.js comes built in (the "runtime" folder).
  1. Right-click this zip -> "Extract All". Keep the folder somewhere like Documents.
  2. Open the folder` : `
  1. Install Node.js (version 24 or newer) from https://nodejs.org
  2. Right-click this zip -> "Extract All". Keep the folder somewhere like Documents.
  3. Open the folder`} and double-click "Start ${COIN_NAME}". Your dashboard opens in the browser.
     If Windows asks whether to allow "Node.js" on networks, choose Private networks only.
     Windows may show a blue box, "Windows protected your PC". It shows that for any program it doesn't know, good
     or bad, and it can't tell you whether this one is really Groat. The fingerprint on the call does that. If it
     matched: "More info", then "Run anyway". If you see that box on any other day, stop and phone me.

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
  Only from inside ${COIN_NAME}: open the dashboard on this PC, Network tab, "Update ${COIN_NAME}". It fetches the new
  version itself, checks who signed it, waits three days, and asks you first.
  Never open a new ${COIN_NAME} file from a chat, an email or a web page, even if it seems to come from me.
  If the dashboard says updates aren't set up yet, phone me: we'll do it together on the call.
  Keep this folder: after an update, "Start ${COIN_NAME}" in it opens the new version.
  If a new version won't start, or keeps stopping in its first hour, the one before it comes back by itself within
  minutes. Later, or if the dashboard won't open: double-click "Go back to the old ${COIN_NAME}" in this folder. Your
  coins stay as they are. If ${COIN_NAME} says another program is using its port, or the disk is full, going back won't help:
  close that program or make some room, and it opens by itself.

GOOD TO KNOW
  - On Windows, Groat mines on your graphics card if it has one (about 60x faster than the processor on
    our test PC). On Mac and Linux it mines on the processor; to use the graphics card there, open a
    terminal in the folder this ${COIN_NAME} runs from (Network tab, "Update ${COIN_NAME}", shows which) and run:
    npm install
    An update takes that along if it can. If mining is slow again after one, do the same in the folder shown then.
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

/** The built-in Node.js of a Windows package. */
export const runtimeEntries = (exe: Buffer, licence: Buffer, version: string): Entry[] => [
  { name: 'runtime/node.exe', data: exe },
  { name: 'runtime/LICENSE.txt', data: licence },
  { name: 'runtime/README.txt', data: Buffer.from(crlf(`This is the official Node.js runtime (${version}, by the OpenJS Foundation), so ${COIN_NAME} runs
without installing anything. "Start ${COIN_NAME}" uses it automatically. It is free software under the
licence in LICENSE.txt; the original comes from https://nodejs.org.
`)) },
];

/** The official Node.js runtime running this, to bundle into Windows packages, or null if it can't be. */
export function bundledRuntime(): Entry[] | null {
  if (process.platform !== 'win32' || !/(^|[\\/])node\.exe$/i.test(process.execPath) || !existsSync(NODE_LICENSE)) return null;
  return runtimeEntries(readFileSync(process.execPath), readFileSync(NODE_LICENSE), process.version);
}

/** Whether a node.exe is the very file nodejs.org published as this version. */
async function officialNode(exe: Buffer): Promise<boolean> {
  try {
    const list = await (await fetch(`https://nodejs.org/dist/${process.version}/SHASUMS256.txt`, { signal: AbortSignal.timeout(15_000) })).text();
    return list.split(/\r?\n/).includes(`${sha256(exe)}  win-${process.arch}/node.exe`);
  } catch { return false; }
}

/** Everything in a Groat zip: the program, what's made for this zip (seeds, guide, starters), and the list of it all. */
export function packageEntries(program: Entry[], seeds: string[]): Entry[] {
  const made = (name: string) => name === 'seeds.json' || name === 'START HERE.txt' || name === FILE_LIST;
  const start = starters();
  const entries = program.filter((e) => !made(e.name) && !start.some((s) => s.name === e.name)).map((e) =>
    e.name === 'README.md' ? { ...e, data: Buffer.from(publicReadme(lf(e.data.toString('utf8')))) }
      : e.name.endsWith('.sh') ? { ...e, data: Buffer.from(lf(e.data.toString('utf8'))) } : e); // it runs on Linux, wherever this is packed
  entries.push(...start);
  // The list leaves out what differs from friend to friend.
  entries.push({ name: FILE_LIST, data: writeList(entries) });
  entries.push({ name: 'seeds.json', data: Buffer.from(JSON.stringify(seeds, null, 2) + '\n') });
  entries.push({ name: 'START HERE.txt', data: Buffer.from(crlf(guide(seeds, entries.some((e) => e.name === 'runtime/node.exe')))) });
  // Last line of defence: refuse to write anything that looks like keys or private data.
  const leaked = entries.filter((e) => SECRET.test(e.name));
  if (leaked.length) throw new Error(`refusing to share private files: ${leaked.map((e) => e.name).join(', ')}`);
  return entries;
}

/** The starting addresses in a package: `invite` first, then those of this copy, without the ones the owner took off the list. */
export function startSeeds(invite: string[], from: string, without: string[] = []): string[] {
  let seeds: string[] = [];
  // In the form the node writes them, however they were typed in: that's also how the ones taken off are kept.
  try { seeds = JSON.parse(readFileSync(join(from, 'seeds.json'), 'utf8')).map(normalizePeer).filter(Boolean); } catch { /* none */ }
  return [...new Set([...invite, ...seeds.filter((s) => !without.includes(s))])];
}

/** Builds the zip. `invite`: internet addresses of your node to build in as seeds. `runtime`: bundle Node (Windows). `without`: starting addresses you took off your list. */
export async function makeSharePackage(invite: string[], outDir = desktopDir(), opts: { runtime?: boolean; root?: string; without?: string[] } = {}) {
  const from = opts.root ?? root;
  let program = programFiles(from);
  if (opts.runtime === false) program = program.filter((e) => !e.name.startsWith('runtime/'));
  else if (!program.some((e) => e.name === 'runtime/node.exe')) {
    const runtime = bundledRuntime();
    if (runtime && await officialNode(runtime[0].data)) program.push(...runtime);
  }
  const seeds = startSeeds(invite, from, opts.without);
  const entries = packageEntries(program, seeds);
  const data = await writeZip(entries, COIN_NAME);
  const path = join(outDir, `${COIN_NAME}-for-friends.zip`);
  writeFileSync(path, data);
  return { path, bytes: data.length, files: entries.length, seeds, invite, fingerprint: spoken(sha256(data)), withNode: entries.some((e) => e.name === 'runtime/node.exe') };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // Ask the running node what a friend can join through, as the dashboard's button does. (An older one only knows its public nodes.)
  let invite: string[] = [], without: string[] = [], unsure = '';
  try {
    const ask = async (path: string): Promise<any> => (await fetch(`http://127.0.0.1:${DEFAULT_PORT}/api/${path}`, { signal: AbortSignal.timeout(8000) })).json();
    const i = await ask('invite');
    invite = i.seeds ?? (await ask('network')).publicNodes.map((p: any) => p.address).slice(0, 4);
    ({ without = [], unsure = '' } = i);
  } catch { /* node not running: no address built in */ }
  const r = await makeSharePackage(invite, undefined, { without });
  console.log(`Made ${r.path}  (${(r.bytes / 1e6).toFixed(1)} MB, ${r.files} files)`);
  const others = r.seeds.filter((s) => !r.invite.includes(s));
  if (r.invite.length) console.log(`It joins through: ${r.invite.join(', ')}. Not yours, or not one you know? Then don't pass this package on.`);
  if (others.length) console.log(`It ${r.invite.length ? 'also ' : ''}joins through: ${others.join(', ')}. That came with your own ${COIN_NAME}.`);
  if (!r.invite.length && (unsure || !others.length)) console.log(unsure ? `Your own address isn't in it: other nodes say it's ${unsure}, but ${COIN_NAME} couldn't check that. If it is, your friend can add it on their Network tab.`
    : `No address built in (open Groat to the internet first, or your friend pastes your address in).`);
  console.log(`Its fingerprint: ${r.fingerprint}`);
  console.log('No keys, wallet or chain data are included. Tell your friend: "A Groat file that arrives in chat is fake until you have phoned me."');
  console.log('When they phone you, read the fingerprint aloud before they open the file.');
}
