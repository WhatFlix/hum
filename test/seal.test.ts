// Seals: proof that something existed, without showing it.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { Chain } from '../src/chain.ts';
import { cleanSealText, findSeal, parseSealCode, sealCode, SealBook, sealedAt, sealMark, sealMemo, sealName, textFingerprint } from '../src/seal.ts';
import { txId } from '../src/tx.ts';
import { Wallet } from '../src/wallet.ts';
import { add, cleanupAll, grow, makeBlock, mustEnd, pay, tempChain, tempDir, who } from './helpers.ts';

const programs: ChildProcess[] = [];
const running = () => programs.filter((n) => n.exitCode === null && n.signalCode === null);
after(async () => {
  mustEnd(() => running().map((n) => `node ${n.pid}`));
  await Promise.all(running().map((n) => new Promise((r) => { n.once('exit', r); n.kill(); })));
  cleanupAll();
});

const file = (name: string) => fileURLToPath(new URL(`../${name}`, import.meta.url));
const FILE = createHash('sha256').update('my song').digest('hex');
const SECRET = '0123456789abcdef'.repeat(2);

/** public/seal.js as a browser runs it. */
const browser: any = {};
vm.runInNewContext(readFileSync(file('public/seal.js'), 'utf8'), { window: browser, TextEncoder });

describe('a seal', () => {
  test('is found by its transaction, waiting or in a block, and goes away with a block that is undone', () => {
    const c = tempChain(), other = tempChain(), a = who();
    for (const b of grow(c, a.addr, 3)) assert.equal(add(other, b), null);
    const tx = pay(a, a.addr, 1, 0, { memo: sealMemo(sealMark(FILE, SECRET)) });
    assert.equal(findSeal(c, txId(tx)), null);
    assert.ok('txid' in c.submitTx(tx));
    assert.deepEqual(findSeal(c, txId(tx)), { mark: sealMark(FILE, SECRET), by: a.addr, height: null, time: null, settled: false, confirmations: 0 });
    assert.equal(add(c, makeBlock(c, a.addr, [tx])), null);
    grow(c, a.addr, 1);
    assert.deepEqual(findSeal(c, txId(tx)), { mark: sealMark(FILE, SECRET), by: a.addr, height: 4, time: c.blocks[5].header.time, settled: false, confirmations: 2 });
    assert.equal(c.tryReorg(structuredClone(grow(other, who().addr, 3)), true).error, undefined);
    assert.equal(findSeal(c, txId(tx))!.height, null, 'waiting again');
  });

  test('is only a payment with exactly that memo, never a mining reward', () => {
    const c = tempChain(), a = who();
    grow(c, a.addr, 1);
    const mark = sealMark(FILE, SECRET);
    const memos = [`seal ${mark} `, `Seal ${mark}`, `seal ${mark.toUpperCase()}`, `seal ${mark.slice(1)}`, 'seal', ''];
    const txs = memos.map((memo, i) => pay(a, a.addr, 1, i, { memo }));
    assert.equal(add(c, makeBlock(c, a.addr, txs)), null);
    for (const t of txs) assert.equal(findSeal(c, txId(t)), null, JSON.stringify(t.memo));
    assert.equal(findSeal(c, txId(c.blocks[2].txs[0])), null);
    for (const id of ['', 'nonsense', '0'.repeat(64), c.tip.hash]) assert.equal(findSeal(c, id), null);
  });

  test("can't be made to look older by the miner of its own block", () => {
    const c = tempChain(), a = who();
    grow(c, a.addr, 30);
    const before = c.tip.header.time;
    const tx = pay(a, a.addr, 1, 0, { memo: sealMemo(sealMark(FILE, SECRET)) });
    const early = c.blocks[27].header.time;
    assert.equal(add(c, makeBlock(c, a.addr, [tx], { time: early })), null, 'the rules before block 500,000 allow an early time');
    assert.deepEqual(sealedAt(c, txId(tx)), { height: 31, time: before, settled: false });
  });

  test('made after days without mining is not dated to when the mining stopped', () => {
    const c = tempChain(), a = who();
    grow(c, a.addr, 20);
    const stopped = c.tip.header.time;
    const tx = pay(a, a.addr, 1, 0, { memo: sealMemo(sealMark(FILE, SECRET)) });
    assert.equal(add(c, makeBlock(c, a.addr, [tx], { time: stopped + 1 })), null, 'the rules allow it');
    grow(c, a.addr, 98, 1);
    assert.equal(add(c, makeBlock(c, a.addr, [], { time: stopped + 86_400 })), null); // the 99th after it, by someone honest
    assert.equal(findSeal(c, txId(tx))!.settled, false);
    grow(c, a.addr, 1);
    const s = findSeal(c, txId(tx))!;
    assert.deepEqual([s.settled, s.time >= stopped + 86_400], [true, true]);
    grow(c, a.addr, 3, 5000);
    assert.equal(findSeal(c, txId(tx))!.time, s.time, 'and it stays the same from then on');
  });

  test('says nothing about what was sealed, even to someone who guesses it', () => {
    assert.notEqual(sealMark(FILE, SECRET), sealMark(FILE, '1'.repeat(32)));
    assert.notEqual(sealMark(FILE, SECRET), FILE);
    // The exact recipe is in PROTOCOL.md: a change here would make every seal made so far fail.
    assert.equal(sealMark(FILE, SECRET), createHash('sha256').update(`groat-seal-1:${SECRET}:${FILE}`).digest('hex'));
  });

  test('has a code that survives being pasted from a message or a link', () => {
    const id = 'ab'.repeat(32), code = sealCode(id, SECRET), want = { txid: id, secret: SECRET };
    for (const s of [code, ` ${code}\n`, `http://203.0.113.5:7778/check#${code}`, `Seal code: ${code}. Check it!`, code.toUpperCase()]) {
      assert.deepEqual(parseSealCode(s), want, s);
      assert.deepEqual({ ...browser.Seal.parse(s) }, want, s);
    }
    for (const s of ['', id, `${code}0`, `0${code}`, code.slice(0, -1), undefined, 5, {}]) assert.equal(parseSealCode(s), null, String(s));
  });
});

describe('the browser and the node', () => {
  test('work out the same fingerprints', () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 128, 1000, 70_001]) {
      const data = randomBytes(n), h = new browser.Seal.Sha256();
      for (let at = 0, step = 1; at < n; at += step, step = (step * 7) % 97 + 1) h.add(new Uint8Array(data.subarray(at, at + step)));
      assert.equal(h.hex(), createHash('sha256').update(data).digest('hex'), `${n} bytes`);
    }
    for (const s of ['hello', ' two\r\nlines\r\n', 'cafe\u0301', '🦊 fox', '\ud800 half', '']) assert.equal(browser.Seal.ofText(s), textFingerprint(s), JSON.stringify(s));
    assert.equal(browser.Seal.mark(FILE, SECRET), sealMark(FILE, SECRET));
    assert.equal(cleanSealText(' a\r\nb\rc \n'), 'a\nb\nc');
  });
});

describe("the owner's list of seals", () => {
  const what = { sha256: FILE, name: 'song.mp3' };

  test('has the secret on the disk before anything is sent', () => {
    const at = join(tempDir(), 'seals.json');
    const book = new SealBook(at);
    let saved: any;
    const s = book.make(what, (memo, keep) => {
      keep('ab'.repeat(32));
      saved = JSON.parse(readFileSync(at, 'utf8'))[0];
      assert.equal(memo, sealMemo(sealMark(FILE, saved.secret)));
    });
    assert.equal(saved.secret, s.secret);
    assert.deepEqual(new SealBook(at).seals, [s]);
  });

  test('forgets one that could not be sent, and keeps the rest', () => {
    const at = join(tempDir(), 'seals.json');
    const book = new SealBook(at);
    book.make(what, (_m, keep) => keep('ab'.repeat(32)));
    assert.throws(() => book.make(what, () => { throw new Error('locked'); }), /locked/);
    assert.throws(() => book.make(what, (_m, keep) => { keep('cd'.repeat(32)); throw new Error('no coins'); }), /no coins/);
    assert.deepEqual(new SealBook(at).seals.map((s) => s.txid), ['ab'.repeat(32)]);
  });

  test('is never replaced while it cannot be read, and is back as soon as it can', () => {
    const at = join(tempDir(), 'seals.json');
    for (const id of ['ab', 'cd']) new SealBook(at).make(what, (_m, keep) => keep(id.repeat(32)));
    const good = readFileSync(at);
    rmSync(at);
    mkdirSync(at); // reading it fails, but it is there: like a file another program holds
    const book = new SealBook(at);
    assert.deepEqual([book.seals.length, /can't be read/.test(book.problem!)], [0, true]);
    assert.throws(() => book.make(what, () => assert.fail('must not pay')), /can't be read/);
    assert.throws(() => book.remove('ab'.repeat(32)), /can't be read/);
    rmdirSync(at);
    writeFileSync(at, good);
    assert.deepEqual([book.seals.length, book.problem], [2, null]);
  });

  test('keeps a damaged file for rescue, and names whole', () => {
    const dir = tempDir(), at = join(dir, 'seals.json');
    for (const id of ['ab', 'cd']) new SealBook(at).make(what, (_m, keep) => keep(id.repeat(32)));
    writeFileSync(at, 'broken');
    const book = new SealBook(at);
    assert.deepEqual([book.seals.length, /backup/.test(book.problem!)], [1, true]);
    book.make(what, (_m, keep) => keep('ef'.repeat(32)));
    book.make(what, (_m, keep) => keep('01'.repeat(32)));
    assert.deepEqual(new SealBook(at).seals.map((s) => s.txid.slice(0, 2)), ['ab', 'ef', '01']);
    assert.ok(readdirSync(dir).some((f) => f.startsWith('seals.json.damaged-') && readFileSync(join(dir, f), 'utf8') === 'broken'));
    const long = 'Contract between Anna Example and Bob Sample for the house at 12 High Street signed.pdf';
    assert.equal(sealName(long), long);
    const cut = sealName('x'.repeat(300) + ' signed.pdf');
    assert.ok([...cut].length === 200 && cut.includes('…') && cut.endsWith(' signed.pdf'));
    assert.equal(sealName('\u202e\n '), 'File');
  });

  test('comes back from its backup when the file is damaged', () => {
    const at = join(tempDir(), 'seals.json');
    const book = new SealBook(at);
    for (const id of ['ab', 'cd']) book.make(what, (_m, keep) => keep(id.repeat(32)));
    writeFileSync(at, '\0'.repeat(200));
    assert.equal(new SealBook(at).seals.length, 1, 'all but the newest');
  });

  test('locks with the wallet password, hides the list until unlock, and follows a new password', () => {
    const at = join(tempDir(), 'seals.json');
    let locked = false, key = randomBytes(32);
    const access = { locked: () => locked, key: () => key };
    const book = new SealBook(at, access);
    const s = book.make(what, (_m, keep) => keep('ab'.repeat(32)));
    const lockedText = readFileSync(at, 'utf8');
    assert.equal(lockedText.includes(s.secret), false);
    assert.equal(typeof JSON.parse(lockedText).lock.data, 'string');
    locked = true;
    book.sync();
    assert.deepEqual([book.seals.length, /unlock/.test(book.problem!)], [0, true]);
    assert.throws(() => book.make(what, () => assert.fail('must not pay')), /unlock/);
    locked = false;
    book.sync();
    assert.equal(book.seals[0].secret, s.secret);
    key = randomBytes(32);
    book.sync();
    assert.equal(readFileSync(at, 'utf8').includes(s.secret), false);
    assert.equal(new SealBook(at, access).seals[0].secret, s.secret);
    const other = new SealBook(at, { locked: () => false, key: () => randomBytes(32) });
    assert.equal(other.seals.length, 0);
    assert.match(other.problem ?? '', /could not be opened/);
    assert.equal(readFileSync(at, 'utf8').includes('"lock"'), true);
  });

  test('encrypts a plain list once a password is on, and does not leave a plain backup', () => {
    const at = join(tempDir(), 'seals.json');
    const plain = new SealBook(at);
    const s = plain.make(what, (_m, keep) => keep('ab'.repeat(32)));
    assert.equal(JSON.parse(readFileSync(at, 'utf8'))[0].secret, s.secret);
    const key = randomBytes(32);
    const locked = new SealBook(at, { locked: () => false, key: () => key });
    locked.sync();
    assert.equal(readFileSync(at, 'utf8').includes(s.secret), false);
    if (existsSync(at + '.bak')) assert.equal(readFileSync(at + '.bak', 'utf8').includes(s.secret), false);
    assert.equal(locked.seals[0].secret, s.secret);
  });

  test('writes the list back in the clear when the password is removed', () => {
    const at = join(tempDir(), 'seals.json');
    let key: Buffer | null = randomBytes(32);
    const book = new SealBook(at, { locked: () => false, key: () => key });
    const s = book.make(what, (_m, keep) => keep('ab'.repeat(32)));
    key = null;
    book.sync();
    assert.equal(JSON.parse(readFileSync(at, 'utf8'))[0].secret, s.secret);
    assert.equal(new SealBook(at).seals[0].secret, s.secret);
  });
});

describe('through the programs', () => {
  async function freePort(): Promise<number> {
    const s = createServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const { port } = s.address() as AddressInfo;
    await new Promise((r) => s.close(r));
    return port;
  }
  async function start(script: string, port: number, path: string, args: string[]) {
    programs.push(spawn(process.execPath, ['--no-warnings', file(script), '--port', String(port), ...args], { stdio: 'ignore' }));
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}${path}`)).ok) return; } catch { /* starting */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`${script} did not start`);
  }

  test('a dashboard seals and checks, and a public node confirms it', async () => {
    const dir = tempDir(), pub = tempDir();
    const main = new Wallet(join(dir, 'wallet.json')).main;
    grow(new Chain(dir), main.address, 3);
    const [port, p2p, phone, pubPort] = [await freePort(), await freePort(), await freePort(), await freePort()];
    await start('src/server.ts', port, '/api/info', ['--p2p-port', String(p2p), '--phone-port', String(phone), '--solo', '--data', dir]);
    const call = async (path: string, body?: unknown, at = port) => {
      const r = await fetch(`http://127.0.0.1:${at}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() as any };
    };
    const made = await call('/api/seals', { sha256: FILE, name: 'my\u202e song.mp3' });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const said = await call('/api/seals', { text: ' It will snow.\r\n' });
    assert.equal(said.status, 200);
    for (const bad of [{}, { sha256: 'x' }, { text: '  ' }, { text: 'x'.repeat(2001) }, { sha256: [FILE.slice(1)] }]) assert.equal((await call('/api/seals', bad)).status, 400, JSON.stringify(bad).slice(0, 40));

    assert.equal(JSON.parse(readFileSync(join(dir, 'waiting.json'), 'utf8')).length, 2, 'on the disk already');
    assert.equal((await call('/api/seals/remove', { txid: made.body.txid })).status, 400);
    const { seals } = (await call('/api/seals')).body;
    assert.deepEqual(seals.map((s: any) => [s.name, s.text, s.waiting, s.height, s.code]), [['Message', 'It will snow.', true, null, said.body.code], ['my song.mp3', undefined, true, null, made.body.code]]);
    const check = async (code: string, sha256: string) => (await call('/api/seals/check', { code, sha256 }));
    assert.equal((await check(made.body.code, FILE)).body.matches, true);
    assert.equal((await check(made.body.code, textFingerprint('other'))).body.matches, false);
    assert.equal((await check(said.body.code, textFingerprint('It will snow.'))).body.matches, true);
    assert.equal((await check(sealCode('0'.repeat(64), SECRET), FILE)).status, 404);
    assert.equal((await check('nonsense', FILE)).status, 400);
    assert.equal((await fetch(`http://127.0.0.1:${port}/seal.js`)).status, 200);

    // What the public node has: the same chain, with both seals in a block.
    const c = new Chain(pub), src = new Chain(dir);
    for (const b of src.blocks.slice(1)) assert.equal(add(c, b), null);
    const pending = (await call('/api/mempool')).body.map((t: any) => t.txid);
    const tx = JSON.parse(readFileSync(join(dir, 'seals.json'), 'utf8')).map((s: any, i: number) =>
      pay({ kp: main, addr: main.address }, main.address, 1, i, { memo: sealMemo(sealMark(s.sha256, s.secret)) }));
    assert.deepEqual(tx.map(txId).sort(), pending.sort());
    assert.equal(add(c, makeBlock(c, main.address, tx)), null);
    await start('src/public-node.ts', pubPort, '/', ['--data', pub, '--host', '127.0.0.1']);
    const code = parseSealCode(made.body.code)!;
    const s = await call('/seal?id=' + code.txid, undefined, pubPort);
    assert.deepEqual([s.status, s.body.height, s.body.by, s.body.mark], [200, 4, main.address, browser.Seal.mark(FILE, code.secret)]);
    assert.equal((await call('/seal?id=__proto__', undefined, pubPort)).status, 404);
    const page = await fetch(`http://127.0.0.1:${pubPort}/check`);
    assert.match(page.headers.get('content-security-policy')!, /default-src 'none'; script-src 'self';/);
    assert.match(page.headers.get('content-security-policy')!, /img-src 'self'/);
    const html = await page.text();
    assert.match(html, /Check a Groat seal/);
    assert.match(html, /favicon-32\.png/);
    for (const f of ['/check.js', '/seal.js']) assert.match((await fetch(`http://127.0.0.1:${pubPort}${f}`)).headers.get('content-type')!, /javascript/);
    assert.match((await fetch(`http://127.0.0.1:${pubPort}/favicon-32.png`)).headers.get('content-type')!, /image\/png/);
  });

  test('a wallet password hides seal codes until unlock, and locks seals.json', async () => {
    const dir = tempDir();
    const main = new Wallet(join(dir, 'wallet.json')).main;
    grow(new Chain(dir), main.address, 3);
    const [port, p2p, phone] = [await freePort(), await freePort(), await freePort()];
    await start('src/server.ts', port, '/api/info', ['--p2p-port', String(p2p), '--phone-port', String(phone), '--solo', '--data', dir]);
    const call = async (path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() as any };
    };
    const made = await call('/api/seals', { text: 'keep this quiet' });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const { words } = (await call('/api/backup/phrase', {})).body;
    assert.equal((await call('/api/backup/confirm', { answers: { 1: words[1], 2: words[2], 3: words[3] } })).status, 200);
    assert.equal((await call('/api/backup/password', { next: 'correct horse battery' })).status, 200);
    const lockedFile = readFileSync(join(dir, 'seals.json'), 'utf8');
    assert.equal(lockedFile.includes(made.body.code.split('.')[1]), false);
    assert.equal(typeof JSON.parse(lockedFile).lock.data, 'string');
    assert.equal((await call('/api/backup/lock', {})).status, 200);
    const hidden = await call('/api/seals');
    assert.deepEqual([hidden.status, hidden.body.seals, /unlock/.test(hidden.body.problem)], [200, [], true]);
    assert.equal((await call('/api/backup/unlock', { password: 'wrong password!!' })).status, 400);
    assert.equal(readFileSync(join(dir, 'seals.json'), 'utf8'), lockedFile);
    assert.equal((await call('/api/backup/unlock', { password: 'correct horse battery' })).status, 200);
    assert.equal((await call('/api/backup/phrase', {})).status, 403);
    const shown = await call('/api/seals');
    assert.equal(shown.body.seals[0].code, made.body.code);
    assert.equal((await call('/api/backup/password', { next: '', current: 'correct horse battery' })).status, 200);
    assert.equal(JSON.parse(readFileSync(join(dir, 'seals.json'), 'utf8'))[0].secret, made.body.code.split('.')[1]);
  });
});
