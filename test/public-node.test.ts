// The always-on public node, and what lets a home PC that nobody can dial work through it: handing blocks over,
// hearing about new ones at once, and fetching payments that are waiting there.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { meetsTarget, powHashBytes, serializeHeader, type Block } from '../src/block.ts';
import { Chain } from '../src/chain.ts';
import { CHAIN_ID } from '../src/config.ts';
import { P2P } from '../src/p2p.ts';
import { add, cleanupAll, grow, makeBlock, pay, tempChain, tempDir, who } from './helpers.ts';

const servers: Server[] = [];
const programs: ChildProcess[] = [];
after(async () => {
  for (const s of servers) { s.close(); s.closeAllConnections(); }
  await Promise.all(programs.map((n) => n.exitCode !== null ? null : new Promise((r) => { n.once('exit', r); n.kill(); })));
  cleanupAll();
});

/** `n` blocks with real proof of work, added to `c`. */
function mine(c: Chain, n: number, miner = who().addr): Block[] {
  const out: Block[] = [];
  for (let i = 0; i < n; i++) {
    const b = makeBlock(c, miner);
    while (!meetsTarget(powHashBytes(serializeHeader(b.header)).toString('hex'), b.header.bits)) b.header.nonce++;
    b.hash = Chain.hashOf(b)!;
    assert.equal(add(c, b), null);
    out.push(b);
  }
  return out;
}
// Real proof of work takes a second or two a block, so it's done once: three blocks, and one that competes with the first.
const owner = who();
const LONG = mine(tempChain(), 3, owner.addr);
const RIVAL = mine(tempChain(), 1);
const chainOf = (...blocks: Block[]) => { const c = tempChain(); for (const b of blocks) assert.equal(add(c, b), null); return c; };

/** A node on `chain` that answers on a real port. */
async function serve(chain: Chain, isPublic = false) {
  const node = new P2P(chain, { host: '127.0.0.1', port: 0, dataDir: tempDir(), seeds: [], isPublic });
  const log: string[] = [];
  node.log = (m) => log.push(m);
  const srv = createServer((req, res) => void (node as any).handle(req, res));
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { node, log, address: `127.0.0.1:${(srv.address() as AddressInfo).port}` };
}
/** A home PC that knows the node at `address`, and that nobody can dial: nothing listens on its port. */
function home(chain: Chain, address: string) {
  const node = new P2P(chain, { host: '127.0.0.1', port: 9, dataDir: tempDir(), seeds: [] });
  const log: string[] = [];
  node.log = (m) => log.push(m);
  const peer = (node as any).peers.get(node.addPeer(address, { source: 'manual' }));
  return { node, peer, log };
}
const nodeHeaders = { 'content-type': 'application/json', 'x-groat-chain': CHAIN_ID, 'x-groat-node': 'test' };
const handBlocks = (address: string, blocks: unknown) => fetch(`http://${address}/p2p/branch`, { method: 'POST', headers: nodeHeaders, body: JSON.stringify({ blocks }) });

describe('a home PC nobody can dial', () => {
  test('hands a new server the whole chain', async () => {
    const a = chainOf(...LONG), b = tempChain();
    const s = await serve(b), h = home(a, s.address);
    await h.node.handOver(h.peer);
    assert.equal(b.tip.hash, a.tip.hash, h.log.join('\n'));
  });

  test('hands over its branch when it has more work, and the server switches', async () => {
    const a = chainOf(...LONG), b = chainOf(...RIVAL);
    const s = await serve(b), h = home(a, s.address);
    await h.node.handOver(h.peer);
    assert.equal(b.tip.hash, a.tip.hash, h.log.join('\n'));
    assert.match(s.log.join('\n'), /replaced our last 1 block/);
  });

  test('is only noticed as behind when it stays behind', async () => {
    const a = chainOf(...LONG);
    const s = await serve(tempChain()), h = home(a, s.address);
    let given = 0;
    (h.node as any).handOver = () => { given++; };
    const st = (work: bigint, tipHash: string) => ({ work: work.toString(), tipHash });
    for (let i = 0; i < 4; i++) (h.node as any).noticeBehind(h.peer, st(a.work[2], a.blocks[2].hash)); // one block late is normal
    (h.node as any).noticeBehind(h.peer, st(a.work[1], a.blocks[1].hash));
    assert.equal(given, 0);
    (h.node as any).noticeBehind(h.peer, st(a.work[1], a.blocks[1].hash));
    assert.equal(given, 1);
  });

  test('hears about a new block at once', async () => {
    const a = chainOf(LONG[0]), b = chainOf(LONG[0]);
    const s = await serve(b), h = home(a, s.address);
    void (h.node as any).watch(h.peer);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(a.height, 1);
    assert.equal(add(b, LONG[1]), null);
    for (let i = 0; i < 30 && a.height < 2; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(a.height, 2, 'the block arrived without waiting for the next regular check');
    h.node.removePeer(s.address);
  });

  test('fetches payments waiting at the server, once, in the order they were made', async () => {
    const [a, b] = [tempChain(), tempChain()];
    for (const block of grow(a, owner.addr, 4)) assert.equal(add(b, block), null);
    const txs = [0, 1].map((n) => pay(owner, who().addr, 1000, n));
    for (const tx of txs) assert.ok('txid' in b.submitTx(tx));
    const s = await serve(b), h = home(a, s.address);
    const st = await (await fetch(`http://${s.address}/p2p/status`)).json() as any;
    await h.node.fetchWaiting(h.peer, st.waiting);
    assert.deepEqual([...a.mempool.keys()], [...b.mempool.keys()]);
    let asked = 0;
    const real = (h.node as any).request.bind(h.node);
    (h.node as any).request = (...x: unknown[]) => { asked++; return real(...x); };
    await h.node.fetchWaiting(h.peer, st.waiting);
    assert.equal(asked, 0, 'nothing new, nothing asked');
  });
});

describe('what a server accepts from strangers', () => {
  const banned = (n: P2P) => { const said: string[] = []; n.bans.punish = (_ip, points, why) => { if (points) said.push(`${points} ${why}`); return false; }; return said; };

  test('blocks without real proof of work are refused, blamed, and change nothing', async () => {
    const fake = tempChain(); grow(fake, who().addr, 3);
    const b = tempChain(), s = await serve(b), said = banned(s.node);
    assert.equal((await handBlocks(s.address, fake.blocks.slice(1))).status, 400);
    assert.equal(b.height, 0);
    assert.match(said.join(), /100 .*proof of work/);
  });

  test('one bad block among good ones is found too', async () => {
    const b = tempChain(), s = await serve(b), said = banned(s.node);
    const bad = structuredClone(LONG); bad[2].header.nonce++;
    assert.equal((await handBlocks(s.address, bad)).status, 400);
    assert.equal(b.height, 0);
    assert.match(said.join(), /100 .*proof of work/);
  });

  test('a branch with no more work, or that fits nowhere, is refused without blame', async () => {
    const b = chainOf(...LONG), s = await serve(b), said = banned(s.node);
    assert.equal((await handBlocks(s.address, RIVAL)).status, 409);
    const lost = structuredClone(LONG[0]); lost.header.prevHash = 'ab'.repeat(32);
    assert.equal((await handBlocks(s.address, [lost])).status, 409);
    assert.equal(b.tip.hash, LONG[2].hash);
    assert.deepEqual(said, []);
  });

  test('nonsense is refused, and web pages and other chains are turned away', async () => {
    const s = await serve(tempChain()); banned(s.node);
    for (const junk of [null, [], 'x', [null], [{ header: {} }], Array(2_001).fill(LONG[0])]) assert.equal((await handBlocks(s.address, junk)).status, 400);
    const page = await fetch(`http://${s.address}/p2p/branch`, { method: 'POST', headers: { ...nodeHeaders, origin: 'https://example.com' }, body: '{}' });
    assert.equal(page.status, 403);
    const other = await fetch(`http://${s.address}/p2p/branch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(other.status, 400);
  });

  test('one sender can only hold a few waiting requests open', async () => {
    const b = tempChain(), s = await serve(b);
    const stop = new AbortController();
    const held = [1, 2, 3].map(() => fetch(`http://${s.address}/p2p/next?tip=${b.tip.hash}`, { signal: stop.signal }).catch(() => null));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await fetch(`http://${s.address}/p2p/next?tip=${b.tip.hash}`)).status, 429);
    stop.abort();
    await Promise.all(held);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((s.node as any).waiters.size, 0, 'places are given back when the asker leaves');
  });

  test("a home PC's address isn't passed on, because nobody could use it", async () => {
    const s = await serve(tempChain());
    await fetch(`http://${s.address}/p2p/status`, { headers: { ...nodeHeaders, 'x-groat-port': '7778' } });
    (s.node as any).peers.set('127.0.0.1:7778', { address: '127.0.0.1:7778', lastSeen: Date.now(), failures: 0, nextTry: 0 });
    assert.deepEqual(await (await fetch(`http://${s.address}/p2p/peers`)).json(), []);
    (s.node as any).peers.get('127.0.0.1:7778').answered = Date.now();
    assert.deepEqual(await (await fetch(`http://${s.address}/p2p/peers`)).json(), ['127.0.0.1:7778']);
  });

  test('only a public node you added yourself is offered to friends', async () => {
    const s = await serve(tempChain(), true), h = home(tempChain(), s.address);
    assert.equal(h.node.publicNode(), null);
    (h.node as any).markAlive(h.peer, await (await fetch(`http://${s.address}/p2p/status`)).json());
    assert.equal(h.node.publicNode(), s.address);
    h.peer.manual = false;
    assert.equal(h.node.publicNode(), null);
  });
});

describe('the public node program', () => {
  const script = fileURLToPath(new URL('../src/public-node.ts', import.meta.url));

  test('runs without making a wallet, and says so in a browser', async () => {
    const dir = tempDir();
    const free = createServer();
    await new Promise<void>((r) => free.listen(0, '127.0.0.1', r));
    const { port } = free.address() as AddressInfo;
    await new Promise((r) => free.close(r));
    programs.push(spawn(process.execPath, ['--no-warnings', script, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], { stdio: 'ignore' }));
    let html = '';
    for (let i = 0; i < 100 && !html; i++) {
      try { html = await (await fetch(`http://127.0.0.1:${port}/`)).text(); } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
    assert.match(html, /no wallet here/);
    assert.equal(((await (await fetch(`http://127.0.0.1:${port}/p2p/status`)).json()) as any).public, true);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/wallet`)).status, 404);
    const { readdirSync } = await import('node:fs');
    assert.deepEqual(readdirSync(dir).filter((f) => /wallet|password|settings/.test(f)), []);
  });

  test('refuses a folder that holds a wallet', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'wallet.json'), '{}');
    const p = spawn(process.execPath, ['--no-warnings', script, '--data', dir, '--port', '0'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    p.stderr!.on('data', (d) => { said += d; });
    assert.equal(await new Promise((r) => p.once('exit', r)), 1);
    assert.match(said, /holds a wallet/);
  });
});
