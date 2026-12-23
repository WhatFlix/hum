// A save that fails changes nothing, on disk or in the running wallet, and a password leaves no readable copy behind.
import { after, afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPair } from '../src/crypto.ts';
import { copyDurable, writeFileAtomic } from '../src/safefile.ts';
import { Wallet } from '../src/wallet.ts';
import { cleanupAll, grow, tempChain, tempDir } from './helpers.ts';

const PW = 'correct horse battery';
const PW2 = 'a different password';
const real = { writeSync: fs.writeSync, renameSync: fs.renameSync, error: console.error, log: console.log };
let said: string[] = [];
function restore() {
  Object.assign(fs, { writeSync: real.writeSync, renameSync: real.renameSync });
  Object.assign(console, { error: real.error, log: real.log });
  syncBuiltinESMExports();
}
/** Every rename onto a file whose name ends in `ending` fails, as when another program holds it open for good. */
function cannotReplace(ending: string) {
  (fs as any).renameSync = (from: string, to: string) => {
    if (String(to).endsWith(ending)) throw Object.assign(new Error(`EXDEV: cannot replace ${to}`), { code: 'EXDEV' });
    return real.renameSync(from, to);
  };
  syncBuiltinESMExports();
}
function diskFull() {
  (fs as any).writeSync = () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); };
  syncBuiltinESMExports();
}
function listen() { said = []; console.error = console.log = (...a: unknown[]) => { said.push(a.join(' ')); }; }
afterEach(restore);
after(cleanupAll);

const never = () => false;
const confirm = (w: Wallet) => { const words = w.phraseWords(); assert.ok(w.confirmPhrase({ 0: words[0], 5: words[5], 23: words[23] })); return words.join(' '); };
const newWallet = () => new Wallet(join(tempDir(), 'wallet.json'));
function made() {
  const w = newWallet();
  const words = confirm(w);
  return { w, words, file: w.file, dir: join(w.file, '..') };
}
const inMemory = (w: Wallet) => JSON.stringify([w.keys, w.phrases.map((p) => p.toString('hex')), w.phraseConfirmed ?? null]);
const read = (f: string) => fs.readFileSync(f, 'utf8');
const locked = (f: string) => !!JSON.parse(read(f)).lock;

describe('a save that fails', () => {
  test('leaves the running wallet as it was, whatever was being done', () => {
    const other = made();
    const backup = other.w.exportBackup('');
    const uses: Record<string, (w: Wallet) => unknown> = {
      'a phrase': (w) => w.restorePhrase(other.words, never),
      'a backup': (w) => w.importBackup(backup, '', never),
      'the words': (w) => confirm(w),
      'a new address': (w) => w.create('x'),
      'a look for coins': (w) => w.rescan((a) => a !== w.main.address),
    };
    for (const [what, use] of Object.entries(uses)) {
      for (const used of [false, true]) {
        const w = newWallet();
        if (used) w.create('Savings');
        const before = inMemory(w);
        let looked = 0;
        diskFull();
        assert.throws(() => (what === 'a look for coins' ? w.rescan(() => looked++ < 3) : use(w)), /ENOSPC/, what);
        restore();
        assert.equal(inMemory(w), before, `${what}, ${used ? 'used' : 'new'} wallet`);
        assert.equal(inMemory(new Wallet(w.file)), before);
      }
    }
  });

  test('a backup file with nothing in it leaves a new wallet as it was', () => {
    const w = newWallet();
    const before = inMemory(w);
    assert.throws(() => w.importBackup({ groat: 'wallet-backup', wallet: { phrases: ['not hex'], keys: [] } }, '', never), /no keys/);
    assert.equal(inMemory(w), before);
  });

  test('leaves no temporary copy when the last step fails', () => {
    const dir = tempDir();
    fs.writeFileSync(join(dir, 'a'), 'old');
    fs.writeFileSync(join(dir, 'b'), 'from');
    cannotReplace('a');
    assert.throws(() => writeFileAtomic(join(dir, 'a'), 'new'), /EXDEV/);
    assert.throws(() => copyDurable(join(dir, 'b'), join(dir, 'a')), /EXDEV/);
    restore();
    assert.deepEqual(fs.readdirSync(dir).sort(), ['a', 'b']);
    assert.equal(read(join(dir, 'a')), 'old');
  });

  test('a copy waits for a file another program has open, as a save does', () => {
    const dir = tempDir();
    fs.writeFileSync(join(dir, 'b'), 'from');
    let busy = 2;
    (fs as any).renameSync = (a: string, b: string) => { if (busy-- > 0) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); return real.renameSync(a, b); };
    syncBuiltinESMExports();
    copyDurable(join(dir, 'b'), join(dir, 'a'));
    assert.equal(read(join(dir, 'a')), 'from');
  });
});

describe('the password', () => {
  test('is put on, or said to be missing from, every other copy of the wallet', () => {
    const { w, file, dir } = made();
    const key = w.keys[0].privateKey;
    const plain = read(file);
    const kept = ['wallet.json.tmp', 'wallet.json.bak.tmp', `wallet.json.forgotten-2026-01-01`, join('backups', 'wallet-2026-01-01.json.tmp')].map((f) => join(dir, f));
    const own = ['wallet - Copy.json', join('backups', 'wallet-mine.txt'), 'wallet.json.damaged-2026-01-01'].map((f) => join(dir, f));
    for (const f of kept) fs.writeFileSync(f, plain);
    fs.writeFileSync(own[0], plain);
    const cut = plain.slice(0, plain.lastIndexOf('"')); // cut short: it can't be read, but the keys are in it
    assert.ok(cut.includes(key));
    fs.writeFileSync(own[1], cut);
    fs.writeFileSync(own[2], cut);
    listen();
    const { unprotected } = w.setPassword(PW);
    restore();
    for (const f of kept.filter((f) => fs.existsSync(f))) assert.ok(locked(f), f);
    assert.deepEqual([...unprotected].sort(), [...own].sort());
    assert.ok(read(own[0]) === plain && read(own[1]) === cut && read(own[2]) === cut, "a file Groat didn't make isn't changed");
    assert.ok(!said.some((s) => /Unexpected|JSON|position/.test(s) || s.includes(key.slice(0, 12))), 'nothing from inside a file is logged');
    const again = new Wallet(file);
    again.unlock(PW);
    assert.equal(again.keys[0].privateKey, key);
  });

  test('a file that is already locked is not reported', () => {
    const { w, dir } = made();
    w.setPassword(PW);
    fs.copyFileSync(w.file, join(dir, 'wallet - Copy.json'));
    fs.writeFileSync(join(dir, 'wallet-backup.json'), JSON.stringify(w.exportBackup('some password')));
    assert.deepEqual(w.setPassword(PW2, PW).unprotected, []);
  });

  test('that was changed no longer opens the wallet through an older twin', () => {
    const { w, file } = made();
    w.setPassword(PW);
    const stale = read(`${file}.bak`);
    w.setPassword(PW2, PW);
    const added = w.create('Newer').address;
    fs.writeFileSync(`${file}.bak`, stale); // as when the twin couldn't be replaced
    const again = new Wallet(file);
    assert.throws(() => again.unlock(PW), /wrong password/);
    again.unlock(PW2);
    assert.ok(again.get(added));
    assert.equal(read(`${file}.bak`), read(file));
  });

  test('opens the twin when wallet.json was damaged inside its locked part, and keeps the damaged one', () => {
    const { w, file, dir } = made();
    w.setPassword(PW);
    const v = JSON.parse(read(file));
    v.lock.data = 'AAAA' + v.lock.data.slice(4);
    fs.writeFileSync(file, JSON.stringify(v));
    const again = new Wallet(file);
    listen();
    again.unlock(PW);
    restore();
    assert.equal(again.keys[0].privateKey, w.keys[0].privateKey);
    assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('wallet.json.damaged-') && !f.endsWith('.txt')));
    const third = new Wallet(file);
    third.unlock(PW);
  });

  test('opens a wallet of which only an unfinished save is left', () => {
    const { w, file } = made();
    w.setPassword(PW);
    fs.renameSync(file, `${file}.tmp`);
    fs.writeFileSync(`${file}.bak`, 'garbage');
    const again = new Wallet(file);
    again.unlock(PW);
    assert.equal(again.keys[0].privateKey, w.keys[0].privateKey);
  });

  test('keeps working with a file whose password was made with other settings', () => {
    const { w, file } = made();
    w.setPassword(PW);
    const v = JSON.parse(read(file));
    const plain = JSON.stringify({ version: 2, phrases: w.phrases.map((p) => p.toString('hex')), phraseConfirmed: w.phraseConfirmed, keys: w.keys });
    const salt = randomBytes(16), iv = randomBytes(12), n = 2 ** 15;
    const c = createCipheriv('aes-256-gcm', scryptSync(PW, salt, 32, { N: n, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }), iv);
    const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    v.lock = { kdf: 'scrypt', n, r: 8, p: 1, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
    for (const f of [file, `${file}.bak`]) fs.writeFileSync(f, JSON.stringify(v));
    const again = new Wallet(file);
    again.unlock(PW);
    again.create('Later'); // saved with the same key, so it must say the same settings
    const third = new Wallet(file);
    third.unlock(PW);
    assert.equal(third.keys.length, 2);
    third.setPassword(PW2, PW);
    assert.equal(JSON.parse(read(file)).lock.n, 2 ** 17);
  });

  test('says which copies still open only with an earlier one', () => {
    const { w, file, dir } = made();
    w.setPassword(PW);
    const old = join(dir, 'backups', 'wallet-2026-01-01.json');
    fs.copyFileSync(file, old);
    const before = read(old);
    w.setPassword(PW2, PW);
    fs.writeFileSync(old, before); // it couldn't be changed at the time
    const again = new Wallet(file);
    listen();
    again.unlock(PW2);
    restore();
    assert.ok(said.some((s) => /earlier password/.test(s)), said.join('\n'));
    assert.equal(read(old), before);
  });
});

describe('a forgotten password', () => {
  test('is dealt with even when the twin cannot be replaced, and a second go never keeps a readable copy', () => {
    const { w, words, file, dir } = made();
    w.setPassword(PW);
    const again = new Wallet(file);
    cannotReplace('wallet.json.bak');
    listen();
    assert.deepEqual(again.resetWithPhrase(words), { lost: [] });
    restore();
    assert.equal(again.locked, false);
    assert.equal(new Wallet(file).locked, false);
    const kept = fs.readdirSync(dir).filter((f) => f.includes('.forgotten-'));
    assert.equal(kept.length, 1);
    assert.ok(locked(join(dir, kept[0])));
  });

  test('keeps the locked twin when wallet.json is damaged, and never a readable file', () => {
    for (const main of ['garbage', null]) {
      const { w, words, file, dir } = made();
      const plain = read(file);
      w.setPassword(PW);
      const again = new Wallet(file);
      fs.writeFileSync(file, main ?? plain);
      again.resetWithPhrase(words);
      const kept = fs.readdirSync(dir).filter((f) => f.includes('.forgotten-'));
      assert.equal(kept.length, 1);
      assert.ok(locked(join(dir, kept[0])));
    }
  });
});

// ---- a real node -----------------------------------------------------------------------------

const freePort = () => new Promise<number>((done) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => done(p)); }); });
const nodes: ChildProcess[] = [];
after(() => { for (const n of nodes) n.kill(); });
async function startNode(dir: string) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const server = fileURLToPath(new URL('../src/server.ts', import.meta.url));
  const node = spawn(process.execPath, ['--no-warnings', server, '--port', String(port), '--p2p-port', '0', '--phone-port', '0', '--data', dir], { stdio: ['ignore', 'ignore', 'pipe'] });
  nodes.push(node);
  let errors = '';
  node.stderr!.on('data', (d) => { errors += d; });
  const call = async (path: string, body?: unknown) => {
    const r = await fetch(url + path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
  };
  for (let i = 0; i < 200 && node.exitCode === null; i++) {
    try { if ((await call('/api/info')).status === 200) return { call, errors: () => errors, stop: async () => { const gone = new Promise((r) => node.once('exit', r)); node.kill(); await gone; } }; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`the node did not start: ${errors.slice(-600)}`);
}

test('a node starts, and says so, when it finds coins on another address but cannot save the wallet', { timeout: 120_000 }, async () => {
  const dir = tempDir();
  const w = new Wallet(join(dir, 'wallet.json'));
  const elsewhere = join(tempDir(), 'wallet.json');
  fs.copyFileSync(w.file, elsewhere);
  grow(tempChain(dir), new Wallet(elsewhere).create('second').address, 2);
  fs.mkdirSync(join(dir, 'wallet.json.tmp')); // where the new wallet.json would be written first
  const node = await startNode(dir);
  assert.equal((await node.call('/api/wallet')).body.length, 1);
  assert.match(node.errors(), /could not be saved/);
  await node.stop();
});

test('a password is refused while coins sit in addresses made from other words, and a restore says so', { timeout: 120_000 }, async () => {
  const dir = tempDir();
  const other = made();
  grow(tempChain(dir), other.w.main.address, 2);
  const node = await startNode(dir);
  const { words } = (await node.call('/api/backup/phrase', {})).body;
  await node.call('/api/backup/confirm', { answers: { 1: words[1], 2: words[2], 3: words[3] } });
  await node.call('/api/wallet/new', { label: 'used' }); // so the other words are added beside this wallet's own
  const restored = (await node.call('/api/backup/restore', { phrase: other.words })).body;
  assert.deepEqual([restored.replaced, restored.uncovered], [false, 1]);
  const { oldKeys } = (await node.call('/api/backup')).body;
  assert.deepEqual(oldKeys.map((k: any) => k.address), [other.w.main.address]);
  const shown = (await node.call('/api/wallet')).body;
  assert.deepEqual(shown.map((k: any) => k.recoverable), [true, true, false]);
  const refused = await node.call('/api/backup/password', { next: PW });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /24 words/);
  await node.stop();
});
