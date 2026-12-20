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
// Logs: data/logs/node.log and data/logs/miner.log (rotated at 5 MB).
// Mining power (0 = paused … 100 %) is set from the dashboard, not here.
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type WriteStream } from 'node:fs';
import { writeFileAtomic } from './safefile.ts';
import { homedir, uptime } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COIN_NAME, DEFAULT_PORT } from './config.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = join(root, 'data');
const logDir = join(dataDir, 'logs');
const stateFile = join(dataDir, 'daemon.json');
const MAX_LOG = 5_000_000;

interface State {
  supervisor: number;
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

function readState(): State | null {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8').replace(/\u0000+/g, ''));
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

function up(withMiner: boolean) {
  const s = running();
  if (s) return console.log(`${COIN_NAME} is already running in the background (supervisor pid ${s.supervisor}).`);
  mkdirSync(logDir, { recursive: true });
  const child = spawn(process.execPath, ['--no-warnings', fileURLToPath(import.meta.url), 'supervise', withMiner ? '--miner' : '--no-miner'], {
    cwd: root, detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.unref();
  console.log(`${COIN_NAME} started in the background${withMiner ? ' (node + miner)' : ' (node only)'}.`);
  console.log(`Dashboard: http://127.0.0.1:${DEFAULT_PORT}    Stop: npm run down    Logs: data/logs/`);
}

function down() {
  const s = readState();
  if (!s || !fromThisBoot(s)) {
    rmSync(stateFile, { force: true });
    return console.log(`${COIN_NAME} is not running in the background.`);
  }
  // Supervisor first, so it can't restart what we stop next.
  for (const pid of [s.supervisor, ...Object.values(s.pids)]) if (alive(pid)) process.kill(pid);
  rmSync(stateFile, { force: true });
  console.log(`${COIN_NAME} stopped.`);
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
  const state: State = { supervisor: process.pid, started: new Date().toISOString(), miner: withMiner, pids: {} };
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

  function run(name: string, script: string, delayMs = 0) {
    const out = logStream(name);
    let fails = 0;
    const start = () => {
      const startedAt = Date.now();
      const child: ChildProcess = spawn(process.execPath, ['--no-warnings', join(root, 'src', script)], {
        cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
      child.stdout!.on('data', (d) => out().write(d));
      child.stderr!.on('data', (d) => out().write(d));
      state.pids[name] = child.pid!;
      save();
      child.on('exit', (code) => {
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
}

// ---- entry -----------------------------------------------------------------------------

const [cmd, arg] = process.argv.slice(2);
switch (cmd) {
  case 'up': up(arg !== '--no-miner'); break;
  case 'down': down(); break;
  case 'status': await status(); break;
  case 'autostart': autostart(arg); break;
  case 'supervise': supervise(arg !== '--no-miner'); break;
  default: console.log('usage: daemon.ts up [--no-miner] | down | status | autostart [on|off]');
}
