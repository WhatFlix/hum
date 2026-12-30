// The optional wallet password: nothing readable is left behind, nothing can be lost, and a locked node keeps working.
import { after, afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPair } from '../src/crypto.ts';
import { LockedError, Wallet } from '../src/wallet.ts';
import { cleanupAll, tempDir } from './helpers.ts';

const PW = 'correct horse battery';
const realWrite = fs.writeSync;
afterEach(() => { (fs as any).writeSync = realWrite; syncBuiltinESMExports(); });
after(cleanupAll);

const confirm = (w: Wallet) => { const words = w.phraseWords(); assert.ok(w.confirmPhrase({ 0: words[0], 5: words[5], 23: words[23] })); return words.join(' '); };

test('confirming the phrase needs three different words', () => {
  const w = new Wallet(join(tempDir(), 'wallet.json'));
  const words = w.phraseWords();
  assert.equal(w.confirmPhrase({ 0: words[0], again: words[0], once_more: words[0] }), false);
  assert.equal(w.confirmPhrase({ 0: words[0], 1: words[1] }), false);
  assert.ok(w.confirmPhrase({ 0: words[0], 5: words[5], 23: words[23] }));
});
/** A wallet with its words written down and a second address, and everything secret in it. */
function made() {
  const file = join(tempDir(), 'wallet.json');
  const w = new Wallet(file);
  const words = confirm(w);
  w.create('Savings');
  const secrets = [...w.keys.map((k) => k.privateKey), ...w.phrases.map((p) => p.toString('hex'))];
  return { file, w, words, secrets, addresses: w.keys.map((k) => k.address) };
}
const allFiles = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? allFiles(join(dir, e.name)) : [join(dir, e.name)]));
const filesWith = (file: string, secrets: string[]) => allFiles(join(file, '..')).filter((f) => { const t = fs.readFileSync(f, 'utf8'); return secrets.some((s) => t.includes(s)); });

describe('wallet password', () => {
  test('locks every copy, opens only with the password, and brings back the same keys', () => {
    const { file, w, secrets, addresses } = made();
    assert.ok(filesWith(file, secrets).length >= 3, 'plain before');
    assert.deepEqual(w.setPassword(PW).unprotected, []);
    assert.deepEqual(filesWith(file, secrets), []);
    const again = new Wallet(file);
    assert.equal(again.locked, true);
    assert.deepEqual(again.keys.map((k) => k.address), addresses);
    assert.ok(again.keys.every((k) => k.privateKey === ''));
    assert.throws(() => again.unlock('wrong horse battery'), /wrong password/);
    assert.equal(again.locked, true);
    again.unlock(PW);
    assert.deepEqual([...again.keys.map((k) => k.privateKey), ...again.phrases.map((p) => p.toString('hex'))], secrets);
    again.create('Third');
    assert.deepEqual(filesWith(file, [...secrets, again.keys[2].privateKey]), [], 'later saves stay locked');
    const third = new Wallet(file);
    third.unlock(PW);
    assert.equal(third.keys.length, 3);
  });

  test('is refused until the 24 words are confirmed, when too short, or with the wrong current one', () => {
    const file = join(tempDir(), 'wallet.json');
    const w = new Wallet(file);
    assert.throws(() => w.setPassword(PW), /recovery phrase first/);
    confirm(w);
    assert.throws(() => w.setPassword('short'), /at least 10/);
    assert.throws(() => w.setPassword(''), /no password/);
    w.setPassword(PW);
    const before = fs.readFileSync(file, 'utf8');
    assert.throws(() => w.setPassword('another long one', 'nope'), /wrong password/);
    assert.throws(() => w.setPassword('', ''), /wrong password/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  });

  test('changing it moves every copy to the new one; removing it opens them all again', () => {
    const { file, w, secrets } = made();
    w.setPassword(PW);
    w.setPassword('a different password', PW);
    for (const f of allFiles(join(file, '..'))) {
      const copy = join(tempDir(), 'wallet.json');
      fs.copyFileSync(f, copy);
      const c = new Wallet(copy);
      assert.throws(() => c.unlock(PW), /wrong password/);
      c.unlock('a different password');
      assert.ok(c.keys.length >= 1);
    }
    w.setPassword('', 'a different password');
    assert.equal(w.hasPassword, false);
    assert.equal(new Wallet(file).locked, false);
    assert.deepEqual(new Wallet(file).keys.map((k) => k.privateKey), secrets.slice(0, 2));
    assert.ok(allFiles(join(file, '..')).every((f) => !JSON.parse(fs.readFileSync(f, 'utf8')).lock));
  });

  test('a locked wallet refuses everything that needs keys, and never writes', () => {
    const { file, w, words } = made();
    w.setPassword(PW);
    w.lockNow();
    const before = allFiles(join(file, '..')).map((f) => [f, fs.readFileSync(f, 'utf8')]);
    for (const use of [() => w.create('x'), () => w.phraseWords(), () => w.exportBackup(''), () => w.restorePhrase(words, () => false),
      () => w.importBackup({ keys: [] }, '', () => false), () => w.setPassword('', PW), () => w.confirmPhrase({})]) assert.throws(use, LockedError);
    assert.equal(w.rescan(() => true), 0);
    assert.deepEqual(allFiles(join(file, '..')).map((f) => [f, fs.readFileSync(f, 'utf8')]), before);
  });

  test('a forgotten password: only this wallet\'s words rebuild it, and what they cannot rebuild is named', () => {
    const { file, w, words, secrets, addresses } = made();
    const odd = generateKeyPair();
    w.importBackup({ keys: [{ label: 'Old', ...odd }] }, '', () => false);
    const oddAddress = w.keys[2].address;
    w.setPassword(PW);
    const again = new Wallet(file);
    const other = new Wallet(join(tempDir(), 'wallet.json')).phraseWords().join(' ');
    const before = fs.readFileSync(file, 'utf8');
    assert.throws(() => again.resetWithPhrase(other), /different wallet/);
    assert.throws(() => again.resetWithPhrase('one two three'), /24 words/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.deepEqual(again.resetWithPhrase(words), { lost: [oddAddress] });
    const back = new Wallet(file);
    assert.equal(back.locked, false);
    assert.deepEqual(back.keys.map((k) => k.address), addresses);
    assert.deepEqual(back.keys.map((k) => k.privateKey), secrets.slice(0, 2));
    // The locked file is kept, and still opens if the password comes back.
    const kept = fs.readdirSync(join(file, '..')).find((f) => f.includes('.forgotten-'))!;
    assert.equal(back.importBackup(JSON.parse(fs.readFileSync(join(file, '..', kept), 'utf8')), PW, () => false).added, 1);
    assert.ok(back.get(oddAddress));
  });

  test('a full disk or power cut while setting it never leaves a wallet that cannot be opened', () => {
    for (const room of [0, 500, 20_000, 40_000, 60_000, 80_000]) {
      const { file, w, secrets } = made();
      let left = room;
      (fs as any).writeSync = (fd: number, d: Buffer, at = 0, len = d.length - at) => {
        if (left <= 0) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
        const n = Math.min(len, left); left -= n; return realWrite(fd, d, at, n);
      };
      syncBuiltinESMExports();
      const quiet = console.error; console.error = () => {};
      let result: { unprotected: string[] } | null = null;
      try { result = w.setPassword(PW); } catch { /* told it failed */ }
      console.error = quiet; (fs as any).writeSync = realWrite; syncBuiltinESMExports();
      if (result) assert.deepEqual(filesWith(file, secrets).filter((f) => !result!.unprotected.includes(f)), [], `room ${room}: anything still plain is reported`);
      const again = new Wallet(file); // as after a restart
      assert.equal(again.locked, !!result, `room ${room}`);
      if (again.locked) again.unlock(PW);
      assert.deepEqual(again.keys.map((k) => k.privateKey), secrets.slice(0, 2), `room ${room}`);
      if (again.hasPassword) assert.deepEqual(filesWith(file, secrets), [], `room ${room}: unlocking finishes the job`);
    }
  });

  test('a damaged wallet.json falls back to its locked twin; a tampered one is not accepted', () => {
    const { file, w, secrets } = made();
    w.setPassword(PW);
    fs.writeFileSync(file, 'garbage');
    const a = new Wallet(file);
    a.unlock(PW);
    assert.equal(a.keys[0].privateKey, secrets[0]);
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    v.lock.data = 'AAAA' + v.lock.data.slice(4);
    for (const f of allFiles(join(file, '..'))) fs.writeFileSync(f, JSON.stringify(v));
    assert.throws(() => new Wallet(file).unlock(PW), /wrong password/);
  });
});

// ---- a real node, over its API ---------------------------------------------------------------

const freePort = () => new Promise<number>((done) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => done(p)); }); });
let node: ChildProcess | null = null;
after(() => { node?.kill(); });

test('a node with a locked wallet still gives out mining work and takes payments, and sends once unlocked', { timeout: 120_000 }, async () => {
  const dir = tempDir();
  const port = await freePort();
  const server = fileURLToPath(new URL('../src/server.ts', import.meta.url));
  const url = `http://127.0.0.1:${port}`;
  const start = async () => {
    node = spawn(process.execPath, ['--no-warnings', server, '--port', String(port), '--p2p-port', '0', '--phone-port', '0', '--solo', '--data', dir], { stdio: 'ignore' });
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`${url}/api/info`)).ok) return; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 200)); }
    throw new Error('the node did not start');
  };
  const stop = async () => { const gone = new Promise((r) => node!.once('exit', r)); node!.kill(); await gone; };
  const call = async (path: string, body?: unknown) => {
    const r = await fetch(url + path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
  };
  await start();
  const { words } = (await call('/api/backup/phrase', {})).body;
  assert.equal((await call('/api/backup/password', { next: PW })).status, 400); // words not confirmed yet
  assert.equal((await call('/api/backup/confirm', { answers: { 1: words[1], 2: words[2], 3: words[3] } })).status, 200);
  assert.equal((await call('/api/backup/password', { next: PW })).status, 200);
  const main = (await call('/api/backup')).body.mainAddress;
  await stop();
  await start();

  const status = (await call('/api/backup')).body;
  assert.deepEqual([status.password, status.locked, status.mainAddress], [true, true, main]);
  const send = { from: main, to: main, amount: '0.1' };
  const refused = await call('/api/wallet/send', send);
  assert.equal(refused.status, 423);
  assert.match(refused.body.error, /locked/);
  assert.equal((await call('/api/backup/phrase', {})).status, 423);
  assert.equal((await call('/api/wallet/new', { label: 'x' })).status, 423);
  const work = await call(`/api/mining/template?address=${main}`);
  assert.equal(work.status, 200);
  assert.ok(work.body.reward > 0);
  assert.equal((await call('/api/shop/request', { amount: '1' })).status, 200);

  assert.equal((await call('/api/backup/unlock', { password: 'not the password' })).status, 400);
  assert.equal((await call('/api/backup/unlock', { password: PW })).status, 200);
  assert.match((await call('/api/wallet/send', send)).body.error, /insufficient funds/); // signed; there's just nothing in it
  assert.equal((await call('/api/backup/phrase', {})).status, 403);
  assert.equal((await call('/api/backup/phrase', { current: PW })).body.words.join(' '), words.join(' '));
  assert.equal((await call('/api/backup/lock', {})).status, 200);
  assert.equal((await call('/api/wallet/send', send)).status, 423);
  assert.deepEqual(await call('/api/backup/forgot', { phrase: words.join(' ') }), { status: 200, body: { lost: [] } });
  assert.equal((await call('/api/backup')).body.password, false);
  await stop();
});
