// Problems found by the December 2026 audit: each of these failed before it was fixed.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { connect, createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BURN_ADDRESS } from '../src/crypto.ts';
import { P2P } from '../src/p2p.ts';
import { claimMemo, NAME_PRICE, NameIndex } from '../src/social.ts';
import { Wallet } from '../src/wallet.ts';
import { Chain } from '../src/chain.ts';
import { PortMapper } from '../src/upnp.ts';
import { Pool } from '../src/pool.ts';
import { recentSales } from '../src/sales.ts';
import { meetsTarget, powHashBytes, serializeHeader } from '../src/block.ts';
import { Follower } from '../src/follow.ts';
import { add, cleanupAll, grow, makeBlock, mustEnd, pay, tempChain, tempDir, who } from './helpers.ts';

const nodes: ChildProcess[] = [];
const servers: { close(): void; closeAllConnections(): void }[] = [];
after(async () => {
  mustEnd(() => nodes.filter((n) => n.exitCode === null && n.signalCode === null).map((n) => `node ${n.pid}`));
  for (const s of servers) { s.close(); s.closeAllConnections(); } // a node waiting for the next block holds its connection
  await Promise.all(nodes.map((n) => n.exitCode !== null || n.signalCode !== null ? null : new Promise((r) => { n.once('exit', r); n.kill(); })));
  cleanupAll();
});
const read = (f: string) => readFileSync(fileURLToPath(new URL(`../${f}`, import.meta.url)), 'utf8');
const now = () => Math.floor(Date.now() / 1000);

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}
async function startNode(dir: string) {
  const [port, p2p, phone] = [await freePort(), await freePort(), await freePort()];
  const node = spawn(process.execPath, ['--no-warnings', fileURLToPath(new URL('../src/server.ts', import.meta.url)), '--port', String(port), '--p2p-port', String(p2p), '--phone-port', String(phone), '--solo', '--data', dir], { stdio: 'ignore' });
  nodes.push(node);
  const call = async (path: string, body?: unknown, at = port) => {
    const r = await fetch(`http://127.0.0.1:${at}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  for (let i = 0; i < 100; i++) {
    try { if ((await call('/api/info')).status === 200) return { call, p2p, phone }; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the node did not start');
}

describe('restoring wallets', () => {
  const never = () => false; // the chain hasn't downloaded yet, so every address looks unused
  const fresh = () => new Wallet(join(tempDir(), 'wallet.json'));

  test('a second restore never removes the first, even after a restart', () => {
    const [a, b, c] = [fresh(), fresh(), fresh()];
    const file = join(tempDir(), 'wallet.json');
    const w = new Wallet(file);
    const own = w.main.address;
    assert.equal(w.restorePhrase(a.phraseWords().join(' '), never).replaced, true, 'an untouched wallet takes the first phrase as its own');
    assert.equal(w.get(own), undefined);
    const again = new Wallet(file);
    assert.equal(again.restorePhrase(b.phraseWords().join(' '), never).replaced, false);
    again.importBackup(c.exportBackup(''), '', never);
    for (const x of [a, b, c]) assert.ok(again.get(x.main.address));
    assert.equal(again.main.address, a.main.address);
  });

  test('a restored backup whose words were never confirmed is kept too', () => {
    const [a, b] = [fresh(), fresh()];
    const w = fresh();
    w.importBackup(a.exportBackup(''), '', never);
    assert.equal(w.phraseConfirmed, undefined);
    assert.equal(w.restorePhrase(b.phraseWords().join(' '), never).replaced, false);
    assert.ok(w.get(a.main.address) && w.get(b.main.address));
  });

  test('coins past a long run of unused addresses are found once the chain is there', () => {
    const a = fresh();
    for (let i = 0; i < 40; i++) a.create('');
    const used = new Set([a.main.address, a.keys.at(-1)!.address]);
    const w = fresh();
    w.restorePhrase(a.phraseWords().join(' '), never);
    w.rescan((x) => used.has(x));
    assert.ok(w.get(a.keys.at(-1)!.address));
  });
});

test('the phone wallet never reads a comma as nothing', () => {
  const src = /function parseAmount\(s\) \{[\s\S]*?\n\}/.exec(read('public/pocket/app.js'))![0];
  const parseAmount = new Function(`${src}; return parseAmount;`)();
  for (const t of ['1,234', '1,234.5', '1,2,3', ',5', '12,345,678']) assert.equal(parseAmount(t), null, t);
  for (const [t, u] of [['0,5', 50_000_000], ['1,5', 150_000_000], ['0,125', 12_500_000], ['1,2340', 123_400_000]] as const) assert.equal(parseAmount(t), u, t);
  assert.equal(parseAmount('0.5'), 50_000_000);
  assert.equal(parseAmount(' 1234.5 '), 123_450_000_000);
});

test('a second click while a payment is being sent does nothing', async () => {
  const src = /async function once\(form, pay\) \{[\s\S]*?\n\}/.exec(read('public/index.html'))![0];
  const once = new Function(`${src}; return once;`)();
  const button = { disabled: false };
  const form = { dataset: {} as Record<string, string>, querySelector: () => button };
  let sent = 0;
  let answer!: () => void;
  const pay1 = () => { sent++; return new Promise<void>((r) => { answer = r; }); };
  const first = once(form, pay1);
  await once(form, pay1);
  assert.deepEqual([sent, button.disabled], [1, true]);
  answer();
  await first;
  assert.equal(button.disabled, false);
  await assert.rejects(once(form, async () => { sent++; throw new Error('no'); }));
  assert.deepEqual([sent, button.disabled], [2, false], 'usable again after an error');
  for (const f of ['sendForm', 'claimForm']) assert.match(read('public/index.html'), new RegExp(`\\$\\('${f}'\\)\\.addEventListener\\('submit', \\(e\\) => \\{ e\\.preventDefault\\(\\); return once\\(`));
});

test('a payment the node dropped can be sent again', async () => {
  const c = tempChain();
  const [b, x, m] = [who(), who(), who()];
  add(c, makeBlock(c, b.addr));
  const p2p = new P2P(c, { port: 0, host: '127.0.0.1', dataDir: tempDir(), seeds: [] });
  const srv = httpServer((req, res) => (p2p as any).handle(req, res));
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address() as AddressInfo;
  const post = async (tx: unknown) => await (await fetch(`http://127.0.0.1:${port}/p2p/tx`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tx }) })).json() as any;
  const tx = pay(b, x.addr, 1000, 0);
  assert.equal((await post(tx)).status, 'accepted');
  assert.equal((await post(tx)).status, 'known', 'still waiting');
  c.mempool.clear(); // as when a competing block takes its coins
  assert.equal((await post(tx)).status, 'accepted');
  assert.equal(c.mempool.size, 1);
  add(c, makeBlock(c, m.addr, [tx]));
  c.mempool.clear();
  assert.equal((await post(tx)).status, 'known', 'already in a block');
});

test('one payment never settles two sales', async () => {
  const dir = tempDir();
  const shop = new Wallet(join(dir, 'wallet.json')).main.address;
  const customer = who();
  const c = tempChain(dir);
  add(c, makeBlock(c, customer.addr, [], { time: now() - 20 }));
  add(c, makeBlock(c, customer.addr, [pay(customer, shop, 1_000_000, 0)], { time: now() - 5 })); // an earlier sale
  const { call, p2p } = await startNode(dir);
  const ask = async () => (await call('/api/shop/request', { amount: '0.01' })).body;
  const status = async (r: any) => (await call(`/api/shop/watch?ref=${r.ref}&amount=${r.amount}&since=${r.since}`)).body.status;
  const one = await ask();
  assert.equal(await status(one), 'waiting', 'the earlier sale is not this one');
  const sent = await call('/p2p/tx', { tx: pay(customer, shop, 1_000_000, 1) }, p2p);
  assert.equal(sent.body.status, 'accepted');
  const two = await ask();
  assert.equal(await status(one), 'arriving');
  assert.equal(await status(two), 'waiting');
  assert.equal(await status(one), 'arriving', 'and it stays matched');
});

test('an old payment that arrives while the shop catches up does not settle a new sale', async () => {
  const dir = tempDir(), other = tempDir();
  const shop = new Wallet(join(dir, 'wallet.json')).main.address;
  const customer = who();
  const [c, ahead] = [tempChain(dir), tempChain(other)];
  const both = (b: any) => { assert.equal(add(c, b), null); assert.equal(add(ahead, b), null); };
  both(makeBlock(c, customer.addr, [], { time: now() - 900 }));
  const { call, p2p } = await startNode(dir);
  const r = (await call('/api/shop/request', { amount: '0.01' })).body;
  const old = pay(customer, shop, 1_000_000, 0);
  const b = makeBlock(ahead, customer.addr, [old], { time: now() - 600 });
  while (!meetsTarget(powHashBytes(serializeHeader(b.header)).toString('hex'), b.header.bits)) b.header.nonce++;
  assert.equal((await call('/p2p/block', { block: b }, p2p)).status, 200);
  assert.equal((await call('/api/info')).body.height, 2);
  assert.equal((await call(`/api/shop/watch?ref=${r.ref}&amount=${r.amount}&since=${r.since}`)).body.status, 'waiting');
});

test('waiting payments survive a restart, even one whose block was lost in the power cut', async () => {
  const dir = tempDir(), dir2 = tempDir();
  const rich = who(), to = who().addr;
  const [c, c2] = [tempChain(dir), tempChain(dir2)];
  add(c2, (add(c, makeBlock(c, rich.addr)), c.tip));
  const [first, second] = [pay(rich, to, 1000, 0), pay(rich, to, 1000, 1)];
  writeFileSync(join(dir, 'waiting.json'), JSON.stringify([first, second]));
  writeFileSync(join(dir2, 'waiting.json'), JSON.stringify([second, { junk: 1 }, null])); // the block with `first` is gone
  const [a, b] = await Promise.all([startNode(dir), startNode(dir2)]);
  assert.equal((await a.call('/api/mempool')).body.length, 2);
  assert.equal((await b.call('/api/mempool')).body.length, 0);
  const block = makeBlock(c2, who().addr, [first]);
  while (!meetsTarget(powHashBytes(serializeHeader(block.header)).toString('hex'), block.header.bits)) block.header.nonce++;
  assert.equal((await b.call('/p2p/block', { block }, b.p2p)).status, 200);
  for (let i = 0; i < 60 && (await b.call('/api/mempool')).body.length < 1; i++) await new Promise((r) => setTimeout(r, 250));
  assert.equal((await b.call('/api/mempool')).body.length, 1);
});

test('a big backup restores on the PC, while the phone port keeps its small limit', async () => {
  const big = new Wallet(join(tempDir(), 'wallet.json')).exportBackup('') as any;
  big.padding = 'x'.repeat(1_200_000);
  const { call, phone } = await startNode(tempDir());
  const main = (await call('/api/backup')).body.mainAddress;
  assert.equal((await call('/api/backup/restore', { file: big })).status, 409);
  assert.equal((await call('/api/backup/restore', { file: big, replace: main })).status, 200);
  assert.equal((await call('/api/wallet/new', { label: 'x'.repeat(1_200_000) })).status, 413);
  assert.equal(await call('/api/backup/restore', { file: big }, phone).then((r) => r.status, () => 413), 413);
});

test('a phone password with nothing to compare lets nobody in', async () => {
  for (const bad of ['пароль-дома', '!!!!!!!!']) {
    const dir = tempDir();
    writeFileSync(join(dir, 'phone-password.txt'), bad);
    const { call, phone } = await startNode(dir);
    assert.equal((await call('/login', { password: '' }, phone)).status, 401);
    assert.match(readFileSync(join(dir, 'phone-password.txt'), 'utf8'), /^[a-z0-9]{4}(-[a-z0-9]{4}){2}\n$/);
  }
  const dir = tempDir();
  writeFileSync(join(dir, 'phone-password.txt'), 'abcd-efgh-jkmn');
  const { call, phone } = await startNode(dir);
  assert.equal((await call('/login', { password: 'abcd-efgh-jkmn' }, phone)).status, 200);
});

test('a till on a PC whose clock runs fast still sees the payment', async () => {
  const dir = tempDir();
  const shop = new Wallet(join(dir, 'wallet.json')).main.address;
  const customer = who();
  const c = tempChain(dir);
  // The newest block is an hour old by this PC's clock, as if that clock were an hour fast.
  add(c, makeBlock(c, customer.addr, [], { time: now() - 3600 }));
  const { call, p2p } = await startNode(dir);
  const r = (await call('/api/shop/request', { amount: '0.01' })).body;
  const tx = pay(customer, shop, 1_000_000, 0, { memo: r.memo });
  await call('/p2p/tx', { tx }, p2p);
  assert.equal((await call('/api/mining/template?address=' + shop)).body.txCount, 2);
  const watch = `/api/shop/watch?ref=${r.ref}&amount=${r.amount}&since=${r.since}`;
  assert.equal((await call(watch)).body.status, 'arriving');
});

test('a shop that mines still sees all of today\'s sales', () => {
  const [shop, customer] = [who().addr, who()];
  const c = new Chain(tempDir(), { checkpoints: [] });
  add(c, makeBlock(c, customer.addr));
  add(c, makeBlock(c, customer.addr, [pay(customer, shop, 1_000_000, 0)]));
  grow(c, shop, 5_100, 1);
  const r = recentSales(c, shop, 0);
  assert.deepEqual([r.count, r.total, r.newest.length], [1, 1_000_000, 1]);
});

describe('the chain file', () => {
  /** A 53-block chain in `dir` and a heavier branch that splits from it after block 50. */
  function forked(dir: string) {
    const c = tempChain(dir), other = tempChain();
    for (const b of grow(c, who().addr, 50)) assert.equal(add(other, b), null);
    grow(c, who().addr, 3);
    return { c, branch: grow(other, who().addr, 6), other };
  }

  test('one that is briefly locked during a switch loses nothing', () => {
    const dir = tempDir();
    const { c, branch } = forked(dir);
    const real = (c as any).truncateFile.bind(c);
    let locked = 1;
    (c as any).truncateFile = (n: number) => { if (locked-- > 0) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); real(n); };
    const [tip, supply] = [c.tip.hash, c.supply];
    assert.equal(c.tryReorg(branch, true).later, true);
    assert.deepEqual([c.height, c.tip.hash, c.supply], [53, tip, supply], 'nothing changed');
    assert.equal(c.tryReorg(branch, true).error, undefined);
    grow(c, who().addr, 10);
    const again = tempChain(dir);
    assert.equal(again.tip.hash, c.tip.hash);
    assert.ok(!readdirSync(dir).some((f) => /damaged/.test(f)));
  });

  test('old undo records are let go of, and a switch as deep as allowed still works exactly', () => {
    const c = new Chain(tempDir(), { checkpoints: [], maxReorgDepth: 20 });
    const other = new Chain(tempDir(), { checkpoints: [], maxReorgDepth: 20 });
    for (const b of grow(c, who().addr, 100)) assert.equal(add(other, b), null);
    grow(c, who().addr, 20);
    const kept = (c as any).undo.filter(Boolean).length;
    assert.ok(kept <= 21, `${kept} kept`);
    assert.equal(c.reorgRefusal(c.height - 20), null);
    (c as any).undoFrom += 5; // as after a switch to a shorter branch
    assert.equal(c.reorgRefusal(c.height - 20)?.invalid, false, 'refused before anything is touched');
    (c as any).undoFrom -= 5;
    const branch = grow(other, who().addr, 60); // longer than the limit: every record is needed until it has all been checked
    const before = [c.tip.hash, c.supply, JSON.stringify([...c.accounts].sort())];
    const bad = structuredClone(branch);
    bad[59].txs[0].amount += 1;
    assert.equal(c.tryReorg(bad, true).invalid, true);
    assert.deepEqual([c.tip.hash, c.supply, JSON.stringify([...c.accounts].sort())], before, 'put back exactly');
    assert.equal(c.tryReorg(branch, true).disconnected, 20);
    assert.equal(JSON.stringify([...c.accounts].sort()), JSON.stringify([...other.accounts].sort()));
  });
});

describe('the pool', () => {
  const pool = (c: Chain, file: string, paid: string[]) => new Pool({
    chain: c, file, address: () => who().addr, pay: (to: string) => { paid.push(to); return 'ab'.repeat(32); },
  } as any);

  test('pays nobody while it cannot write down who was paid', () => {
    const dir = tempDir(), file = join(dir, 'pool.json');
    const paid: string[] = [];
    const p = pool(tempChain(), file, paid);
    (p as any).state.owed[who().addr] = 100_000_000;
    mkdirSync(`${file}.tmp`); // nothing can be saved
    (p as any).payOut(Date.now());
    assert.equal(paid.length, 0);
    rmSync(`${file}.tmp`, { recursive: true });
    (p as any).payOut(Date.now() + 21_000); // it tries again after 20 seconds
    assert.equal(paid.length, 1);
    assert.ok(existsSync(file));
  });

  test('counts new work after the clock was put back', () => {
    const p = pool(tempChain(), join(tempDir(), 'pool.json'), []);
    const [a, b] = [who().addr, who().addr];
    p.credit(a, 100, Date.now() + 7_200_000);
    p.credit(b, 100);
    assert.equal(p.shares().get(b), 1);
  });
});

test('a clock that is minutes wrong is noticed; a second or two is not', () => {
  const p2p = new P2P(tempChain(), { port: 0, host: '127.0.0.1', dataDir: tempDir(), seeds: [] });
  const seen = (...clocks: number[]) => {
    p2p.peers.clear();
    clocks.forEach((clock, i) => p2p.peers.set(`p${i}`, { address: `p${i}`, lastSeen: Date.now(), clock } as any));
    return p2p.clockAhead();
  };
  assert.equal(seen(), 0);
  assert.equal(seen(-2, 3), 0);
  assert.equal(seen(-300), 300, 'ours is fast');
  assert.equal(seen(300, 299, 0), -299, 'ours is slow');
  assert.equal(seen(0, 1, 9000), 0, 'one odd peer proves nothing');
});

describe('nodes are not set against each other', () => {
  /** A node answering over HTTP, with its peers list and what it blames people for. */
  async function node(c: Chain) {
    const p2p = new P2P(c, { port: 0, host: '127.0.0.1', dataDir: tempDir(), seeds: [] });
    const blamed: number[] = [];
    (p2p.bans as any).punish = (_ip: string, n: number) => { if (n) blamed.push(n); return false; };
    let open = 0, most = 0;
    const srv = httpServer((req, res) => { most = Math.max(most, ++open); res.once('close', () => open--); (p2p as any).answer(req, res); });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    return { p2p, blamed, address: `127.0.0.1:${(srv.address() as AddressInfo).port}`, most: () => most };
  }
  /** Two nodes on the same chain; the first relays to the second. */
  async function pair() {
    const rich = who();
    const [ca, cb] = [tempChain(), tempChain()];
    add(cb, (add(ca, makeBlock(ca, rich.addr)), ca.tip));
    const [a, b] = [await node(ca), await node(cb)];
    Object.defineProperty(a.p2p, 'enabled', { value: true });
    a.p2p.addPeer(b.address, { source: 'manual' });
    return { a, b, ca, cb, rich, peer: a.p2p.peers.get(b.address)! };
  }

  test('a burst of payments is passed on a few at a time, and all arrive', async () => {
    const { a, b, ca, cb, rich, peer } = await pair();
    const txs = Array.from({ length: 20 }, (_, i) => pay(rich, who().addr, 1000, i));
    for (const tx of txs) { assert.ok('txid' in ca.submitTx(tx)); a.p2p.broadcastTx(tx); }
    for (let i = 0; i < 100 && cb.mempool.size < 20; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(cb.mempool.size, 20);
    assert.ok(b.most() <= 1, `${b.most()} at once`);
    assert.equal(peer.failures, 0);
  });

  test('payments made while a peer was away reach it when it comes back', async () => {
    const { a, ca, cb, rich, peer } = await pair();
    const txs = [0, 1, 2].map((i) => pay(rich, who().addr, 1000, i));
    for (const tx of txs) assert.ok('txid' in ca.submitTx(tx)); // nobody was told: the peer was off
    const arrive = async () => { for (let i = 0; i < 100 && cb.mempool.size < 3; i++) await new Promise((r) => setTimeout(r, 50)); return cb.mempool.size; };
    await (a.p2p as any).tick();
    assert.equal(await arrive(), 3);
    await new Promise((r) => setTimeout(r, 300)); // let the first round finish
    cb.mempool.clear(); // it restarted
    peer.failures = 1;
    (a.p2p as any).bans.isBanned = () => false;
    (cb as any).pruneMempool?.();
    await (a.p2p as any).tick();
    assert.equal(await arrive(), 3);
  });

  test('an upload cut off half-way is not blamed on its sender, and a failed disk read does not stop the node', async () => {
    const { b, cb } = await pair();
    await new Promise<void>((done) => {
      const [host, port] = b.address.split(':');
      const s = connect(Number(port), host, () => {
        s.write('POST /p2p/block HTTP/1.1\r\nhost: x\r\ncontent-length: 5000\r\n\r\n{"block":');
        setTimeout(() => { s.destroy(); setTimeout(done, 200); }, 100);
      });
    });
    assert.deepEqual(b.blamed, []);
    const real = cb.blocks[1];
    cb.blocks[1] = Object.defineProperty({ ...real }, 'txs', { enumerable: true, get() { throw new Error('file is locked'); } }) as any;
    const r = await fetch(`http://${b.address}/p2p/blocks?from=1`);
    assert.equal(r.status, 500);
    cb.blocks[1] = real;
    assert.equal((await fetch(`http://${b.address}/p2p/status`)).status, 200);
  });

  test('waiting payments are not pressed on a peer that is still catching up', async () => {
    const { a, b, ca, rich } = await pair();
    grow(ca, who().addr, 10);
    for (let i = 0; i < 24; i++) assert.ok('txid' in ca.submitTx(pay(rich, who().addr, 1000, i)));
    let told = 0;
    const real = (a.p2p as any).request.bind(a.p2p);
    (a.p2p as any).request = (at: string, path: string, body: unknown) => { if (path === '/p2p/tx') told++; return real(at, path, body); };
    await (a.p2p as any).tick();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(told, 0);
    assert.deepEqual(b.blamed, []);
  });

  test('payments that clash cost neither side anything', async () => {
    const { a, b, ca, cb, rich, peer } = await pair();
    for (let i = 0; i < 8; i++) {
      ca.submitTx(pay(rich, who().addr, 1000, i));
      cb.submitTx(pay(rich, who().addr, 2000, i));
    }
    for (const tx of ca.mempool.values()) a.p2p.broadcastTx(tx);
    await new Promise((r) => setTimeout(r, 800));
    assert.deepEqual([b.blamed, peer.failures], [[], 0]);
  });

  test('a web page cannot get its visitor banned, or send blocks', async () => {
    const { b } = await pair();
    const send = (path: string, headers = {}) => fetch(`http://${b.address}${path}`, { method: 'POST', headers, body: '{}' }).then((r) => r.status);
    assert.equal(await send('/p2p/tx', { origin: 'https://example.com' }), 400);
    assert.equal(await send('/p2p/block', { origin: 'https://example.com' }), 403);
    const allows = async (path: string) => (await fetch(`http://${b.address}${path}`, { headers: { origin: 'https://example.com' } })).headers.get('access-control-allow-origin');
    assert.equal(await allows('/p2p/peers'), null, 'nor can it read who we are connected to');
    assert.equal(await allows('/p2p/tx'), '*');
    assert.deepEqual(b.blamed, []);
    assert.equal(await send('/p2p/tx'), 400);
    assert.deepEqual(b.blamed, [50], 'a node that sends junk still pays for it');
  });
});

test('after a fork, names go back only as far as they must, and end up the same as from scratch', () => {
  const [ann, bob] = [who(), who()];
  const [c, other] = [new Chain(tempDir(), { checkpoints: [] }), new Chain(tempDir(), { checkpoints: [] })];
  const both = (b: any) => { assert.equal(add(c, b), null); assert.equal(add(other, b), null); };
  for (const p of [ann, ann, ann, ann, ann, bob, bob, bob]) both(makeBlock(c, p.addr));
  both(makeBlock(c, ann.addr, [pay(ann, BURN_ADDRESS, NAME_PRICE, 0, { memo: claimMemo('ann', '🙂') })]));
  for (const b of grow(c, who().addr, 1200)) assert.equal(add(other, b), null);
  add(c, makeBlock(c, bob.addr, [pay(bob, BURN_ADDRESS, NAME_PRICE, 0, { memo: claimMemo('bob', '🙂') })]));
  const names = new NameIndex(c);
  assert.deepEqual(names.all().map((n) => n.name), ['ann', 'bob']);
  let read = 0;
  const apply = (names as any).apply.bind(names);
  (names as any).apply = (b: any) => { read = Math.max(read, c.height - b.height); apply(b); };
  assert.equal(add(other, makeBlock(other, ann.addr, [pay(ann, BURN_ADDRESS, NAME_PRICE, 1, { memo: claimMemo('anna', '🙂') })])), null);
  const branch = [other.tip, ...grow(other, who().addr, 2)];
  assert.equal(c.tryReorg(branch, true).disconnected, 1);
  assert.deepEqual(names.all().map((n) => n.name), ['anna']);
  assert.ok(read < 500, `went back ${read} blocks`);
  assert.deepEqual(names.all(), new NameIndex(c).all());
});

test('going back after a fork needs only a handful of saved copies, and is right at any depth', () => {
  const chain = { blocks: [] as { hash: string; n: number }[], txCountAt: () => 2 };
  const grow = (to: number, side: string) => { while (chain.blocks.length < to) chain.blocks.push({ hash: `${side}${chain.blocks.length}`, n: chain.blocks.length * (side === 'a' ? 1 : 7) }); };
  let state = { sum: 0 }, applied = 0;
  const f = new Follower<{ sum: number }>(chain as any, { fresh: () => ({ sum: 0 }), get: () => state, set: (s) => { state = s; }, apply: (b: any) => { state.sum += b.n; applied++; } });
  let side = 'a';
  for (const back of [0, 1, 700, 3_000, 9_000, 17_000, 400]) {
    grow(30_000, side); f.sync();
    chain.blocks.length -= back;
    side = side === 'a' ? 'b' : 'a';
    grow(30_000 + 10, side);
    applied = 0; f.sync();
    assert.equal(state.sum, chain.blocks.reduce((s, b) => s + b.n, 0), `after going back ${back}`);
    if (back) assert.ok(applied <= back + 10_011, `${applied} read again after going back ${back}`);
    if (back === 1) assert.ok(applied < 1_100, `${applied}`);
    assert.ok((f as any).copies.length <= 9, `${(f as any).copies.length} copies`);
    chain.blocks.length = 30_000; f.sync();
  }
});

test('closing the router port while it is still being opened closes it afterwards', async () => {
  const m = new PortMapper(12345) as any;
  const did: string[] = [];
  m.openNow = async () => { await new Promise((r) => setTimeout(r, 50)); did.push('open'); return {}; };
  m.closeNow = async () => { did.push('close'); return {}; };
  await Promise.all([m.open(), m.close()]);
  assert.deepEqual(did, ['open', 'close']);
});

test('installing never replaces another program\'s folder', () => {
  const dir = tempDir();
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'mine.txt'), 'keep me');
  writeFileSync(join(dir, 'package.json'), '{"name":"something-else"}');
  const home = tempDir();
  const r = spawnSync(process.execPath, ['--no-warnings', fileURLToPath(new URL('../src/install.ts', import.meta.url)), dir], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, GROAT_DATA: join(home, 'data') } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /already has something else/);
  assert.equal(readFileSync(join(dir, 'src', 'mine.txt'), 'utf8'), 'keep me');
});

test('payment requests with a star or a long note in another alphabet still get a QR code', async () => {
  const { call, p2p } = await startNode(tempDir());
  for (const memo of ['2* coffee', '茶'.repeat(80)]) {
    const text = `groat:${who().addr}?${new URLSearchParams({ amount: '50', memo })}`;
    assert.equal((await call(`/wallet/api/qr?d=${encodeURIComponent(text)}`, undefined, p2p)).status, 200, memo);
  }
});
