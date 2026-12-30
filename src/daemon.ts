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
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type WriteStream } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { writeFileAtomic } from './safefile.ts';
import { homedir, tmpdir, totalmem, uptime } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COIN_NAME, DEFAULT_P2P_PORT, DEFAULT_PORT, TEST_CHAIN } from './config.ts';
import { DEFAULT_DATA_DIR, refuseOtherChain } from './paths.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = DEFAULT_DATA_DIR;
try { refuseOtherChain(dataDir); } catch (e) { console.error((e as Error).message); process.exit(1); }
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
  /** Set when it couldn't open a control channel: only its process numbers can stop it. */
  noChannel?: boolean;
  /** Its version (absent up to 1.3.0, whose runner also has no control channel: see ask). */
  version?: string;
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

/** This copy's version, read when needed: an update may have been unzipped over it since. */
const version = (): string => { try { return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version; } catch { return ''; } };

// ---- control channel -------------------------------------------------------------
// The runner listens on a private local channel (a named pipe on Windows, a socket file elsewhere) for as long as it
// lives. Only one can hold it, so there's never a second runner; and only a real one answers, so neither a wrong clock
// nor a process number another program has since been given can fool Start or Stop.

const channelId = createHash('sha256').update(dataDir.toLowerCase()).digest('hex').slice(0, 16);
/** Where it can be, first choice first: some drives (USB sticks, network shares) can't hold a socket file. */
const channels = process.platform === 'win32' ? [`\\\\.\\pipe\\groat-${channelId}`]
  : [join(dataDir, 'runner.sock'), join(tmpdir(), `groat-${channelId}.sock`)].filter((p) => Buffer.byteLength(p) < 100);

/** Asks the runner something. Null if there is none (or it's from before the channel). */
async function ask(what: 'who' | 'stop'): Promise<State | null> {
  for (const c of channels) { const s = await askOn(c, what); if (s) return s; }
  return null;
}

function askOn(channel: string, what: 'who' | 'stop'): Promise<State | null> {
  return new Promise((done) => {
    let text = '';
    const s = connect(channel, () => s.write(`${what}\n`));
    s.setTimeout(5_000, () => s.destroy());
    s.on('data', (d) => { text += d; });
    s.on('error', () => { /* 'close' follows */ });
    s.on('close', () => { try { done(JSON.parse(text)); } catch { done(null); } });
  });
}

/** Whether the processes named by a state file whose runner has no channel (from before it, or it couldn't open one) are still that Groat. */
async function olderRuns(s: State | null): Promise<boolean> {
  if (!s || (s.version && !s.noChannel) || !alive(s.supervisor)) return false;
  return fromThisBoot(s) || (s.version ? await isOurNode(s) : await nodeAnswers()); // the clock may have been put right since
}

/** Whether the node that answers is the very process this state file names. */
async function isOurNode(s: State): Promise<boolean> {
  try {
    const i: any = await (await fetch(`http://127.0.0.1:${DEFAULT_PORT}/api/info`, { signal: AbortSignal.timeout(1500) })).json();
    return !!i.pid && i.pid === s.pids.node;
  } catch {
    return false;
  }
}

async function running(): Promise<State | null> {
  const s = await ask('who');
  if (s) return s;
  const old = readState();
  return await olderRuns(old) ? old : null;
}

/** A runner that was killed (Task Manager) can leave its node and miner behind. While that very node answers, they're still those. */
async function stopLeftovers(): Promise<boolean> {
  const s = readState();
  if (!s?.version || !(await isOurNode(s))) return false;
  for (const pid of Object.values(s.pids)) if (alive(pid)) process.kill(pid);
  return true;
}

/** Stops a running Groat and waits until it's gone. */
async function stopRunning(s: State) {
  if (!s.version || s.noChannel) return stopFrom(s);
  await ask('stop');
  for (let i = 0; i < 40 && (await ask('who')); i++) await new Promise((r) => setTimeout(r, 250));
}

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
  const s = await running();
  if (s && sameFolder(s.program) && s.version === version()) return console.log(`${COIN_NAME} is already running in the background (supervisor pid ${s.supervisor}).`);
  if (s) {
    // Another copy of Groat (usually the previous version, in another folder or updated in place) is running: this one takes over.
    await stopRunning(s);
    console.log(sameFolder(s.program) ? `Stopped version ${s.version ?? 'before this one'}; starting ${version()} instead.`
      : `Stopped the ${COIN_NAME} that was running from ${s.program ?? 'another folder'}; starting this one instead.`);
  }
  if (!s && await stopLeftovers()) console.log(`Stopped what was left of a ${COIN_NAME} that was cut off.`);
  // The test chain leaves everything of the real one alone, older versions included.
  const old = TEST_CHAIN ? null : readState(legacyStateFile);
  if (old && fromThisBoot(old) && alive(old.supervisor)) {
    stopFrom(old); // this same folder, started by a version before 0.6
    rmSync(legacyStateFile, { force: true });
    console.log(`Stopped the older ${COIN_NAME} that was running from this folder.`);
  }
  const hum = TEST_CHAIN ? null : readState(humStateFile);
  if (hum && fromThisBoot(hum) && alive(hum.supervisor)) {
    stopFrom(hum); // Hum, Groat's earlier name: same ports, so only one can run
    rmSync(humStateFile, { force: true });
    console.log(`Stopped Hum (${COIN_NAME}'s earlier name) that was running from ${hum.program ?? 'another folder'}.`);
  }
  // Hum's start-at-login would bring Hum back at the next login and block the ports: Groat takes it over.
  if (!TEST_CHAIN && process.platform === 'win32' && existsSync(humStartupScript) && readFileSync(humStartupScript, 'utf16le').includes('daemon.ts')) {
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

async function down() {
  let stopped = false;
  const live = await ask('who');
  const s = readState();
  if (live) { await stopRunning(live); stopped = true; }
  else if (!(await olderRuns(s))) stopped = await stopLeftovers(); // otherwise its runner goes first, below
  for (const file of TEST_CHAIN ? [stateFile] : [stateFile, legacyStateFile]) {
    const s = readState(file);
    if (s && await olderRuns(s)) {
      stopFrom(s);
      stopped = true;
    }
    rmSync(file, { force: true });
  }
  if (!stopped && await nodeAnswers()) {
    return console.log(`${COIN_NAME} isn't running in the background from here, but something is answering at http://127.0.0.1:${DEFAULT_PORT}: a copy in another folder or a terminal. Stop it there, or restart the computer.`);
  }
  console.log(stopped ? `${COIN_NAME} stopped.` : `${COIN_NAME} is not running in the background.`);
}

async function status() {
  const s = await running();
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
  if (TEST_CHAIN) return console.log('The test chain does not start at login.'); // the script would start the real one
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

async function supervise(withMiner: boolean) {
  const state: State = { supervisor: process.pid, program: root, version: version(), started: new Date().toISOString(), miner: withMiner, pids: {} };
  // Nothing here may stop the runner: with a full disk it carries on, and writes again once there's room.
  const attempt = (write: () => void) => { try { write(); } catch { /* next time */ } };
  const save = () => attempt(() => writeFileAtomic(stateFile, JSON.stringify(state, null, 2)));
  const children = new Map<string, ChildProcess>();
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    attempt(() => rmSync(stateFile, { force: true }));
    attempt(() => rmSync(tunnelFile, { force: true }));
    const left = [...children.values()].filter((c) => c.exitCode === null && c.signalCode === null);
    let n = left.length;
    const gone = () => { if (--n <= 0) process.exit(0); };
    for (const c of left) { c.once('exit', gone); c.kill(); }
    if (!left.length) process.exit(0);
    setTimeout(() => { for (const c of left) c.kill('SIGKILL'); process.exit(0); }, 5_000);
  };
  const answer = (s: Socket) => {
    s.on('error', () => { /* the asker went away */ });
    s.on('data', (d) => {
      s.end(JSON.stringify(state));
      if (String(d).trim() === 'stop') stop();
    });
  };
  /** Takes the channel: 'taken' if another runner has it, 'unusable' if this place can't hold one. */
  const hold = (channel: string, retried = false) => new Promise<'held' | 'taken' | 'unusable'>((done) => {
    const server = createServer(answer);
    server.once('error', async (e: NodeJS.ErrnoException) => {
      if (e.code !== 'EADDRINUSE') return done('unusable');
      if (process.platform === 'win32' || (await askOn(channel, 'who'))) return done('taken');
      if (retried) return done('unusable');
      attempt(() => rmSync(channel, { force: true })); // a socket file left behind by a power cut
      done(await hold(channel, true));
    });
    server.listen(channel, () => { server.on('error', () => { /* carry on */ }); done('held'); });
  });
  let channel = '';
  for (const c of channels) {
    const r = await hold(c);
    if (r === 'taken') process.exit(0); // Groat was started twice at once: the other one runs it
    if (r === 'held') { channel = c; break; }
  }
  if (!channel) state.noChannel = true;
  // Someone tidying up may delete the socket file: put it back, or Stop couldn't reach this runner. And if two runners
  // started at the same moment over a file left by a power cut, the one that lost the channel gives way.
  else if (process.platform !== 'win32') setInterval(async () => {
    if (stopping) return;
    if (!existsSync(channel)) return void hold(channel, true);
    const holder = await askOn(channel, 'who');
    if (holder && holder.supervisor !== process.pid) stop();
  }, 5_000).unref();
  if (process.platform !== 'win32') process.on('SIGTERM', stop);
  save();

  function logStream(name: string): (text: string | Buffer) => void {
    const file = join(logDir, `${name}.log`);
    let stream: WriteStream | null = null;
    const open = () => {
      const s = createWriteStream(file, { flags: 'a' });
      s.on('error', () => { if (stream === s) stream = null; }); // full disk: lines are dropped until it opens again
      stream = s;
    };
    open();
    setInterval(() => attempt(() => {
      if (!stream) return open();
      if (statSync(file).size < MAX_LOG) return;
      renameSync(file, file + '.old'); // keeps one previous log
      const before = stream;
      open();
      before.end();
    }), 60_000).unref();
    return (text) => { stream?.write(text); };
  }

  function run(name: string, script: string, delayMs = 0, cmd?: { exe: string; args: string[]; onOutput?: (text: string) => void; onExit?: () => void }, options: string[] = []) {
    const out = logStream(name);
    let fails = 0;
    const again = (startedAt: number) => {
      fails = Date.now() - startedAt < 60_000 ? fails + 1 : 0; // failing straight away? back off
      const wait = Math.min(60_000, 3_000 * 2 ** Math.min(fails, 5));
      out(`[${new Date().toISOString()}] restarting ${name} in ${wait / 1000}s\n`);
      setTimeout(start, wait);
    };
    const start = () => {
      if (stopping) return;
      const startedAt = Date.now();
      let child: ChildProcess;
      try {
        child = spawn(cmd ? cmd.exe : process.execPath, cmd ? cmd.args : ['--no-warnings', ...options, join(root, 'src', script)], {
          cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        });
      } catch (e: any) { // Windows refuses some files outright: half-downloaded, or blocked by antivirus
        out(`\n[${new Date().toISOString()}] ${name} could not start: ${e?.message ?? e}\n`);
        delete state.pids[name];
        save();
        return again(startedAt);
      }
      children.set(name, child);
      const seen = (d: Buffer) => { out(d); cmd?.onOutput?.(String(d)); };
      child.stdout?.on('data', seen);
      child.stderr?.on('data', seen);
      child.on('error', (e) => {
        out(`\n[${new Date().toISOString()}] ${name} could not start: ${e.message}\n`);
        if (!child.pid) again(startedAt); // it never ran, so there will be no 'exit'
      });
      if (child.pid) state.pids[name] = child.pid; else delete state.pids[name];
      save();
      child.on('exit', (code) => {
        cmd?.onExit?.();
        out(`\n[${new Date().toISOString()}] ${name} exited (code ${code})\n`);
        again(startedAt);
      });
    };
    setTimeout(start, delayMs);
  }

  // The whole chain's index is kept in memory: let the node use up to 60% of this PC's (at most 8 GB) before giving up.
  run('node', 'server.ts', 0, undefined, [`--max-old-space-size=${Math.min(8192, Math.max(1024, Math.round(totalmem() / 1048576 * 0.6)))}`]);
  if (withMiner) run('miner', 'miner.ts', 3_000); // the miner retries until the node is up anyway
  attempt(() => rmSync(tunnelFile, { force: true }));
  if (existsSync(tunnelExe)) {
    // Only the public port (blocks, phone wallet) goes through the tunnel: never the wallet port or the phone dashboard.
    run('tunnel', '', 5_000, {
      exe: tunnelExe,
      args: ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${DEFAULT_P2P_PORT}`],
      onOutput: (text) => {
        const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text);
        if (m) attempt(() => writeFileAtomic(tunnelFile, JSON.stringify({ url: m[0], since: new Date().toISOString() })));
      },
      onExit: () => attempt(() => rmSync(tunnelFile, { force: true })),
    });
  }
}

// ---- entry -----------------------------------------------------------------------------

const [cmd, arg] = process.argv.slice(2);
switch (cmd) {
  case 'up': await up(arg !== '--no-miner'); break;
  case 'down': await down(); break;
  case 'status': await status(); break;
  case 'autostart': autostart(arg); break;
  case 'supervise': await supervise(arg !== '--no-miner'); break;
  default: console.log('usage: daemon.ts up [--no-miner] | down | status | autostart [on|off]');
}
