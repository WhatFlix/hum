// Runs the node and the GPU miner quietly in the background (no windows), restarting
// either one if it crashes.
//
//   npm run up                start in the background (does nothing if already running)
//   npm run up -- --no-miner  node only
//   npm run down              stop everything
//   npm run status            what's running, and what the node reports
//   npm run autostart -- on   also start in the background whenever you log in to Windows
//   npm run autostart -- off
//
// Logs: Groat Data/logs/node.log and miner.log (rotated at 5 MB). See paths.ts for where Groat Data is.
// Mining power (0 = paused … 100 %) is set from the dashboard, not here.
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type WriteStream } from 'node:fs';
import { writeFileAtomic } from './safefile.ts';
import { homedir, uptime } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COIN_NAME, DEFAULT_P2P_PORT, DEFAULT_PORT } from './config.ts';
import { DEFAULT_DATA_DIR } from './paths.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = DEFAULT_DATA_DIR;
const logDir = join(dataDir, 'logs');
const stateFile = join(dataDir, 'daemon.json');
const MAX_LOG = 5_000_000;
/** Optional: Cloudflare's tunnel program. When it's here, the runner keeps a tunnel open so phones and friends can
 *  reach this node's public port from anywhere, even behind a router that blocks incoming connections (Starlink). */
const tunnelExe = join(dataDir, 'tools', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
/** The tunnel's current public address, for the node to show. Quick tunnels get a new address each time they start. */
const tunnelFile = join(dataDir, 'tunnel.json');

interface State {
  supervisor: number;
  /** The program folder this Groat runs from (absent before 0.6). */
  program?: string;
  started: string;
  miner: boolean;
  pids: Record<string, number>;
}

const alive = (pid?: number) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Before 0.6 the state lived in the program folder's own data folder. */
const legacyStateFile = join(root, 'data', 'daemon.json');
/** Groat was called Hum until 0.7: a Hum running in the background keeps its state in "Hum Data". */
const humStateFile = join(homedir(), 'Hum Data', 'daemon.json');
const humStartupScript = join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'Hum.vbs');

function readState(file = stateFile): State | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/\u0000+/g, ''));
  } catch {
    return null;
  }
}

/** State written before the PC last started belongs to processes that no longer exist; their pids may now be other programs'. */
const fromThisBoot = (s: State) => Date.parse(s.started) > Date.now() - uptime() * 1000;

const running = () => {
  const s = readState();
  return s && fromThisBoot(s) && alive(s.supervisor) ? s : null;
};

// ---- commands --------------------------------------------------------------------

const sameFolder = (a?: string) => !!a && a.toLowerCase() === root.toLowerCase();

/** Stops the background processes listed in a state file. */
function stopFrom(s: State) {
  // Supervisor first, so it can't restart what we stop next.
  for (const pid of [s.supervisor, ...Object.values(s.pids)]) if (alive(pid)) process.kill(pid);
}

async function nodeAnswers(): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${DEFAULT_PORT}/api/info`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

async function up(withMiner: boolean) {
  const s = running();
  if (s && sameFolder(s.program)) return console.log(`${COIN_NAME} is already running in the background (supervisor pid ${s.supervisor}).`);
  if (s) {
    // Another copy of Groat (usually the previous version, in another folder) is running: this one takes over.
    stopFrom(s);
    console.log(`Stopped the ${COIN_NAME} that was running from ${s.program ?? 'another folder'}; starting this one instead.`);
  }
  const old = readState(legacyStateFile);
  if (old && fromThisBoot(old) && alive(old.supervisor)) {
    stopFrom(old); // this same folder, started by a version before 0.6
    rmSync(legacyStateFile, { force: true });
    console.log(`Stopped the older ${COIN_NAME} that was running from this folder.`);
  }
  const hum = readState(humStateFile);
  if (hum && fromThisBoot(hum) && alive(hum.supervisor)) {
    stopFrom(hum); // Hum, Groat's earlier name: same ports, so only one can run
    rmSync(humStateFile, { force: true });
    console.log(`Stopped Hum (${COIN_NAME}'s earlier name) that was running from ${hum.program ?? 'another folder'}.`);
  }
  // Hum's start-at-login would bring Hum back at the next login and block the ports: Groat takes it over.
  if (process.platform === 'win32' && existsSync(humStartupScript) && readFileSync(humStartupScript, 'utf16le').includes('daemon.ts')) {
    rmSync(humStartupScript, { force: true });
    autostart('on');
  }
  for (let i = 0; i < 20 && (await nodeAnswers()); i++) await new Promise((r) => setTimeout(r, 500));
  if (await nodeAnswers()) {
    console.error(`Another ${COIN_NAME} is already running on this computer, probably an older version in another folder.`);
    console.error(`Double-click "Stop ${COIN_NAME}" in that folder (or restart the computer), then start this one again.`);
    process.exit(1);
  }
  // Start-at-login follows whichever copy of Groat was started last, so an update doesn't bring the old one back.
  if (process.platform === 'win32' && existsSync(startupScript) && !readFileSync(startupScript, 'utf16le').includes(fileURLToPath(import.meta.url))) autostart('on');
  mkdirSync(logDir, { recursive: true });
  const child = spawn(process.execPath, ['--no-warnings', fileURLToPath(import.meta.url), 'supervise', withMiner ? '--miner' : '--no-miner'], {
    cwd: root, detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.unref();
  console.log(`${COIN_NAME} started in the background${withMiner ? ' (node + miner)' : ' (node only)'}.`);
  console.log(`Dashboard: http://127.0.0.1:${DEFAULT_PORT}    Stop: npm run down`);
  console.log(`Your wallet, chain and logs: ${dataDir}`);
}

function down() {
  let stopped = false;
  for (const file of [stateFile, legacyStateFile]) {
    const s = readState(file);
    if (s && fromThisBoot(s)) {
      stopFrom(s);
      stopped = true;
    }
    rmSync(file, { force: true });
  }
  console.log(stopped ? `${COIN_NAME} stopped.` : `${COIN_NAME} is not running in the background.`);
}

async function status() {
  const s = running();
  if (!s) return console.log(`${COIN_NAME} is not running in the background. Start it with: npm run up`);
  console.log(`${COIN_NAME} running since ${new Date(s.started).toLocaleString()}`);
  for (const [name, pid] of Object.entries(s.pids)) console.log(`  ${name.padEnd(6)} pid ${pid}  ${alive(pid) ? 'running' : 'restarting'}`);
  try {
    const i: any = await (await fetch(`http://127.0.0.1:${DEFAULT_PORT}/api/info`)).json();
    const rate = i.miners.reduce((t: number, m: any) => t + m.hashrate, 0);
    console.log(`  block #${i.height}, mining power ${i.miningPower}%, ${rate >= 1000 ? (rate / 1000).toFixed(2) + " kH/s" : rate.toFixed(0) + " H/s"}, ${i.peers} peer(s)`);
  } catch {
    console.log('  node is starting up…');
  }
}

/** Windows: a tiny script in the Startup folder that runs `up` hidden at every login. */
const startupScript = join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', `${COIN_NAME}.vbs`);

function autostart(mode: string | undefined) {
  if (process.platform !== 'win32') return console.log('Start-at-login is set up for Windows only.');
  if (mode === 'on') {
    const cmd = `"${process.execPath}" --no-warnings "${fileURLToPath(import.meta.url)}" up`;
    // VBScript doubles quotes inside strings; window style 0 = hidden.
    // UTF-16 with a byte-order mark, so folder names with accents work (Windows Script Host reads plain
    // files in the old code page).
    writeFileSync(startupScript, Buffer.from(`\ufeffCreateObject("WScript.Shell").Run "${cmd.replaceAll('"', '""')}", 0, False\r\n`, 'utf16le'));
    console.log(`On: ${COIN_NAME} will start in the background when you log in.\n  (${startupScript})`);
  } else if (mode === 'off') {
    rmSync(startupScript, { force: true });
    console.log(`Off: ${COIN_NAME} will no longer start when you log in.`);
  } else {
    console.log(`Start at login is ${existsSync(startupScript) ? 'on' : 'off'}. Use: npm run autostart -- on|off`);
  }
}

// ---- supervisor (the hidden background process) -------------------------------------

function supervise(withMiner: boolean) {
  const state: State = { supervisor: process.pid, program: root, started: new Date().toISOString(), miner: withMiner, pids: {} };
  const save = () => writeFileAtomic(stateFile, JSON.stringify(state, null, 2));
  save();

  function logStream(name: string): () => WriteStream {
    const file = join(logDir, `${name}.log`);
    let stream = createWriteStream(file, { flags: 'a' });
    setInterval(() => {
      try {
        if (statSync(file).size < MAX_LOG) return;
        stream.end();
        renameSync(file, file + '.old'); // keeps one previous log
        stream = createWriteStream(file, { flags: 'a' });
      } catch { /* try again next time */ }
    }, 60_000).unref();
    return () => stream;
  }

  function run(name: string, script: string, delayMs = 0, cmd?: { exe: string; args: string[]; onOutput?: (text: string) => void; onExit?: () => void }) {
    const out = logStream(name);
    let fails = 0;
    const start = () => {
      const startedAt = Date.now();
      const child: ChildProcess = spawn(cmd ? cmd.exe : process.execPath, cmd ? cmd.args : ['--no-warnings', join(root, 'src', script)], {
        cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
      const seen = (d: Buffer) => { out().write(d); cmd?.onOutput?.(String(d)); };
      child.stdout!.on('data', seen);
      child.stderr!.on('data', seen);
      child.on('error', (e) => out().write(`\n[${new Date().toISOString()}] ${name} could not start: ${e.message}\n`));
      state.pids[name] = child.pid!;
      save();
      child.on('exit', (code) => {
        cmd?.onExit?.();
        fails = Date.now() - startedAt < 60_000 ? fails + 1 : 0; // crashing straight away? back off
        const wait = Math.min(60_000, 3_000 * 2 ** Math.min(fails, 5));
        out().write(`\n[${new Date().toISOString()}] ${name} exited (code ${code}); restarting in ${wait / 1000}s\n`);
        setTimeout(start, wait);
      });
    };
    setTimeout(start, delayMs);
  }

  run('node', 'server.ts');
  if (withMiner) run('miner', 'miner.ts', 3_000); // the miner retries until the node is up anyway
  rmSync(tunnelFile, { force: true });
  if (existsSync(tunnelExe)) {
    // Only the public port (blocks, phone wallet) goes through the tunnel: never the wallet port or the phone dashboard.
    run('tunnel', '', 5_000, {
      exe: tunnelExe,
      args: ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${DEFAULT_P2P_PORT}`],
      onOutput: (text) => {
        const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text);
        if (m) writeFileAtomic(tunnelFile, JSON.stringify({ url: m[0], since: new Date().toISOString() }));
      },
      onExit: () => rmSync(tunnelFile, { force: true }),
    });
  }
}

// ---- entry -----------------------------------------------------------------------------

const [cmd, arg] = process.argv.slice(2);
switch (cmd) {
  case 'up': await up(arg !== '--no-miner'); break;
  case 'down': down(); break;
  case 'status': await status(); break;
  case 'autostart': autostart(arg); break;
  case 'supervise': supervise(arg !== '--no-miner'); break;
  default: console.log('usage: daemon.ts up [--no-miner] | down | status | autostart [on|off]');
}
