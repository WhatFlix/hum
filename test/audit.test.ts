// Problems found by the December 2026 audit: each of these failed before it was fixed.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { P2P } from '../src/p2p.ts';
import { Wallet } from '../src/wallet.ts';
import { add, cleanupAll, makeBlock, pay, tempChain, tempDir, who } from './helpers.ts';

const nodes: ChildProcess[] = [];
const servers: { close(): void }[] = [];
after(async () => {
  for (const s of servers) s.close();
  await Promise.all(nodes.map((n) => n.exitCode !== null ? null : new Promise((r) => { n.once('exit', r); n.kill(); })));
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
  for (const t of ['0,5', '1,5', '0,25', '1,234', '1,234.5']) assert.equal(parseAmount(t), null, t);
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

test('a big backup restores on the PC, while the phone port keeps its small limit', async () => {
  const big = new Wallet(join(tempDir(), 'wallet.json')).exportBackup('') as any;
  big.padding = 'x'.repeat(1_200_000);
  const { call, phone } = await startNode(tempDir());
  assert.equal((await call('/api/backup/restore', { file: big })).status, 200);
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
