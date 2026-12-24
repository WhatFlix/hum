// The background runner: Start, Stop and updates must do the right thing whatever the clock, the disk or old process numbers say.
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cleanupAll, tempDir } from './helpers.ts';

const repo = fileURLToPath(new URL('..', import.meta.url));
const strays: ChildProcess[] = [];
const started: (() => Promise<unknown>)[] = [];
after(async () => {
  for (const stop of started) await stop();
  for (const c of strays) c.kill();
  await sleep(300);
  cleanupAll();
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try { process.kill(pid, 0); } catch { return false; }
  // Ended, but not yet cleared from the list by the system (some containers never do).
  try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
};

/** Three free ports in a row, well away from the ones a real Groat on this PC uses. */
async function freeBase(): Promise<number> {
  for (;;) {
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    const ok = await Promise.all([0, 1, 2].map((i) => new Promise<boolean>((r) => {
      const s = createServer().on('error', () => r(false)).listen(base + i, '127.0.0.1', () => s.close(() => r(true)));
    })));
    if (ok.every(Boolean)) return base;
  }
}
/** A program folder of its own, with its own data folder and ports. */
async function install() {
  const program = tempDir(), data = tempDir(), base = await freeBase();
  for (const f of ['src', 'public', 'package.json', 'genesis.json']) cpSync(join(repo, f), join(program, f), { recursive: true });
  symlinkSync(join(repo, 'node_modules'), join(program, 'node_modules'), 'junction');
  const env = { ...process.env, GROAT_DATA: data, GROAT_PORT: String(base), APPDATA: tempDir(), HOME: data, USERPROFILE: data };
  const run = (...args: string[]) => new Promise<{ code: number; out: string }>((r) => {
    execFile(process.execPath, ['--no-warnings', join(program, 'src', 'daemon.ts'), ...args], { env, cwd: program }, (e, out, err) => r({ code: e ? Number(e.code ?? 1) : 0, out: out + err }));
  });
  started.push(() => run('down'));
  const file = join(data, 'daemon.json');
  const answers = async () => { try { return (await fetch(`http://127.0.0.1:${base}/api/info`)).ok; } catch { return false; } };
  const until = async (want: boolean) => { for (let i = 0; i < 100 && (await answers()) !== want; i++) await sleep(150); assert.equal(await answers(), want); };
  const state = () => JSON.parse(readFileSync(file, 'utf8'));
  return { program, data, base, file, env, run, until, state, answers };
}

describe('the background runner', { concurrency: 2 }, () => {
  test('starting twice at once runs one Groat, and Stop stops all of it, even after the clock was put right', { timeout: 60_000 }, async () => {
    const g = await install();
    await Promise.all([g.run('up', '--no-miner'), g.run('up', '--no-miner')]);
    await g.until(true);
    await sleep(1500);
    assert.doesNotMatch(readFileSync(join(g.data, 'logs', 'node.log'), 'utf8'), /already in use|EADDRINUSE/);
    const s = g.state();
    writeFileSync(g.file, JSON.stringify({ ...s, started: new Date(Date.now() - uptime() * 1000 - 7_200_000).toISOString() }));
    assert.match((await g.run('status')).out, /running since/);
    assert.match((await g.run('down')).out, /stopped/);
    await g.until(false);
    assert.ok(![s.supervisor, s.pids.node].some(alive));
    assert.ok(!existsSync(g.file));
  });

  test('a process number that now belongs to another program is neither trusted nor stopped', { timeout: 60_000 }, async () => {
    const g = await install();
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    strays.push(other);
    writeFileSync(g.file, JSON.stringify({ supervisor: other.pid, program: g.program, version: '1.4.0', started: new Date().toISOString(), miner: false, pids: { node: other.pid } }));
    assert.match((await g.run('up', '--no-miner')).out, /started in the background/);
    await g.until(true);
    await g.run('down');
    await g.until(false);
    assert.ok(alive(other.pid!));
  });

  test('updating in the same folder restarts it; starting the same version again leaves it alone', { timeout: 60_000 }, async () => {
    const g = await install();
    await g.run('up', '--no-miner');
    await g.until(true);
    const first = g.state().supervisor;
    assert.match((await g.run('up', '--no-miner')).out, /already running/);
    assert.equal(g.state().supervisor, first);
    const pkg = join(g.program, 'package.json');
    writeFileSync(pkg, JSON.stringify({ ...JSON.parse(readFileSync(pkg, 'utf8')), version: '99.0.0' }));
    assert.match((await g.run('up', '--no-miner')).out, /starting 99\.0\.0 instead/);
    await g.until(true);
    assert.notEqual(g.state().supervisor, first);
    assert.equal(g.state().version, '99.0.0');
    assert.ok(!alive(first));
  });

  test('a runner that was killed leaves nothing behind that Stop cannot stop', { timeout: 60_000, skip: process.platform === 'win32' && 'Windows ends the node with its runner\'s pipes' }, async () => {
    const g = await install();
    await g.run('up', '--no-miner');
    await g.until(true);
    const s = g.state();
    process.kill(s.supervisor, 'SIGKILL');
    await sleep(300);
    assert.match((await g.run('down')).out, /stopped/);
    await g.until(false);
    assert.match((await g.run('up', '--no-miner')).out, /started in the background/); // past the socket file left behind
    await g.until(true);
  });

  test('a phone port in use turns the phone dashboard off, not the node', { timeout: 60_000 }, async () => {
    const g = await install();
    const taken = createServer().listen(g.base + 2, '0.0.0.0');
    await new Promise((r) => taken.once('listening', r));
    try {
      await g.run('up', '--no-miner');
      await g.until(true);
      const { node } = g.state().pids;
      await sleep(1000);
      assert.equal(g.state().pids.node, node, 'it never restarted');
      assert.match(readFileSync(join(g.data, 'logs', 'node.log'), 'utf8'), /Phone dashboard off/);
    } finally { taken.close(); }
  });

  test('a damaged chain file is repaired from a copy that holds more of it', { timeout: 60_000 }, async () => {
    const { grow, tempChain, who } = await import('./helpers.ts');
    const g = await install();
    grow(tempChain(g.data), who().addr, 200);
    const live = join(g.data, 'blocks.jsonl');
    mkdirSync(join(g.data, 'backups'), { recursive: true });
    copyFileSync(live, join(g.data, 'backups', 'blocks-copy-1.jsonl'));
    const bytes = readFileSync(live);
    bytes.fill(0x23, 6000, 6004);
    writeFileSync(live, bytes);
    await g.run('up', '--no-miner');
    await g.until(true);
    assert.equal(((await (await fetch(`http://127.0.0.1:${g.base}/api/info`)).json()) as any).height, 200);
  });

  const sockets = { timeout: 60_000, skip: process.platform === 'win32' && 'Windows uses named pipes, not socket files' };
  test('Stop still works when the socket file was deleted, or could never be made', sockets, async () => {
    const [g, h] = [await install(), await install()];
    await g.run('up', '--no-miner');
    await g.until(true);
    rmSync(join(g.data, 'runner.sock'));
    for (let i = 0; i < 40 && !existsSync(join(g.data, 'runner.sock')); i++) await sleep(250);
    assert.match((await g.run('up', '--no-miner')).out, /already running/);

    // Neither place can hold a socket file here.
    mkdirSync(join(h.data, 'runner.sock'));
    h.env.TMPDIR = join(h.data, 'missing');
    await h.run('up', '--no-miner');
    await h.until(true);
    const s = h.state();
    assert.equal(s.noChannel, true);
    assert.match((await h.run('up', '--no-miner')).out, /already running/);
    assert.match((await h.run('down')).out, /stopped/);
    await h.until(false);
    await sleep(4000); // long enough for a runner left behind to start it again
    assert.equal(await h.answers(), false);
    assert.ok(![s.supervisor, s.pids.node].some(alive));
  });

  test('an old state file never gets another program stopped, even while a node runs in a terminal', { timeout: 60_000 }, async () => {
    const g = await install();
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const node = spawn(process.execPath, ['--no-warnings', join(g.program, 'src', 'server.ts')], { stdio: 'ignore', env: g.env, cwd: g.program });
    strays.push(other, node);
    await g.until(true);
    writeFileSync(g.file, JSON.stringify({ supervisor: other.pid, program: g.program, version: '1.4.0', started: '2026-01-01T00:00:00Z', miner: false, pids: { node: other.pid } }));
    assert.match((await g.run('down')).out, /isn't running in the background from here/);
    assert.ok(alive(other.pid!) && alive(node.pid!));
  });
});
