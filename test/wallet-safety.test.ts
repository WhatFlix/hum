// A save that fails changes nothing, on disk or in the running wallet, and a password leaves no readable copy behind.
import { after, afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto, { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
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

// ---- a disk that has already gone wrong ------------------------------------------------------

const say = (w: Wallet) => (w as any).notices as string[];
const quietly = <T>(use: () => T): T => { listen(); try { return use(); } finally { Object.assign(console, { error: real.error, log: real.log }); } };
const asideOf = (dir: string) => fs.readdirSync(dir).filter((f) => f.startsWith('wallet.json.damaged-'));
const cutShort = (f: string) => { const t = read(f); fs.writeFileSync(f, t.slice(0, t.length >> 1)); return t.slice(0, t.length >> 1); };
/** Does something while the twin can't be replaced. */
function stuckTwin(use: () => void) { cannotReplace('wallet.json.bak'); listen(); try { use(); } finally { restore(); } }

describe('a damaged wallet.json', () => {
  test('is replaced by the newest copy, not an older twin, and is kept', () => {
    const { w, file, dir } = made();
    const old = generateKeyPair();
    stuckTwin(() => w.importBackup({ keys: [{ label: 'Old', ...old }] }, '', never));
    assert.equal(w.keys.length, 2);
    const cut = cutShort(file);
    const again = quietly(() => new Wallet(file));
    assert.ok(again.keys.some((k) => k.privateKey === old.privateKey), 'the imported key is still there');
    assert.deepEqual(asideOf(dir).map((f) => read(join(dir, f))), [cut]);
    assert.match(say(again).join(), /damaged/);
    assert.equal(new Wallet(file).keys.length, 2);
  });

  test('with a password: the new one opens the newest copy, and the earlier one opens nothing', () => {
    for (const more of [true, false]) {
      const { w, file, dir } = made();
      w.setPassword(PW);
      stuckTwin(() => { w.setPassword(PW2, PW); if (more) w.create('Newer'); });
      const cut = cutShort(file);
      const again = quietly(() => new Wallet(file));
      assert.throws(() => again.unlock(PW), /wrong password/);
      quietly(() => again.unlock(PW2));
      assert.equal(again.keys.length, more ? 2 : 1);
      assert.deepEqual(asideOf(dir).map((f) => read(join(dir, f))), [cut]);
      const third = new Wallet(file);
      third.unlock(PW2);
      assert.equal(third.keys.length, more ? 2 : 1);
      assert.deepEqual(third.setPassword(PW, PW2).unprotected, [], 'a locked file cut short holds no readable key');
    }
  });

  test('never locks out the right password while a good copy is there', () => {
    const flip = (a: string) => a.slice(0, -1) + (a.endsWith('0') ? '1' : '0');
    const damage: Record<string, (v: any) => void> = {
      'salt changed': (v) => { v.lock.salt = randomBytes(16).toString('base64'); },
      'salt missing': (v) => { delete v.lock.salt; },
      'n not allowed': (v) => { v.lock.n = 1000; },
      'n changed': (v) => { v.lock.n = 2 ** 15; },
      'iv missing': (v) => { delete v.lock.iv; },
      'an address changed': (v) => { v.keys[0].address = flip(v.keys[0].address); },
    };
    for (const [what, spoil] of Object.entries(damage)) {
      const { w, file, dir } = made();
      w.setPassword(PW);
      const v = JSON.parse(read(file));
      spoil(v);
      fs.writeFileSync(file, JSON.stringify(v));
      const again = quietly(() => new Wallet(file));
      assert.equal(again.keys[0].address, w.keys[0].address, what);
      assert.throws(() => again.unlock(PW2), /wrong password/, what);
      quietly(() => again.unlock(PW));
      assert.equal(again.keys[0].privateKey, w.keys[0].privateKey, what);
      assert.ok(say(again).length, `${what}: said on the dashboard`);
      if (what !== 'an address changed') assert.equal(asideOf(dir).length, 1, what);
      const third = new Wallet(file);
      third.unlock(PW);
      assert.deepEqual(say(third), [], `${what}: put right`);
    }
  });

  test('is still there when only an unfinished save is left and the disk is full', () => {
    for (const lock of [false, true]) {
      const { w, file, dir } = made();
      if (lock) w.setPassword(PW);
      fs.renameSync(file, `${file}.tmp`);
      fs.rmSync(`${file}.bak`);
      fs.rmSync(join(dir, 'backups'), { recursive: true });
      diskFull();
      listen();
      const again = new Wallet(file);
      if (lock) again.unlock(PW);
      restore();
      assert.equal(again.keys[0].privateKey, w.keys[0].privateKey);
      const third = quietly(() => new Wallet(file));
      if (lock) quietly(() => third.unlock(PW));
      assert.equal(third.keys[0].privateKey, w.keys[0].privateKey);
    }
  });
});

describe('copies of a wallet with a password', () => {
  test('a dated copy that ends in zero bytes still opens after a password is set', () => {
    const { w, file, dir } = made();
    const dated = join(dir, 'backups', fs.readdirSync(join(dir, 'backups')).sort().at(-1)!);
    fs.appendFileSync(dated, Buffer.alloc(300));
    w.setPassword(PW);
    for (const f of fs.readdirSync(join(dir, 'backups'))) if (join(dir, 'backups', f) !== dated) fs.rmSync(join(dir, 'backups', f));
    fs.rmSync(file);
    fs.rmSync(`${file}.bak`);
    const again = quietly(() => new Wallet(file));
    again.unlock(PW);
    assert.equal(again.keys[0].privateKey, w.keys[0].privateKey);
    const other = newWallet();
    other.importBackup(JSON.parse(read(dated)), PW, never);
    assert.ok(other.get(w.keys[0].address));
  });

  test('one sealed with its zero bytes by an earlier version opens too', () => {
    const { w, file } = made();
    w.setPassword(PW);
    const v = JSON.parse(read(file));
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', scryptSync(PW, Buffer.from(v.lock.salt, 'base64'), 32, { N: v.lock.n, r: 8, p: 1, maxmem: 256 * v.lock.n * 8 }), iv);
    const plain = JSON.stringify({ version: 2, phrases: w.phrases.map((p) => p.toString('hex')), phraseConfirmed: w.phraseConfirmed, keys: w.keys });
    const data = Buffer.concat([c.update(plain + '\u0000'.repeat(200), 'utf8'), c.final()]);
    Object.assign(v.lock, { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') });
    const alone = join(tempDir(), 'wallet.json');
    fs.writeFileSync(alone, JSON.stringify(v));
    const again = new Wallet(alone);
    again.unlock(PW);
    assert.equal(again.keys[0].privateKey, w.keys[0].privateKey);
  });

  test('unlocking names the ones still readable, and clears away a half-written save', () => {
    const { w, file } = made();
    const plain = read(file);
    let set: string[] = [];
    stuckTwin(() => { set = w.setPassword(PW).unprotected; });
    assert.deepEqual(set, [`${file}.bak`]);
    fs.writeFileSync(`${file}.tmp`, plain.slice(0, plain.lastIndexOf('"')));
    const again = new Wallet(file);
    let left: any;
    stuckTwin(() => { left = again.unlock(PW); });
    assert.deepEqual(left?.unprotected, [`${file}.bak`]);
    assert.equal(fs.existsSync(`${file}.tmp`), false);
    assert.equal((again as any).twinStuck, true);
    again.create('x'); // the twin can be replaced again
    assert.equal((again as any).twinStuck, false);
    assert.ok(locked(`${file}.bak`));
  });

  test('those made by hand are found whatever they are called, in folders too', () => {
    const { w, file, dir } = made();
    const plain = read(file);
    fs.mkdirSync(join(dir, 'backups', 'mine'));
    const own = ['Copy of wallet.json', 'Wallet copy.json', join('backups', 'mine', 'wallet.json')].map((f) => join(dir, f));
    for (const f of own) fs.writeFileSync(f, plain);
    assert.deepEqual(quietly(() => w.setPassword(PW)).unprotected.sort(), [...own].sort());
    assert.ok(own.every((f) => read(f) === plain));
  });

  test('a folder that cannot be looked in is named', () => {
    const { w, dir } = made();
    const list = fs.readdirSync;
    (fs as any).readdirSync = (d: string, ...rest: any[]) => { if (String(d) === join(dir, 'backups')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); return (list as any)(d, ...rest); };
    syncBuiltinESMExports();
    try { assert.deepEqual(quietly(() => w.setPassword(PW)).unprotected, [join(dir, 'backups')]); }
    finally { (fs as any).readdirSync = list; syncBuiltinESMExports(); }
  });

  test('unlocking again and again with a stuck twin pushes no dated copy out', () => {
    const { w, file, dir } = made();
    w.setPassword(PW);
    const before = fs.readdirSync(join(dir, 'backups')).sort();
    fs.writeFileSync(`${file}.bak`, 'garbage');
    stuckTwin(() => { for (let i = 0; i < 3; i++) new Wallet(file).unlock(PW); });
    assert.deepEqual(fs.readdirSync(join(dir, 'backups')).sort(), before);
  });

  test('a forgotten password keeps both locked files when they differ', () => {
    const { w, words, file, dir } = made();
    w.setPassword(PW);
    const v = JSON.parse(read(file));
    v.lock.data = 'AAAA' + v.lock.data.slice(4);
    fs.writeFileSync(file, JSON.stringify(v));
    const again = new Wallet(file);
    quietly(() => again.resetWithPhrase(words));
    const kept = fs.readdirSync(dir).filter((f) => f.includes('.forgotten-'));
    assert.equal(kept.length, 2);
    const opened = kept.filter((f) => { try { return newWallet().importBackup(JSON.parse(read(join(dir, f))), PW, never).added > 0; } catch { return false; } });
    assert.equal(opened.length, 1);
  });

  test('a key an imported file wrongly says these words make never blocks a forgotten password', () => {
    const { w, words } = made();
    const odd = generateKeyPair();
    w.importBackup({ phraseConfirmed: w.phraseConfirmed, phrases: w.phrases.map((p) => p.toString('hex')), keys: [{ label: 'Odd', phrase: 0, index: 7, ...odd }] }, '', never);
    assert.equal(w.keys[1].phrase, undefined);
    w.setPassword(PW);
    const again = new Wallet(w.file);
    assert.deepEqual(again.resetWithPhrase(words), { lost: [w.keys[1].address] });
  });

  test('a changed address list outside the locked part is put right, and said', () => {
    const { w, file } = made();
    w.setPassword(PW);
    const v = JSON.parse(read(file));
    v.keys[0].address = newWallet().main.address;
    for (const f of [file, `${file}.bak`]) fs.writeFileSync(f, JSON.stringify(v));
    const again = new Wallet(file);
    quietly(() => again.unlock(PW));
    assert.equal(again.main.address, w.main.address);
    assert.match(say(again).join(), /address/);
    assert.equal(new Wallet(file).main.address, w.main.address);
  });
});

// ---- which copy counts, and what may be touched ------------------------------------------------

const backupsOf = (dir: string) => fs.readdirSync(join(dir, 'backups')).filter((f) => f.endsWith('.json')).sort().map((f) => join(dir, 'backups', f));
/** The newest dated copy, renamed as if the PC's clock had been a day fast when it was made. */
function fastClock(dir: string) {
  const at = new Date(Date.now() + 86_400_000).toISOString().replace(/[:.]/g, '-');
  fs.renameSync(backupsOf(dir).at(-1)!, join(dir, 'backups', `wallet-${at}.json`));
}
/** The same files as an earlier version would have left them: without save numbers and checksums. */
function unnumbered(dir: string) {
  for (const f of [join(dir, 'wallet.json'), join(dir, 'wallet.json.bak'), ...backupsOf(dir)]) {
    const v = JSON.parse(read(f));
    delete v.saves;
    if (v.lock) delete v.lock.sum;
    fs.writeFileSync(f, JSON.stringify(v, null, 2));
  }
}
const withKey = () => { const k = generateKeyPair(); return { key: k.privateKey, file: { keys: [{ label: 'Old', ...k }] } }; };

describe('the newest copy', () => {
  test('is used even if an older one was made while the clock was fast', () => {
    for (const lock of [false, true]) for (const early of [false, true]) {
      const { w, file, dir } = made();
      if (lock) w.setPassword(PW);
      fastClock(dir);
      const old = withKey();
      w.importBackup(old.file, '', never);
      if (early) unnumbered(dir);
      cutShort(file);
      const again = quietly(() => new Wallet(file));
      if (lock) quietly(() => again.unlock(PW));
      assert.ok(again.keys.some((k) => k.privateKey === old.key), `locked ${lock}, without numbers ${early}`);
    }
  });

  test('opens with the newest password even if an older copy was made while the clock was fast', () => {
    const { w, file, dir } = made();
    w.setPassword(PW);
    const stale = read(backupsOf(dir).at(-1)!);
    fastClock(dir);
    const fast = backupsOf(dir).at(-1)!;
    w.setPassword(PW2, PW);
    fs.writeFileSync(fast, stale); // its password couldn't be changed at the time
    cutShort(file);
    const again = quietly(() => new Wallet(file));
    assert.throws(() => again.unlock(PW), /wrong password/);
    quietly(() => again.unlock(PW2));
  });

  test('is still known after an older wallet.json is put back by hand', () => {
    const { w, file } = made();
    const old = read(file);
    for (let i = 0; i < 3; i++) w.create(`x${i}`);
    for (const f of [file, `${file}.bak`]) fs.writeFileSync(f, old);
    const back = quietly(() => new Wallet(file));
    const k = withKey();
    back.importBackup(k.file, '', never);
    cutShort(file);
    assert.ok(quietly(() => new Wallet(file)).keys.some((x) => x.privateKey === k.key));
  });

  test('is never one from another wallet, which would lock the right password out', () => {
    for (const early of [false, true]) {
      const { w, file, dir } = made();
      w.setPassword(PW);
      const other = made();
      for (let i = 0; i < 5; i++) other.w.create('x');
      other.w.setPassword(PW2);
      for (let i = 1; i < 3; i++) {
        const at = new Date(Date.now() + i * 1000).toISOString().replace(/[:.]/g, '-');
        fs.copyFileSync(other.file, join(dir, 'backups', `wallet-${at}.json`));
      }
      if (early) unnumbered(dir);
      cutShort(file);
      const again = quietly(() => new Wallet(file));
      assert.equal(again.main.address, w.main.address, 'the address shown and mined to is this wallet’s');
      quietly(() => again.unlock(PW));
      assert.equal(again.keys[0].privateKey, w.keys[0].privateKey);
    }
  });
});

describe('the earlier password', () => {
  test('opens nothing after a power cut between saving wallet.json and its copies', () => {
    const { w, file, dir } = made();
    w.setPassword(PW);
    const before = new Map([`${file}.bak`, ...backupsOf(dir)].map((f) => [f, read(f)]));
    w.setPassword(PW2, PW);
    for (const f of [`${file}.bak`, ...backupsOf(dir)]) if (before.has(f)) fs.writeFileSync(f, before.get(f)!); else fs.rmSync(f);
    const main = read(file);
    const again = quietly(() => new Wallet(file));
    assert.throws(() => again.unlock(PW), /wrong password/);
    assert.equal(read(file), main);
    quietly(() => again.unlock(PW2));
    assert.deepEqual(asideOf(dir), []);
  });
});

describe('looking for readable copies', () => {
  const link = (to: string, at: string) => fs.symlinkSync(to, at, 'junction'); // needs no special rights on Windows
  test('goes into a backups folder that is a link, and names other linked and very deep folders', () => {
    const { w, dir } = made();
    w.create('x');
    const away = join(tempDir(), 'away');
    fs.renameSync(join(dir, 'backups'), away);
    link(away, join(dir, 'backups'));
    const elsewhere = tempDir();
    link(elsewhere, join(dir, 'usb'));
    link(join(elsewhere, 'gone'), join(dir, 'nowhere'));
    const deep = join(dir, 'a', 'b', 'c', 'd', 'e');
    fs.mkdirSync(deep, { recursive: true });
    const { unprotected } = quietly(() => w.setPassword(PW));
    assert.ok(backupsOf(dir).length > 1 && backupsOf(dir).every(locked));
    assert.deepEqual([...unprotected].sort(), [deep, join(dir, 'usb')].sort());
  });

  test('goes by what is in a file, not only its name', () => {
    const { w, file, dir } = made();
    const plain = read(file);
    const own = ['main backup.json', 'keys.json', 'exported.txt'].map((f) => join(dir, f));
    for (const f of own) fs.writeFileSync(f, plain);
    fs.writeFileSync(join(dir, 'settings-of-mine.json'), '{"name":"till"}');
    assert.deepEqual(quietly(() => w.setPassword(PW)).unprotected.sort(), [...own].sort());
    assert.ok(own.every((f) => read(f) === plain));
  });

  test('deletes nothing Groat did not make', () => {
    const { w, file, dir } = made();
    const own = { 'old wallet words.tmp': w.phraseWords().join(' '), 'wallet-from-old-pc.tmp': `${read(file)}}` };
    for (const [f, t] of Object.entries(own)) fs.writeFileSync(join(dir, f), t);
    const { unprotected } = quietly(() => w.setPassword(PW));
    const again = new Wallet(file);
    quietly(() => again.unlock(PW));
    for (const [f, t] of Object.entries(own)) {
      assert.equal(read(join(dir, f)), t);
      assert.ok(unprotected.includes(join(dir, f)));
    }
  });

  test('keeps an unfinished save it could not open, or while wallet.json is not good', () => {
    const { w, file, dir } = made();
    const plain = read(file);
    w.setPassword(PW);
    const tmp = `${file}.tmp`;
    const again = new Wallet(file);
    fs.writeFileSync(tmp, plain);
    const open = fs.readFileSync;
    (fs as any).readFileSync = (f: any, ...rest: any[]) => { if (String(f) === tmp) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); return (open as any)(f, ...rest); };
    syncBuiltinESMExports();
    let left: string[];
    try { left = quietly(() => again.unlock(PW)).unprotected; } finally { (fs as any).readFileSync = open; syncBuiltinESMExports(); }
    assert.equal(read(tmp), plain);
    assert.deepEqual(left, [tmp]);

    const third = new Wallet(file);
    cutShort(file);
    const half = join(dir, 'backups', 'wallet-2026-01-01T00-00-00-000Z.json.tmp');
    fs.writeFileSync(half, plain.slice(0, -3));
    cannotReplace('wallet.json');
    listen();
    try { left = third.unlock(PW).unprotected; } finally { restore(); }
    assert.equal(read(half), plain.slice(0, -3));
    assert.ok(left.includes(half));
    quietly(() => new Wallet(file).unlock(PW)); // wallet.json is good again
    assert.equal(fs.existsSync(half), false);
  });
});

describe('recovery words', () => {
  const flip = (hex: string) => (hex[0] === '0' ? '1' : '0') + hex.slice(1);
  const spoil = (f: string, how: (hex: string) => string) => { const v = JSON.parse(read(f)); v.phrases[0] = how(v.phrases[0]); fs.writeFileSync(f, JSON.stringify(v, null, 2)); };
  test('damaged in wallet.json are put right from a whole copy', () => {
    for (const how of [flip, (h: string) => `x${h.slice(1)}`]) {
      const { w, words, file, dir } = made();
      spoil(file, how);
      const again = quietly(() => new Wallet(file));
      assert.equal(again.phraseWords().join(' '), words);
      assert.equal(again.keys.length, w.keys.length);
      assert.ok(again.phraseConfirmed);
      assert.equal(asideOf(dir).length, 1);
      assert.equal(new Wallet(file).phraseWords().join(' '), words);
    }
  });

  test('damaged in every copy never lose a key, and have to be written down again', () => {
    for (const how of [flip, (h: string) => `x${h.slice(1)}`]) {
      const { w, file, dir } = made();
      for (const f of [file, `${file}.bak`, ...backupsOf(dir)]) spoil(f, how);
      const again = quietly(() => new Wallet(file));
      assert.ok(again.keys.some((k) => k.privateKey === w.keys[0].privateKey));
      assert.equal(again.phraseConfirmed, undefined);
      assert.match(say(again).join(), /words/);
      assert.equal(asideOf(dir).length, 1);
      const words = confirm(again);
      again.setPassword(PW);
      const third = new Wallet(file);
      assert.deepEqual(third.resetWithPhrase(words).lost, [w.keys[0].address]);
    }
  });

  test('always make one of the addresses, and none is listed twice', () => {
    const { w, words, file, dir } = made();
    const plain = JSON.parse(read(file));
    // Only a random key, and the words: no address of theirs.
    const odd = generateKeyPair();
    const v = { ...plain, keys: [{ ...plain.keys[0], ...odd, phrase: undefined, index: undefined }] };
    for (const f of [file, `${file}.bak`, ...backupsOf(dir)]) fs.writeFileSync(f, JSON.stringify(v));
    const again = quietly(() => new Wallet(file));
    assert.deepEqual([again.keys.length, again.main.address], [2, w.main.address]);
    again.setPassword(PW);
    assert.equal(new Wallet(file).resetWithPhrase(words).lost.length, 1);

    // The words' own key, without its number.
    const bare = { ...plain, keys: [{ ...plain.keys[0], phrase: undefined, index: undefined }] };
    const other = newWallet();
    other.importBackup(bare, '', never);
    assert.deepEqual([other.keys.length, other.keys[0].phrase], [1, 0]);
    const second = newWallet();
    second.create('used');
    second.importBackup(bare, '', never);
    assert.deepEqual(second.keys.map((k) => k.phrase), [0, 0, 1]);
  });

  test('are taken again once a wrong number outside the locked part is put right', () => {
    const { w, words, file, dir } = made();
    w.setPassword(PW);
    for (const f of [file, `${file}.bak`, ...backupsOf(dir)]) { const v = JSON.parse(read(f)); v.keys[0].index = 9; fs.writeFileSync(f, JSON.stringify(v)); }
    const again = new Wallet(file);
    quietly(() => again.unlock(PW));
    assert.match(say(again).join(), /list of addresses/);
    assert.deepEqual(new Wallet(file).resetWithPhrase(words), { lost: [] });
  });

  test('used for a forgotten password keep the dated copy that was in use', () => {
    const { w, words, file, dir } = made();
    w.setPassword(PW);
    const k = withKey();
    stuckTwin(() => w.importBackup(k.file, '', never));
    cutShort(file);
    const again = quietly(() => new Wallet(file));
    quietly(() => again.resetWithPhrase(words));
    const kept = fs.readdirSync(dir).filter((f) => f.includes('.forgotten-')).map((f) => join(dir, f));
    assert.ok(kept.some((f) => { const o = newWallet(); o.importBackup(JSON.parse(read(f)), PW, never); return o.keys.some((x) => x.privateKey === k.key); }));
  });
});

describe('a password that is not this wallet\'s any more', () => {
  test('never brings back the wallet from before a forgotten password', () => {
    for (const early of [false, true]) for (const more of [false, true]) {
      const { w, words, file, dir } = made();
      w.importBackup(withKey().file, '', never); // the words can't rebuild this one, so the reset leaves it behind
      w.setPassword(PW);
      const again = new Wallet(file);
      quietly(() => again.resetWithPhrase(words));
      again.setPassword(PW2);
      if (more) again.create('Newer');
      if (early) unnumbered(dir);
      const main = read(file);
      const third = quietly(() => new Wallet(file));
      assert.throws(() => third.unlock(PW), /wrong password/, `without numbers ${early}`);
      assert.equal(read(file), main);
      quietly(() => third.unlock(PW2));
      assert.equal(third.keys.length, more ? 2 : 1);
      assert.deepEqual(asideOf(dir), []);
    }
  });

  test('nor another wallet whose copy is in the backups folder', () => {
    const { w, file, dir } = made();
    w.setPassword(PW);
    const other = made();
    other.w.setPassword(PW2);
    for (let i = 0; i < 5; i++) other.w.create('x');
    fs.copyFileSync(other.file, join(dir, 'backups', 'wallet-2027-01-01T00-00-00-000Z.json'));
    const main = read(file);
    const again = quietly(() => new Wallet(file));
    assert.throws(() => again.unlock(PW2), /wrong password/);
    assert.equal(read(file), main);
    quietly(() => again.unlock(PW));
  });

  test('but the current one still opens the newest copy after an older wallet.json is put back', () => {
    for (const more of [false, true]) {
      const { w, file } = made();
      w.setPassword(PW);
      const old = read(file);
      w.setPassword(PW2, PW);
      if (more) w.create('Newer');
      fs.writeFileSync(file, old);
      const again = quietly(() => new Wallet(file));
      quietly(() => again.unlock(PW2));
      assert.equal(again.keys.length, more ? 2 : 1);
      assert.match(say(again).join(), /was an older one/);
    }
  });

  test('nor when wallet.json and its twin are both damaged, or an even older wallet.json is put back', () => {
    const PW3 = 'a third password';
    for (const what of ['both damaged', 'put back']) {
      const { w, words, file } = made();
      w.setPassword(PW3);
      const oldest = read(file);
      w.setPassword(PW, PW3);
      w.importBackup(withKey().file, '', never);
      const again = new Wallet(file);
      quietly(() => again.resetWithPhrase(words));
      again.setPassword(PW2);
      if (what === 'put back') fs.writeFileSync(file, oldest);
      else for (const f of [file, `${file}.bak`]) cutShort(f);
      const third = quietly(() => new Wallet(file));
      assert.throws(() => third.unlock(PW), /wrong password/, what);
      quietly(() => third.unlock(PW2));
      assert.equal(third.keys.length, 1);
    }
  });
});

describe('starting', () => {
  test('goes on while another program has the twin open', () => {
    const { w, file } = made();
    const open = fs.readFileSync;
    (fs as any).readFileSync = (f: any, ...rest: any[]) => { if (String(f) === `${file}.bak`) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); return (open as any)(f, ...rest); };
    syncBuiltinESMExports();
    try { assert.equal(quietly(() => new Wallet(file)).main.address, w.main.address); } finally { (fs as any).readFileSync = open; syncBuiltinESMExports(); }
  });

  test('says so when wallet.json is older than its copies', () => {
    const { w, file, dir } = made();
    const old = read(file);
    w.create('x');
    fs.writeFileSync(file, old);
    const newest = backupsOf(dir).at(-1)!; // before starting, which saves another
    assert.ok(say(quietly(() => new Wallet(file))).join().includes(`older than its copy ${newest},`));
    assert.deepEqual(say(new Wallet(file)), []);
  });

  test('keeps the newest save when only the twin has it, as that may be the only copy of a key', () => {
    for (const password of [false, true]) {
      const { w, file, dir } = made();
      if (password) w.setPassword(PW);
      const old = read(file);
      const before = backupsOf(dir);
      const key = withKey();
      w.importBackup(key.file, '', never);
      const added = w.keys.at(-1)!.address;
      const twin = read(`${file}.bak`);
      for (const f of backupsOf(dir)) if (!before.includes(f)) fs.rmSync(f);
      fs.writeFileSync(file, old);
      const again = quietly(() => new Wallet(file));
      if (password) quietly(() => again.unlock(PW));
      const kept = backupsOf(dir).find((f) => read(f) === twin);
      assert.ok(kept, `with a password ${password}`);
      assert.ok(again.get(added) || say(again).join().includes(kept));
    }
  });

  test('never checks every key in every copy when wallet.json is the newest', () => {
    const { w, file } = made();
    for (let i = 0; i < 4; i++) w.create('x');
    assert.equal((quietly(() => new Wallet(file)) as any).newest, undefined);
  });

  test('never calls this wallet\'s own words damaged because of another phrase\'s key', () => {
    const { w, words, file, dir } = made();
    const v = JSON.parse(read(file));
    v.phrases.push(randomBytes(32).toString('hex'));
    v.keys.push({ label: 'Odd', created: v.keys[0].created, phrase: 1, index: 0, ...generateKeyPair() });
    for (const f of [file, `${file}.bak`, ...backupsOf(dir)]) fs.writeFileSync(f, JSON.stringify(v));
    const again = quietly(() => new Wallet(file));
    assert.doesNotMatch(say(again).join(), /words in wallet\.json were damaged/);
    assert.match(say(again).join(), /from another wallet/);
    assert.deepEqual(say(new Wallet(file)), [], 'said once');
    assert.ok(again.phraseConfirmed && again.phraseWords().join(' ') === words && again.keys.length === 2 && again.main.address === w.main.address);
  });
});

describe('copies that do not belong together', () => {
  /** A wallet on a second PC with the same 24 words and more saves, copied into this one's backups folder. */
  function secondPc(words: string, dir: string, password = '') {
    const other = newWallet();
    other.restorePhrase(words, never);
    for (let i = 0; i < 6; i++) other.create(`second ${i}`);
    if (password) other.setPassword(password);
    const to = join(dir, 'backups', `wallet-${new Date(Date.now() + 1000).toISOString().replace(/[:.]/g, '-')}.json`);
    fs.copyFileSync(other.file, to);
    return { other, to };
  }
  const anywhere = (dir: string, text: string) => [...fs.readdirSync(dir).map((f) => join(dir, f)), ...backupsOf(dir)].some((f) => fs.statSync(f).isFile() && read(f) === text);

  test('a second PC\'s copy never hides a key only this one has', () => {
    for (const lose of [cutShort, (f: string) => fs.rmSync(f)]) {
      const { w, words, file, dir } = made();
      const old = withKey();
      w.importBackup(old.file, '', never);
      const { other } = secondPc(words, dir);
      lose(file);
      const again = quietly(() => new Wallet(file));
      assert.ok(again.keys.some((k) => k.privateKey === old.key), 'the imported key is in the list');
      assert.ok(other.keys.every((k) => again.get(k.address)), 'and so is everything the other copy had');
      assert.equal(new Set(again.keys.map((k) => k.address)).size, again.keys.length);
      const third = new Wallet(file);
      assert.ok(third.keys.some((k) => k.privateKey === old.key));
      assert.deepEqual(say(third), []);
    }
  });

  test('nor when the wallet has a password: it is added, or the copy is kept and named', () => {
    const { w, words, file, dir } = made();
    const old = withKey();
    w.importBackup(old.file, '', never);
    w.setPassword(PW);
    secondPc(words, dir, PW2);
    cutShort(file);
    const twin = read(`${file}.bak`);
    const again = quietly(() => new Wallet(file));
    quietly(() => again.unlock(PW2)); // the owner knows the second PC's password too
    const kept = backupsOf(dir).filter((f) => read(f) === twin);
    assert.ok(kept.length, 'this PC\'s copy is kept');
    assert.ok(kept.some((f) => say(again).join().includes(f)), 'and named');
    assert.equal(again.importBackup(JSON.parse(read(kept[0])), PW, never).added, 1);
    assert.ok(again.keys.some((k) => k.privateKey === old.key));

    const b = made();
    b.w.importBackup(old.file, '', never);
    const plain = read(b.file);
    b.w.setPassword(PW);
    secondPc(b.words, b.dir, PW2);
    cutShort(b.file);
    fs.writeFileSync(`${b.file}.bak`, plain);
    const open = quietly(() => new Wallet(b.file));
    quietly(() => open.unlock(PW2));
    assert.ok(open.keys.some((k) => k.privateKey === old.key), 'a readable twin\'s key is added');
    assert.ok([b.file, `${b.file}.bak`].every(locked));
  });

  /** A copy from before saves were numbered, made while the PC's clock was a day fast. */
  function dayFast(file: string, dir: string, n = 1) {
    const { saves: _, ...value } = JSON.parse(read(file));
    for (const f of backupsOf(dir)) fs.rmSync(f);
    for (let i = 0; i < n; i++) fs.writeFileSync(join(dir, 'backups', `wallet-${new Date(Date.now() + 86_400_000 + i * 1000).toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(value));
  }

  test('a forgotten password never comes back through a copy dated in the future', () => {
    const { w, words, file, dir } = made();
    dayFast(file, dir);
    w.setPassword(PW);
    w.lockNow();
    quietly(() => w.resetWithPhrase(words));
    w.setPassword(PW2);
    cutShort(file);
    const again = quietly(() => new Wallet(file));
    assert.throws(() => again.unlock(PW), /wrong password/);
    quietly(() => again.unlock(PW2));
    assert.ok(w.keys.every((k) => again.get(k.address)));

    const b = made();
    dayFast(b.file, b.dir);
    b.w.setPassword(PW);
    b.w.lockNow();
    quietly(() => b.w.resetWithPhrase(b.words));
    cutShort(b.file);
    assert.equal(quietly(() => new Wallet(b.file)).locked, false, 'nor locks a wallet that has none now');
  });

  test('a wrong password is refused quickly however many copies there are', () => {
    const { w, words, file, dir } = made();
    w.importBackup(withKey().file, '', never);
    dayFast(file, dir, 28);
    w.setPassword(PW);
    for (const f of backupsOf(dir)) if (JSON.parse(read(f)).saves) fs.rmSync(f);
    secondPc(words, dir, PW2);
    cutShort(file);
    const again = quietly(() => new Wallet(file));
    const real = crypto.scryptSync;
    let runs = 0;
    (crypto as { scryptSync: unknown }).scryptSync = (...a: Parameters<typeof real>) => { runs++; return real(...a); };
    syncBuiltinESMExports();
    try { assert.throws(() => again.unlock('not any of them'), /wrong password/); } finally { (crypto as { scryptSync: unknown }).scryptSync = real; syncBuiltinESMExports(); }
    assert.ok(runs >= 2 && runs <= 3, `the slow step ran ${runs} times`);
  });

  test('a copy kept beside wallet.json is named too', () => {
    const { w, file, dir } = made();
    w.setPassword(PW);
    const old = read(file);
    w.setPassword('', PW);
    const before = backupsOf(dir);
    w.importBackup(withKey().file, '', never);
    for (const f of backupsOf(dir)) if (!before.includes(f)) fs.rmSync(f);
    fs.writeFileSync(file, old);
    const again = quietly(() => new Wallet(file));
    cannotReplace('newer.json');
    try { quietly(() => again.unlock(PW)); } finally { restore(); }
    const kept = fs.readdirSync(dir).filter((f) => f.includes('.kept-'));
    assert.equal(kept.length, 1);
    assert.ok(say(again).join().includes(kept[0]), say(again).join());
  });

  test('one with another password never locks the owner out without saying what to do', () => {
    for (const lose of [cutShort, (f: string) => fs.rmSync(f)]) for (const password of [true, false]) {
      const { w, words, file, dir } = made();
      if (password) w.setPassword(PW);
      const { to } = secondPc(words, dir, PW2);
      lose(file);
      const twin = read(`${file}.bak`);
      const again = quietly(() => new Wallet(file));
      const why = (() => { try { again.unlock(PW); } catch (e) { return (e as Error).message; } return ''; })();
      assert.match(why, /^wrong password/);
      assert.ok(why.includes(to) && /another computer/.test(why), why);
      assert.ok(again.locked, 'and it stays shut');
      assert.ok(!/bak/.test((() => { try { again.unlock('not any of them'); } catch (e) { return (e as Error).message; } return ''; })()) || !password, 'nothing is said about a wrong guess');
      fs.renameSync(to, join(dir, '..', `moved-${Date.now()}-${Math.random()}.json`));
      assert.equal(read(`${file}.bak`), twin);
      const third = quietly(() => new Wallet(file));
      if (password) quietly(() => third.unlock(PW));
      assert.equal(third.locked, false);
      assert.equal(third.main.privateKey, w.main.privateKey);
    }
  });

  test('a copy from before save numbers, made while the clock was fast, never beats a newer one that has more', () => {
    for (const lock of [false, true]) {
      const { w, file, dir } = made();
      if (lock) w.setPassword(PW);
      fastClock(dir);
      const fast = backupsOf(dir).at(-1)!;
      const v = JSON.parse(read(fast));
      delete v.saves;
      if (v.lock) delete v.lock.sum;
      fs.writeFileSync(fast, JSON.stringify(v, null, 2));
      const old = withKey();
      w.importBackup(old.file, '', never);
      for (const f of [file, `${file}.bak`]) cutShort(f);
      const again = quietly(() => new Wallet(file));
      if (lock) quietly(() => again.unlock(PW));
      assert.ok(again.keys.some((k) => k.privateKey === old.key), `locked ${lock}`);
    }
  });

  test('but one made by an earlier version after going back to it still counts', () => {
    const { w, file, dir } = made();
    const old = withKey();
    w.importBackup(old.file, '', never);
    fastClock(dir);
    const late = backupsOf(dir).at(-1)!;
    const v = JSON.parse(read(late));
    delete v.saves;
    fs.writeFileSync(late, JSON.stringify(v, null, 2));
    fs.rmSync(backupsOf(dir).at(-2)!); // the numbered copies are from before the import now
    for (const f of backupsOf(dir)) if (f !== late && JSON.parse(read(f)).keys.length > 1) fs.rmSync(f);
    for (const f of [file, `${file}.bak`]) cutShort(f);
    assert.ok(quietly(() => new Wallet(file)).keys.some((k) => k.privateKey === old.key));
  });

  test('a readable twin with the only copy of a key is kept, locked, when an old locked wallet.json is put back', () => {
    for (const forgot of [false, true]) {
      const { w, words, file, dir } = made();
      w.setPassword(PW);
      const old = read(file);
      w.setPassword('', PW);
      const before = backupsOf(dir);
      const key = withKey();
      w.importBackup(key.file, '', never);
      for (const f of backupsOf(dir)) if (!before.includes(f)) fs.rmSync(f);
      fs.writeFileSync(file, old);
      const again = quietly(() => new Wallet(file));
      const readable: string[] = [];
      (fs as any).renameSync = (from: string, to: string) => { if (/-newer\.json$/.test(to) && read(from).includes('privateKey')) readable.push(to); return real.renameSync(from, to); };
      syncBuiltinESMExports();
      quietly(() => { if (forgot) again.resetWithPhrase(words); else again.unlock(PW); });
      restore();
      assert.equal(readable.length, forgot ? 1 : 0, 'never readable, even for a moment, if there is a password');
      const kept = backupsOf(dir).filter((f) => f.endsWith('-newer.json'));
      assert.equal(kept.length, 1, `forgotten ${forgot}`);
      assert.equal(locked(kept[0]), !forgot);
      if (!forgot) assert.ok(!read(kept[0]).includes(key.key) && !read(`${file}.bak`).includes('privateKey'));
      assert.ok(say(again).join().includes(kept[0]), 'and named');
      again.importBackup(JSON.parse(read(kept[0])), forgot ? '' : PW, never);
      assert.ok(again.keys.some((k) => k.privateKey === key.key));
    }
  });

  test('damaged words with no keys are said once too', () => {
    const { file, dir } = made();
    const v = JSON.parse(read(file));
    v.phrases.push(`x${'0'.repeat(63)}`);
    for (const f of [file, `${file}.bak`, ...backupsOf(dir)]) fs.writeFileSync(f, JSON.stringify(v, null, 2));
    assert.match(say(quietly(() => new Wallet(file))).join(), /from another wallet/);
    assert.deepEqual(say(new Wallet(file)), []);
  });

  test('a second PC set up by copying this one\'s wallet file never hides a key either', () => {
    for (const lose of [cutShort, (f: string) => fs.rmSync(f)]) for (const restart of [false, true]) {
      const { w, file, dir } = made();
      w.setPassword(PW);
      const there = join(tempDir(), 'wallet.json');
      fs.copyFileSync(file, there);
      const other = new Wallet(there);
      other.unlock(PW);
      for (let i = 0; i < 6; i++) other.create(`second ${i}`);
      const old = withKey();
      w.importBackup(old.file, '', never);
      fs.copyFileSync(there, join(dir, 'backups', `wallet-${new Date(Date.now() + 1000).toISOString().replace(/[:.]/g, '-')}.json`));
      lose(file);
      if (restart) quietly(() => new Wallet(file));
      const again = quietly(() => new Wallet(file));
      quietly(() => again.unlock(PW));
      assert.ok(again.keys.some((k) => k.privateKey === old.key));
      assert.equal(again.keys.length, 8);
    }
  });

  test('a key added from the twin is still there if the first save fails', () => {
    const { w, words, file, dir } = made();
    const old = withKey();
    w.importBackup(old.file, '', never);
    secondPc(words, dir);
    fs.rmSync(file);
    let saves = 0;
    (fs as any).renameSync = (from: string, to: string) => {
      // Putting wallet.json back would work; saving it with the added key doesn't.
      if (String(to).endsWith('wallet.json') && (saves++ || read(from).includes(old.key))) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
      return real.renameSync(from, to);
    };
    syncBuiltinESMExports();
    listen();
    const again = new Wallet(file);
    restore();
    assert.ok(again.keys.some((k) => k.privateKey === old.key));
    assert.ok(quietly(() => new Wallet(file)).keys.some((k) => k.privateKey === old.key));
  });

  test('a numbered copy from elsewhere never takes the place of this wallet\'s own newer ones without numbers', () => {
    for (const same of [false, true]) for (const lock of [false, true]) {
      const { w, words, file, dir } = made();
      const { to } = secondPc(same ? words : made().words, dir, lock ? PW2 : '');
      const foreign = read(to);
      fs.rmSync(to);
      const old = withKey();
      w.importBackup(old.file, '', never);
      unnumbered(dir);
      fs.writeFileSync(join(dir, 'backups', 'wallet-2026-01-01T00-00-00-000Z.json'), foreign);
      for (const f of [file, `${file}.bak`]) cutShort(f);
      const again = quietly(() => new Wallet(file));
      if (same && lock) quietly(() => {
        assert.throws(() => again.unlock(PW), /another computer/);
        again.unlock(PW2);
      });
      assert.equal(again.main.address, w.main.address);
      assert.ok(again.keys.some((k) => k.privateKey === old.key), `same words ${same}, locked ${lock}`);
    }
  });

  test('a forgotten password after a second PC\'s copy was used loses nothing that can be read', () => {
    for (const lose of [cutShort, (f: string) => fs.rmSync(f)]) for (const password of [false, true]) {
      const { w, words, file, dir } = made();
      const old = withKey();
      w.importBackup(old.file, '', never);
      if (password) w.setPassword(PW);
      for (const f of backupsOf(dir)) fs.rmSync(f);
      secondPc(words, dir, PW2);
      lose(file);
      const again = quietly(() => new Wallet(file));
      const { lost } = quietly(() => again.resetWithPhrase(words));
      const address = w.keys.find((k) => k.privateKey === old.key)!.address;
      if (!password) assert.ok(again.get(address), 'added');
      else assert.ok(say(again).join().includes(address.slice(-6)), 'named');
      assert.ok(!lost.includes(address));
      assert.equal(new Wallet(file).keys.length, again.keys.length);
    }
  });

  test('a copy that cannot be kept in the backups folder is kept beside the wallet', () => {
    const { w, words, file, dir } = made();
    const old = withKey();
    w.importBackup(old.file, '', never);
    w.setPassword(PW);
    for (const f of backupsOf(dir)) fs.rmSync(f);
    secondPc(words, dir, PW2);
    cutShort(file);
    const again = quietly(() => new Wallet(file));
    cannotReplace('-other.json');
    listen();
    again.unlock(PW2);
    restore();
    const kept = fs.readdirSync(dir).filter((f) => f.startsWith('wallet.json.kept-')).map((f) => join(dir, f));
    assert.equal(kept.length, 1);
    assert.ok(say(again).join().includes(kept[0]));
    assert.equal(again.importBackup(JSON.parse(read(kept[0])), PW, never).added, 1);
  });

  test('a damaged twin is never said to open with its password', () => {
    const { w, file, dir } = made();
    w.setPassword(PW);
    w.create('Newer');
    const dated = backupsOf(dir);
    fs.rmSync(dated.at(-1)!);
    for (const f of [file, `${file}.bak`]) {
      const v = JSON.parse(read(f));
      v.lock.tag = randomBytes(16).toString('base64');
      fs.writeFileSync(f, JSON.stringify(v));
    }
    const again = quietly(() => new Wallet(file));
    quietly(() => again.unlock(PW));
    assert.match(say(again).join(), /may be damaged/);
    assert.doesNotMatch(say(again).join(), /with the password it had/);
  });

  test('every copy in the way is named at once', () => {
    const { w, words, file, dir } = made();
    w.setPassword(PW);
    const a = secondPc(words, dir, PW2).to;
    const b = join(dir, 'backups', 'wallet-2027-06-01T00-00-00-000Z.json');
    fs.renameSync(secondPc(words, dir, 'a third password').to, b);
    cutShort(file);
    const again = quietly(() => new Wallet(file));
    assert.throws(() => again.unlock(PW), (e: Error) => e.message.includes(a) && e.message.includes(b));
  });

  test('damaged words from another wallet are said once, and its keys stay', () => {
    for (const how of ['x', 'other']) for (const lock of [false, true]) {
      const { w, words, file, dir } = made();
      const other = made();
      w.create('Savings'); // a wallet in use keeps its own words
      w.restorePhrase(other.words, never);
      const v = JSON.parse(read(file));
      v.phrases[1] = how === 'x' ? `x${v.phrases[1].slice(1)}` : randomBytes(32).toString('hex');
      for (const f of [file, `${file}.bak`, ...backupsOf(dir)]) fs.writeFileSync(f, JSON.stringify(v, null, 2));
      const again = quietly(() => new Wallet(file));
      assert.ok(again.keys.some((k) => k.privateKey === other.w.main.privateKey));
      assert.equal(again.phraseWords().join(' '), words);
      assert.ok(again.phraseConfirmed);
      assert.equal(say(again).filter((n) => /from another wallet/.test(n)).length, 1, how);
      if (lock) again.setPassword(PW);
      const third = quietly(() => new Wallet(file));
      if (lock) quietly(() => third.unlock(PW));
      assert.deepEqual(say(third), [], `${how}: said once`);
    }
  });
});

test('a backup file whose words are damaged still brings its keys back, and asks for words to be written down', () => {
  for (const bad of [`x${'0'.repeat(63)}`, '0'.repeat(64)]) {
    const { w } = made();
    const file = w.exportBackup('') as any;
    file.wallet.phrases[0] = bad;
    const other = newWallet();
    other.importBackup(file, '', never);
    assert.ok(other.keys.some((k) => k.privateKey === w.keys[0].privateKey));
    assert.equal(other.phraseConfirmed, undefined);
    assert.throws(() => other.setPassword(PW), /recovery phrase first/);
  }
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

test('a password asks first about addresses the 24 words cannot rebuild, even with no coins to be seen', { timeout: 120_000 }, async () => {
  const other = made();
  const node = await startNode(tempDir());
  const { words } = (await node.call('/api/backup/phrase', {})).body;
  await node.call('/api/backup/confirm', { answers: { 1: words[1], 2: words[2], 3: words[3] } });
  await node.call('/api/wallet/new', { label: 'used' });
  await node.call('/api/backup/restore', { phrase: other.words });
  const asked = await node.call('/api/backup/password', { next: PW });
  assert.equal(asked.status, 409);
  assert.match(asked.body.error, new RegExp(other.w.main.address.slice(-6)));
  assert.equal((await node.call('/api/backup/password', { next: PW, uncovered: ['groat00'] })).status, 409);
  assert.equal((await node.call('/api/backup')).body.password, false);
  assert.equal((await node.call('/api/backup/password', { next: PW, uncovered: [other.w.main.address] })).status, 200);
  const { password, warnings } = (await node.call('/api/backup')).body;
  assert.deepEqual([password, warnings], [true, []]);
  assert.deepEqual((await node.call('/api/backup/unlock', { password: PW })).body, { locked: false, unprotected: [], warnings: [] });
  await node.stop();
});
