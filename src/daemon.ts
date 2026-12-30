// Runs the node and the GPU miner quietly in the background (no windows), restarting
// either one if it crashes.
//
//   npm run up                start in the background (does nothing if already running)
//   npm run up -- --no-miner  node only
//   npm run down              stop everything
//   npm run back              go back to the version from before the last update, also when the dashboard won't open
//   npm run status            what's running, and what the node reports
//   npm run autostart -- on   also start in the background whenever you log in to Windows
//   npm run autostart -- off
//
// Logs: Groat Data/logs/node.log and miner.log (rotated at 5 MB). See paths.ts for where Groat Data is.
// Mining power (0 = paused … 100 %) is set from the dashboard, not here.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type WriteStream } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { writeFileAtomic } from './safefile.ts';
import { homedir, tmpdir, totalmem, uptime } from 'node:os';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COIN_NAME, DEFAULT_P2P_PORT, DEFAULT_PORT } from './config.ts';
import { DEFAULT_DATA_DIR } from './paths.ts';
import { addRun, describeCopy, DISK_FULL, diskFull, failTrial, inCharge, leftBehind, nodeFor, onlyPins, onTrial, OUTSIDE, passTrial, PORT_TAKEN, putBack, readCurrent, runs, settleTrial, startTrial, tidyVersions, versionsDir } from './versions.ts';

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
  /** Set when it couldn't open a control channel: only its process numbers can stop it. */
  noChannel?: boolean;
  /** Its version (absent up to 1.3.0, whose runner also has no control channel: see ask). */
  version?: string;
  started: string;
  miner: boolean;
  pids: Record<string, number>;
  /** How often in a row the node stopped by its own fault, and what outside Groat keeps it from running now, if anything. */
  faults?: number;
  problem?: string;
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
    const res = await fetch(`http://127.0.0.1:${DEFAULT_PORT}/api/info`, { signal: AbortSignal.timeout(1500) });
    return res.ok && typeof (await res.json() as any)?.height === 'number'; // another program can answer there too
  } catch {
    return false;
  }
}

/** Whether something is listening on the dashboard's port. */
const portTaken = () => new Promise<boolean>((done) => {
  const s = connect(DEFAULT_PORT, '127.0.0.1', () => { s.destroy(); done(true); });
  s.setTimeout(1500, () => { s.destroy(); done(false); });
  s.on('error', () => done(false));
});

/** Runs a command of another copy of Groat, and waits for it. */
const runCopy = (folder: string, ...args: string[]) => spawnSync(nodeFor(folder), ['--no-warnings', join(folder, 'src', 'daemon.ts'), ...args], { cwd: folder, stdio: 'inherit', windowsHide: true }).status;
/** `up` ends with this when a Groat it can't stop is in the way: no fault of the copy that was opened. */
const IN_THE_WAY = 2;
/** And with this when it did start, but something outside Groat keeps it from opening for now. */
const WAITING = 3;

/**
 * The trial (see the stages in versions.ts): changes from this copy to another one, a new version or the one kept from
 * before. It runs as the copy that works, so if the other one doesn't start, this one comes back. (A long chain takes
 * minutes to load: it gets half an hour.) From then on, the other one's own background runner watches it.
 */
async function switchTo(folder: string, withMiner: boolean) {
  const own = describeCopy(root), next = describeCopy(folder);
  if (sameFolder(folder) || !runs(folder) || !next.version || (dirname(folder) !== versionsDir(dataDir) && folder !== readCurrent(dataDir)?.previous?.folder)) throw new Error(`${folder} isn't another copy of ${COIN_NAME}`);
  startTrial(own, next, dataDir);
  const code = runCopy(folder, 'up', ...(withMiner ? [] : ['--no-miner'])), nodes = new Set<number>();
  // Something else is in the way: that would stop the old one too, so it's no reason to go back.
  let ok = code === 0 || code === WAITING, blocked = code === IN_THE_WAY || diskFull(dataDir), seen = false;
  for (let answered = 0, waited = 0, last = Date.now(); ok && answered < 3;) {
    await new Promise((r) => setTimeout(r, 2_000));
    waited += Math.min(Date.now() - last, 10_000); last = Date.now(); // a PC that sleeps meanwhile doesn't use up the time
    const s = await running();
    if (!s && seen) return; // Stop Groat was pressed meanwhile: the next start decides
    if (s && !sameProgram(s.program, folder)) return; // someone started another copy
    if (s) { seen = true; if (s.pids.node) nodes.add(s.pids.node); }
    answered = s && await isOurNode(s) ? answered + 1 : 0;
    blocked = !!s?.problem;
    if ((s?.faults ?? nodes.size - 1) >= 3 || waited > 30 * 60_000) ok = false; // it keeps stopping, or never answers
  }
  if (ok || blocked) {
    passTrial(dataDir);
    if (process.platform === 'win32' && existsSync(startupScript)) runCopy(folder, 'autostart', 'on');
    return tidyVersions(dataDir);
  }
  runCopy(folder, 'down');
  failTrial(dataDir);
  await up(withMiner);
}
const sameProgram = (a: string | undefined, b: string) => !!a && a.toLowerCase() === b.toLowerCase();

async function up(withMiner: boolean) {
  const option = withMiner ? [] : ['--no-miner'], inUse = readCurrent(dataDir), trial = inUse?.stage === 'trial' && !sameFolder(inUse.folder);
  const s = await running();
  if (s && trial && sameProgram(s.program, inUse.folder)) return console.log(`${COIN_NAME} is changing over to ${inUse.version}. That can take a few minutes. To stop it, double-click "Go back to the old ${COIN_NAME}".`);
  if (trial) { settleTrial(dataDir); const c = readCurrent(dataDir); if (c?.trouble) console.log(c.trouble); }
  const newer = inCharge(describeCopy(root), dataDir);
  if (newer) {
    const gone = !runs(newer), { version: name } = readCurrent(dataDir)!;
    if (gone && s && sameProgram(s.program, newer)) return console.log(`${COIN_NAME} is already running in the background (supervisor pid ${s.supervisor}).`);
    if (!gone) console.log(`Opening the version of ${COIN_NAME} in use, ${name}.`);
    const code = gone ? 1 : runCopy(newer, 'up', ...option);
    if (code === 0 || code === IN_THE_WAY || code === WAITING) process.exit(code);
    if (diskFull(dataDir)) { console.error(OUTSIDE[DISK_FULL]); process.exit(1); }
    const old = putBack("wouldn't open on this PC", dataDir); // antivirus took some of it away, say
    if (!old) {
      if (gone) console.error(`${COIN_NAME} ${name} is the version in use, but its files are gone from ${newer}. An antivirus program may have taken them away. ${COIN_NAME} doesn't change to another version by itself, so nothing was opened. To use the version that's left: double-click "Go back to the old ${COIN_NAME}". And phone the owner.`);
      else console.error(`It didn't open. Try again in a moment. If it still won't: an antivirus program may have taken some of it away. Then double-click "Go back to the old ${COIN_NAME}", and phone the owner.`);
      process.exit(1);
    }
    console.log(readCurrent(dataDir)!.trouble);
    if (!sameFolder(old.folder)) process.exit(runCopy(old.folder, 'up', ...option) ?? 1);
  }
  if (s && sameFolder(s.program) && s.version === version()) {
    console.log(`${COIN_NAME} is already running in the background (supervisor pid ${s.supervisor}).`);
    if (s.problem) { console.log(`But it can't open now. ${s.problem}`); process.exit(WAITING); }
    return;
  }
  if (s) {
    // Another copy of Groat (usually the previous version, in another folder or updated in place) is running: this one takes over.
    await stopRunning(s);
    console.log(sameFolder(s.program) ? `Stopped version ${s.version ?? 'before this one'}; starting ${version()} instead.`
      : `Stopped the ${COIN_NAME} that was running from ${s.program ?? 'another folder'}; starting this one instead.`);
  }
  if (!s && await stopLeftovers()) console.log(`Stopped what was left of a ${COIN_NAME} that was cut off.`);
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
    process.exit(IN_THE_WAY);
  }
  const blocked = await portTaken() && !(await nodeAnswers());
  // Start-at-login follows whichever copy of Groat was started last, so an update doesn't bring the old one back.
  if (process.platform === 'win32' && !onTrial(root, dataDir) && existsSync(startupScript) && !readFileSync(startupScript, 'utf16le').includes(fileURLToPath(import.meta.url))) autostart('on');
  mkdirSync(logDir, { recursive: true });
  const child = spawn(process.execPath, ['--no-warnings', fileURLToPath(import.meta.url), 'supervise', withMiner ? '--miner' : '--no-miner'], {
    cwd: root, detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.unref();
  if (blocked) {
    console.log(`${COIN_NAME} started in the background, but it can't open yet. ${OUTSIDE[PORT_TAKEN]}`);
    process.exit(WAITING);
  }
  console.log(`${COIN_NAME} started in the background${withMiner ? ' (node + miner)' : ' (node only)'}.`);
  console.log(`Dashboard: http://127.0.0.1:${DEFAULT_PORT}    Stop: npm run down`);
  console.log(`Your wallet, chain and logs: ${dataDir}`);
}

/** Goes back to the version from before the last update. It needs no dashboard, and works from any copy's folder. */
async function back() {
  const c = readCurrent(dataDir), withMiner = (await running())?.miner !== false, lacks = [c?.previous?.folder, root].filter((f) => c && f && leftBehind(f, c.folder, dataDir)), old = putBack('', dataDir, describeCopy(root)), behind = lacks.includes(old?.folder);
  if (!old && c?.previous && c.previous.number > c.number) return console.log(`You already went back: ${c.version} is the version in use. Open it with "Start ${COIN_NAME}".`);
  if (!old) { console.log(`There is no older version of ${COIN_NAME} on this PC to go back to.`); process.exit(1); }
  console.log(`${old.number > c!.number ? 'Changing' : 'Going back'} to ${COIN_NAME} ${old.version}. Your coins, words and settings stay as they are.`);
  if (behind) console.log(`It doesn't know ${COIN_NAME}'s newest rules, so it won't see new blocks. Don't stay on it: phone the owner.`);
  if (onlyPins(old.folder)) console.log("Phones that open their wallet from this PC and chose a passphrase, or a PIN of more than 12 digits, can't pay until you're on the new version again. Their coins are safe.");
  if (sameFolder(old.folder)) return up(withMiner);
  process.exit(runCopy(old.folder, 'up', ...(withMiner ? [] : ['--no-miner'])) ?? 1);
}

async function down() {
  let stopped = false;
  const live = await ask('who');
  const s = readState();
  if (live) { await stopRunning(live); stopped = true; }
  else if (!(await olderRuns(s))) stopped = await stopLeftovers(); // otherwise its runner goes first, below
  for (const file of [stateFile, legacyStateFile]) {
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
  if (s.problem) return console.log(`  ${s.problem}`);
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

  // Watching a new version (see the stages in versions.ts). One can answer at first and then keep stopping, and then its
  // dashboard, with the way back on it, is gone too. So if the node stops three times in a row by its own fault, without
  // running for ten minutes in between, the older version that was kept comes back.
  function nodeEnded(startedAt: number, code: number | null, signal: string | null) {
    if (stopping) return;
    // Ended from outside, by a person or by the system: nobody's fault.
    const outside = signal === 'SIGTERM' || signal === 'SIGKILL' || signal === 'SIGINT';
    state.problem = outside ? undefined : OUTSIDE[code ?? 0] ?? (diskFull(dataDir) ? OUTSIDE[DISK_FULL] : undefined);
    if (!outside && !state.problem) state.faults = Date.now() - startedAt < 10 * 60_000 ? (state.faults ?? 0) + 1 : 0;
    save();
    const c = readCurrent(dataDir);
    if (!c?.stage || !sameFolder(c.folder) || (state.faults ?? 0) < (c.stage === 'trial' ? 6 : 3)) return; // while it's on trial, switchTo decides first
    attempt(() => {
      const old = putBack('kept stopping on this PC', dataDir);
      if (old) spawn(nodeFor(old.folder), ['--no-warnings', join(old.folder, 'src', 'daemon.ts'), 'up', ...(withMiner ? [] : ['--no-miner'])], { cwd: old.folder, detached: true, stdio: 'ignore', windowsHide: true })
        .on('error', () => { /* Start Groat opens it */ }).unref(); // it stops this runner, and takes over
    });
  }
  const TICK = 20;
  setInterval(async () => {
    if (!(await isOurNode(state)) || stopping) return;
    if (state.problem) { delete state.problem; save(); }
    attempt(() => { const c = readCurrent(dataDir); if (c?.stage && sameFolder(c.folder)) addRun(TICK, dataDir); });
  }, TICK * 1_000).unref();

  function run(name: string, script: string, delayMs = 0, cmd?: { exe: string; args: string[]; /** gets each whole line after a start, until it says it has what it wanted */ onLine?: (line: string) => boolean; onExit?: () => void }, options: string[] = []) {
    const out = logStream(name);
    let fails = 0;
    const again = (startedAt: number, code: number | null = null, signal: string | null = null) => {
      if (name === 'node') nodeEnded(startedAt, code, signal);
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
      let had = false;
      for (const s of [child.stdout, child.stderr]) if (s) {
        s.on('data', out);
        if (cmd?.onLine) createInterface({ input: s }).on('line', (line) => { if (!had && child.exitCode === null && child.signalCode === null) had = cmd.onLine!(line); });
      }
      child.on('error', (e) => {
        out(`\n[${new Date().toISOString()}] ${name} could not start: ${e.message}\n`);
        if (!child.pid) again(startedAt); // it never ran, so there will be no 'exit'
      });
      if (child.pid) state.pids[name] = child.pid; else delete state.pids[name];
      save();
      child.on('exit', (code, signal) => {
        cmd?.onExit?.();
        out(`\n[${new Date().toISOString()}] ${name} exited (code ${code ?? signal})\n`);
        again(startedAt, code, signal);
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
      // Only the first address after a start is the tunnel's (api. is where it asks for one): later lines can hold whatever a visitor asked for.
      onLine: (line) => {
        const m = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com(?![\w.-])/.exec(line);
        if (m) attempt(() => writeFileAtomic(tunnelFile, JSON.stringify({ url: m[0], since: new Date().toISOString() })));
        return !!m;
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
  case 'back': await back(); break;
  case 'status': await status(); break;
  case 'autostart': autostart(arg); break;
  case 'switch': await switchTo(arg, process.argv[4] !== '--no-miner'); break; // used by Update Groat (updater.ts)
  case 'supervise': await supervise(arg !== '--no-miner'); break;
  default: console.log('usage: daemon.ts up [--no-miner] | down | back | status | autostart [on|off]');
}
