// Old copies of the wallet: which one is used when wallet.json and its twin are gone, and which ones may be cleared away.
import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { generateKeyPair } from '../src/crypto.ts';
import { Wallet } from '../src/wallet.ts';
import { cleanupAll, tempDir } from './helpers.ts';

const PW = 'correct horse battery';
const real = { error: console.error, log: console.log };
beforeEach(() => { console.error = console.log = () => {}; });
afterEach(() => { Object.assign(console, real); });
after(cleanupAll);

const never = () => false;
const read = (f: string) => fs.readFileSync(f, 'utf8');
function made() {
  const w = new Wallet(join(tempDir(), 'wallet.json'));
  const words = w.phraseWords();
  assert.ok(w.confirmPhrase({ 0: words[0], 5: words[5], 23: words[23] }));
  return { w, file: w.file, words: words.join(' ') };
}
/** Another PC with the same words, and `more` addresses of its own. */
function secondPc(words: string, more: number) {
  const { w } = made();
  w.restorePhrase(words, never);
  const v = JSON.parse(read(w.file));
  const own = v.phrases.length - 1;
  v.phrases = [v.phrases[own]];
  v.keys = v.keys.filter((k: any) => k.phrase === own).map((k: any) => ({ ...k, phrase: 0 }));
  fs.writeFileSync(w.file, JSON.stringify(v));
  fs.rmSync(`${w.file}.bak`, { force: true });
  fs.rmSync(w.backupDir, { recursive: true, force: true });
  const again = new Wallet(w.file);
  for (let i = 0; i < more; i++) again.create(`second ${i}`);
  return again;
}
const dated = (days: number, end = '') => `wallet-${new Date(Date.now() + days * 86_400_000).toISOString().replace(/[:.]/g, '-')}${end}.json`;
const put = (w: Wallet, name: string, text: string) => { fs.mkdirSync(w.backupDir, { recursive: true }); fs.writeFileSync(join(w.backupDir, name), text); return join(w.backupDir, name); };
const names = (w: Wallet) => fs.readdirSync(w.backupDir).filter((f) => /^wallet-.*\.json$/.test(f));
const without = (text: string) => { const v = JSON.parse(text); delete v.saves; return JSON.stringify(v, null, 2); };
/** Cut short, as a power cut or a bad disk does. The first addresses can still be read. */
const cut = (file: string) => fs.writeFileSync(file, read(file).slice(0, 700));

test('a copy with an address this wallet lacks is never cleared away, and the others still are', () => {
  const { w, words } = made();
  const other = secondPc(words, 2);
  const file = put(w, dated(-400), read(other.file));
  const foreign = put(w, dated(-500, '-other'), read(made().file));
  for (let i = 0; i < 40; i++) w.create(`a${i}`);
  assert.ok(fs.existsSync(foreign), "another wallet's copy");
  assert.ok(!fs.existsSync(file), 'the second PC made addresses this one has by now');
  assert.equal(names(w).length, 31);
});

test("another wallet's copies never push out this one's own 30", () => {
  const { w } = made();
  const stranger = read(made().file);
  for (let i = 0; i < 35; i++) put(w, dated(-500 + i), stranger);
  for (let i = 0; i < 33; i++) w.create(`a${i}`);
  const mine = names(w).filter((f) => read(join(w.backupDir, f)).includes(w.main.address));
  assert.equal(mine.length, 30);
  assert.equal(names(w).length, 65);
  assert.ok(read(join(w.backupDir, mine.sort().at(-1)!)).includes(w.keys.at(-1)!.address), 'the newest is among them');
});

test('a copy with a key made at random stays after a forgotten password, however many saves follow', () => {
  const { w, words, file } = made();
  const extra = generateKeyPair();
  const v = JSON.parse(read(file));
  v.keys.push({ label: 'old', created: new Date().toISOString(), ...extra, address: '' });
  fs.writeFileSync(file, JSON.stringify(v));
  const owner = new Wallet(file);
  assert.equal(owner.keys.length, 2);
  owner.create('with the old key');
  const lost = owner.keys[1].address;
  owner.setPassword(PW);
  const later = new Wallet(file);
  assert.deepEqual(later.resetWithPhrase(words).lost, [lost]);
  for (let i = 0; i < 40; i++) later.create(`b${i}`);
  assert.ok(names(later).some((f) => read(join(later.backupDir, f)).includes(lost)), 'a copy that still has it');
});

test('copies from Hum, with the earlier address prefix, are still cleared away', () => {
  const { w } = made();
  const file = put(w, dated(-400), read(w.file).replaceAll(/"address": "groat/g, '"address": "hum'));
  for (let i = 0; i < 35; i++) w.create(`a${i}`);
  assert.ok(!fs.existsSync(file));
  assert.equal(names(w).length, 30);
});

for (const how of ['damaged', 'missing']) {
  test(`a readable copy from a second PC is not passed over in silence when wallet.json is ${how}`, () => {
    const { w, words, file } = made();
    w.setPassword(PW);
    fs.rmSync(w.backupDir, { recursive: true, force: true });
    const other = secondPc(words, 3);
    put(w, dated(1), without(read(other.file)));
    if (how === 'damaged') cut(file); else fs.rmSync(file);
    const again = new Wallet(file);
    assert.ok(again.locked, 'still asks for the password');
    assert.throws(() => again.unlock('not the password'), /wrong password/);
    again.unlock(PW);
    for (const k of other.keys) assert.ok(again.get(k.address) || again.notices.some((n) => n.includes(k.address.slice(-6))), k.label);
  });
}

for (const password of [false, true]) {
  test(`what can still be read of a damaged wallet.json says whose copy to use${password ? ' (with a password)' : ''}`, () => {
    const { w, file } = made();
    if (password) w.setPassword(PW);
    const stranger = made().w;
    for (let i = 0; i < 9; i++) stranger.create(`s${i}`);
    put(w, dated(1), read(stranger.file));
    put(w, dated(2), without(read(stranger.file)));
    cut(file);
    cut(`${file}.bak`);
    const again = new Wallet(file);
    assert.equal(again.main.address, w.main.address);
    assert.equal(again.locked, password);
    if (password) again.unlock(PW);
    assert.ok(again.keys.every((k) => !!k.privateKey));
  });
}

test("with nothing left to tell by, Groat says that the copies are from different wallets", () => {
  const { w, file } = made();
  const stranger = made().w;
  for (let i = 0; i < 9; i++) stranger.create(`s${i}`);
  put(w, dated(1), read(stranger.file));
  fs.rmSync(file);
  fs.rmSync(`${file}.bak`);
  const again = new Wallet(file);
  const [used, other] = again.main.address === w.main.address ? [w, stranger] : [stranger, w];
  assert.equal(again.main.address, used.main.address);
  assert.ok(again.notices.some((n) => /different wallet/.test(n) && n.includes(other.main.address.slice(-6))), again.notices.join('\n'));
  for (let i = 0; i < 40; i++) again.create(`c${i}`);
  assert.ok(names(again).some((f) => read(join(again.backupDir, f)).includes(other.main.address)), "the other wallet's copy is still there");
});

test('nothing is said about different wallets when every copy is of this one', () => {
  const { w, file } = made();
  w.create('x');
  fs.rmSync(file);
  fs.rmSync(`${file}.bak`);
  assert.ok(!new Wallet(file).notices.some((n) => /different wallet/.test(n)));
});

for (const [what, spoil] of [['no first key', (v: any) => { v.keys[0] = null; }], ['a first key without its address', (v: any) => { delete v.keys[0].address; }]] as const) {
  test(`Groat still opens when another wallet's copy has ${what}`, () => {
    const { w, file } = made();
    for (const l of ['a', 'b', 'c']) w.create(l);
    const stranger = made().w;
    stranger.create('second');
    const v = JSON.parse(read(stranger.file));
    spoil(v);
    put(w, dated(-400), JSON.stringify(v));
    fs.rmSync(file);
    fs.rmSync(`${file}.bak`);
    assert.equal(new Wallet(file).main.address, w.main.address);
  });
}

test("a copy that can't be read, or only in part, is never cleared away", () => {
  const { w } = made();
  const text = read(made().file);
  const v = JSON.parse(text);
  delete v.keys[0].address;
  const short = put(w, dated(-400), text.slice(0, -3));
  const part = put(w, dated(-401), JSON.stringify(v));
  const later = put(w, dated(-402), text.slice(0, -3));
  for (let i = 0; i < 33; i++) w.create(`a${i}`);
  fs.writeFileSync(later, text); // it can be read again
  for (let i = 0; i < 5; i++) w.create(`b${i}`);
  for (const f of [short, part, later]) assert.ok(fs.existsSync(f), f);
});

/** wallet.json and its twin are both gone, and backups has this wallet's copies and a later one of a different wallet. */
function onlyCopies(own: string, other: string) {
  const { w, file } = made();
  if (own) w.setPassword(own);
  const stranger = made().w;
  for (let i = 0; i < 9; i++) stranger.create(`s${i}`);
  if (other) stranger.setPassword(other);
  const foreign = put(w, dated(1), read(stranger.file));
  fs.rmSync(file);
  fs.rmSync(`${file}.bak`);
  return { w, stranger, file, foreign };
}
const OTHER = 'another long password';

test("a different wallet's copy never locks you out: your own password opens your wallet, at any start", () => {
  const { w, stranger, file, foreign } = onlyCopies(PW, OTHER);
  for (let i = 0; i < 3; i++) {
    const again = new Wallet(file);
    assert.ok(again.locked);
    assert.ok(again.notices.some((n) => /different wallet/.test(n) && /password/.test(n)), `start ${i + 1}: ${again.notices.join('\n')}`);
    assert.throws(() => again.unlock('not the password'), /wrong password/);
  }
  const mine = new Wallet(file);
  mine.unlock(PW);
  assert.equal(mine.main.address, w.main.address);
  assert.ok(mine.keys.every((k) => !!k.privateKey));
  assert.ok(!mine.notices.some((n) => n.includes(`ending ${w.main.address.slice(-6)}`)), `its own address isn't the different one: ${mine.notices.join('\n')}`);
  assert.ok(mine.notices.some((n) => n.includes(stranger.main.address.slice(-6))), 'the other one is named');
  // From here on it's wallet.json that counts, and only its password.
  const next = new Wallet(file);
  assert.equal(next.main.address, w.main.address);
  assert.throws(() => next.unlock(OTHER), /wrong password/);
  next.unlock(PW);
  assert.ok(fs.existsSync(foreign), "the other wallet's copy is still there");
});

test('if the later copy is the one you want, its password opens it', () => {
  const { w, stranger, file } = onlyCopies(PW, OTHER);
  const again = new Wallet(file);
  again.unlock(OTHER);
  assert.equal(again.main.address, stranger.main.address);
  assert.ok(again.notices.some((n) => n.includes(w.main.address.slice(-6))), again.notices.join('\n'));
  assert.equal(new Wallet(file).main.address, stranger.main.address);
});

test("a different wallet's locked copy in front of one without a password: Groat says which file to move, and that works", () => {
  const { w, file, foreign } = onlyCopies('', OTHER);
  for (let i = 0; i < 2; i++) assert.throws(() => new Wallet(file).unlock('anything at all'), (e: Error) => /wrong password/.test(e.message) && e.message.includes(foreign));
  fs.renameSync(foreign, join(tempDir(), 'moved.json'));
  const again = new Wallet(file);
  assert.ok(!again.locked);
  assert.equal(again.main.address, w.main.address);
});

test('a locked wallet.json is still put back at once when every copy is of this wallet', () => {
  const { w, file } = made();
  w.setPassword(PW);
  w.create('x');
  fs.rmSync(file);
  fs.rmSync(`${file}.bak`);
  assert.ok(new Wallet(file).locked);
  assert.ok(fs.existsSync(file));
  new Wallet(file).unlock(PW);
});

const gone = (file: string, twin = 'missing') => { fs.rmSync(file, { force: true }); if (twin === 'missing') fs.rmSync(`${file}.bak`, { force: true }); else if (twin === 'damaged') cut(`${file}.bak`); };
const OLD = 'the password before that';

for (const lost of ['missing', 'missing with a damaged twin', 'damaged']) {
  test(`a password replaced after it was forgotten never opens an old copy (${lost})`, () => {
    // A new install, then the owner's words: the copies of the unused first address stay behind, with whatever password was set.
    const { words } = made();
    const file = join(tempDir(), 'wallet.json');
    const w = new Wallet(file);
    assert.ok(w.restorePhrase(words, never).replaced);
    w.setPassword(OLD);
    const locked = new Wallet(file);
    locked.resetWithPhrase(words);
    locked.create('newer');
    locked.setPassword(PW);
    if (lost === 'damaged') { cut(file); cut(`${file}.bak`); } else gone(file, lost === 'missing' ? 'missing' : 'damaged');
    const again = new Wallet(file);
    assert.throws(() => again.unlock(OLD), /wrong password/);
    again.unlock(PW);
    assert.ok(again.keys.some((k) => k.label === 'newer'));
    new Wallet(file).unlock(PW);
  });
}

test("a replaced password stays out behind a different wallet's copy too, and the new one works", () => {
  const { w, file, words } = made();
  w.setPassword(OLD);
  const locked = new Wallet(file);
  locked.resetWithPhrase(words);
  locked.create('newer');
  locked.setPassword(PW);
  const stranger = made().w;
  for (let i = 0; i < 9; i++) stranger.create(`s${i}`);
  stranger.setPassword(OTHER);
  put(w, dated(1), read(stranger.file));
  gone(file);
  assert.throws(() => new Wallet(file).unlock(OLD), /wrong password/);
  const again = new Wallet(file);
  again.unlock(PW);
  assert.ok(again.keys.some((k) => k.label === 'newer'));
});

for (const how of ['missing', 'damaged']) {
  test(`a different wallet's password opens nothing while the twin is sound (wallet.json ${how})`, () => {
    const { w, file } = made();
    w.setPassword(PW);
    const behind = read(`${file}.bak`);
    w.create('newer');
    const stranger = made().w;
    stranger.setPassword(OTHER);
    put(w, dated(-400), read(stranger.file));
    fs.writeFileSync(`${file}.bak`, behind); // another program held it during the last save
    if (how === 'missing') fs.rmSync(file); else cut(file);
    const again = new Wallet(file);
    assert.throws(() => again.unlock(OTHER), /wrong password/);
    assert.ok(!again.notices.some((n) => /enter its password/.test(n)), again.notices.join('\n'));
    again.unlock(PW);
    assert.ok(again.keys.some((k) => k.label === 'newer'));
  });
}

test('the notice that a copy was used is still there after unlocking', () => {
  for (const twin of ['missing', 'sound']) {
    const { w, file } = made();
    w.setPassword(PW);
    gone(file, twin);
    const again = new Wallet(file);
    const said = again.notices.filter((n) => /wallet\.json was missing/.test(n));
    assert.equal(said.length, 1);
    again.unlock(PW);
    assert.ok(again.notices.includes(said[0]), twin);
  }
});

test('after a reset with the words nothing asks for another password any more', () => {
  const { w, file } = made();
  w.setPassword(PW);
  const stranger = made();
  for (let i = 0; i < 9; i++) stranger.w.create(`s${i}`);
  stranger.w.setPassword(OTHER);
  put(w, dated(1), read(stranger.file));
  gone(file);
  const again = new Wallet(file);
  again.resetWithPhrase(stranger.words);
  assert.ok(!again.notices.some((n) => /enter its password/.test(n)), again.notices.join('\n'));
  assert.ok(again.notices.some((n) => n.includes(w.main.address.slice(-6))), 'the other wallet is still named');
});

for (const lost of ['missing', 'damaged']) {
  test(`a replaced password stays out even when its other copies have been cleared away (${lost})`, () => {
    const { words } = made();
    const file = join(tempDir(), 'wallet.json');
    const w = new Wallet(file);
    assert.ok(w.restorePhrase(words, never).replaced);
    w.setPassword(OLD);
    const locked = new Wallet(file);
    locked.resetWithPhrase(words);
    locked.create('newer');
    locked.setPassword(PW);
    for (let i = 0; i < 33; i++) { locked.create(`k${i}`); const t = Date.now(); while (Date.now() < t + 2); }
    if (lost === 'damaged') { cut(file); cut(`${file}.bak`); } else gone(file);
    const again = new Wallet(file);
    assert.ok(!again.notices.some((n) => /enter its password/.test(n)), again.notices.join('\n'));
    assert.throws(() => again.unlock(OLD), /wrong password.*if you have changed the password since, use the new one/);
    again.unlock(PW);
    assert.ok(again.keys.some((k) => k.label === 'newer'));
    new Wallet(file).unlock(PW);
  });
}

for (const lost of ['missing', 'damaged']) {
  test(`a password that fits a copy taken for an earlier one says which files to move, and that works (${lost})`, () => {
    // This wallet imported the other one's keys, so they share an address, and the other one's copy has the higher number.
    const { w, file } = made();
    w.setPassword(PW);
    const stranger = made().w;
    w.importBackup(JSON.parse(read(stranger.file)), '', never);
    w.create('newer');
    for (let i = 0; i < 9; i++) stranger.create(`s${i}`);
    stranger.setPassword(OTHER);
    const name = dated(1);
    put(w, name, read(stranger.file).replace(/"saves": \d+/, '"saves": 900'));
    if (lost === 'damaged') { cut(file); cut(`${file}.bak`); } else gone(file);
    const again = new Wallet(file);
    assert.ok(!again.notices.some((n) => /enter its password/.test(n)), again.notices.join('\n'));
    assert.throws(() => again.unlock(PW), (e: Error) => /wrong password/.test(e.message) && e.message.includes(name) && /move/.test(e.message));
    assert.throws(() => again.unlock('not this either'), (e: Error) => e.message === 'wrong password');
    fs.rmSync(join(w.backupDir, name));
    const own = new Wallet(file);
    own.unlock(PW);
    assert.ok(own.keys.some((k) => k.label === 'newer'));
  });
}

for (const password of [false, true]) {
  test(`an address only a numbered copy has is not lost track of when the damaged file points to another copy${password ? ' (with a password)' : ''}`, () => {
    const { w, file } = made();
    const withKey = (label: string) => {
      const v = JSON.parse(read(file));
      const k = generateKeyPair();
      v.keys.push({ label, created: new Date().toISOString(), ...k, address: '' });
      return v;
    };
    // A later copy without a save number, as an earlier version of Groat left it, with an address of its own.
    const older = withKey('X');
    delete older.saves;
    fs.writeFileSync(join(tempDir(), 'x.json'), JSON.stringify(older));
    // The numbered copies have another one.
    fs.writeFileSync(file, JSON.stringify(withKey('Y')));
    const numbered = new Wallet(file);
    numbered.create('saved');
    const y = numbered.keys.find((k) => k.label === 'Y')!.address;
    if (password) numbered.setPassword(PW);
    const x = made();
    fs.writeFileSync(x.file, JSON.stringify(older));
    fs.rmSync(`${x.file}.bak`, { force: true });
    fs.rmSync(x.w.backupDir, { recursive: true, force: true });
    const wx = new Wallet(x.file);
    const xs = wx.keys.find((k) => k.label === 'X')!.address;
    const text = without(read(x.file));
    put(w, dated(1), text);
    // The start of both files is gone: only X's address can still be read there.
    for (const f of [file, `${file}.bak`]) fs.writeFileSync(f, '\0'.repeat(400) + text.slice(text.indexOf(w.main.address) + 80));
    const again = new Wallet(file);
    if (again.locked) again.unlock(PW);
    for (const a of [w.main.address, xs, y]) assert.ok(again.get(a) || again.notices.some((n) => n.includes(a.slice(-6))), `${a.slice(-6)} is neither in the wallet nor named: ${again.notices.join('\n')}`);
  });
}
