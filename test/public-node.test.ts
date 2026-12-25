// The always-on public node, and what lets a home PC that nobody can dial work through it: handing blocks over,
// hearing about new ones at once, and fetching payments that are waiting there.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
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
/** Hands blocks over from another address of this computer, so it counts as another PC. */
const handFrom = (from: string, address: string, blocks: unknown) => new Promise<number>((resolve, reject) => {
  const [host, port] = address.split(':');
  const body = JSON.stringify({ blocks });
  const req = httpRequest({ host, port, localAddress: from, path: '/p2p/branch', method: 'POST', headers: { ...nodeHeaders, 'content-length': Buffer.byteLength(body) } }, (res) => { res.resume(); resolve(res.statusCode!); });
  req.once('error', reject);
  req.end(body);
});
const banned = (n: P2P) => { const said: string[] = []; n.bans.punish = (_ip, points, why) => { if (points) said.push(`${points} ${why}`); return false; }; return said; };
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
    for (let i = 0; i < 2; i++) (h.node as any).noticeBehind(h.peer, st(a.work[2], a.blocks[2].hash)); // one block late is normal
    (h.node as any).noticeBehind(h.peer, st(a.work[1], a.blocks[1].hash));
    assert.equal(given, 0);
    (h.node as any).noticeBehind(h.peer, st(a.work[1], a.blocks[1].hash));
    assert.equal(given, 1);
    // One block behind, but still on the same block at the third check: that block was lost on the way.
    for (let i = 0; i < 3; i++) { assert.equal(given, 1); (h.node as any).noticeBehind(h.peer, st(a.work[2], a.blocks[2].hash)); }
    assert.equal(given, 2);
  });

  test('gives way to a branch of up to 5,000 blocks, not just a short one', async () => {
    const [a, b] = [1, 2].map(() => new Chain(tempDir(), { checkpoints: [] }));
    grow(a, owner.addr, 1_200); grow(b, who().addr, 1_100);
    const h = home(a, (await serve(b)).address);
    let sent = 0;
    const real = (h.node as any).request.bind(h.node);
    (h.node as any).request = (to: string, path: string, body: any) => { if (path !== '/p2p/branch') return real(to, path, body); sent = body.blocks.length; throw new Error('enough'); };
    await h.node.handOver(h.peer);
    assert.equal(sent, 1_101);
  });

  test('two PCs filling the same new server do not get each other blamed', async () => {
    const a = chainOf(...LONG);
    const b = new Chain(tempDir(), { checkpoints: [[2, LONG[1].hash]] });
    const s = await serve(b), one = home(a, s.address), two = home(a, s.address);
    const said: string[] = [];
    s.node.bans.punish = (_ip, points, why) => { said.push(`${points} ${why}`); return false; };
    await Promise.all([one.node.handOver(one.peer), two.node.handOver(two.peer)]);
    assert.equal((await handBlocks(s.address, LONG)).status, 200);
    assert.equal(b.tip.hash, a.tip.hash);
    assert.deepEqual(said, []);
  });

  test('blocks that someone else brings while they are being checked cost nobody anything', async () => {
    const b = new Chain(tempDir(), { checkpoints: [[2, LONG[1].hash]] });
    const s = await serve(b), said = banned(s.node);
    // One hands over, the other's are already checked by then: past the checkpoint, from before it.
    const fresh = (s.node as any).stillNew(LONG);
    assert.equal(fresh.length, 3);
    assert.equal((await handBlocks(s.address, LONG.slice(0, 2))).status, 200);
    assert.equal((s.node as any).stillNew(LONG).length, 1);
    assert.equal((s.node as any).stillNew(RIVAL), null, 'a branch from before the checkpoint is too late');
    assert.deepEqual(said, []);
  });

  // Only Linux lets a program use all of 127.x.x.x without setting it up.
  test('two PCs at different addresses fill a new server at the same moment', { skip: process.platform !== 'linux' }, async () => {
    for (let i = 0; i < 3; i++) {
      const b = new Chain(tempDir(), { checkpoints: [[2, LONG[1].hash]] });
      const s = await serve(b), said = banned(s.node);
      const got = await Promise.all([handFrom('127.0.0.2', s.address, LONG), handFrom('127.0.0.3', s.address, LONG)]);
      assert.deepEqual(got, [200, 200]);
      assert.equal(b.height, 3);
      assert.deepEqual(said, []);
    }
  });

  test('sends less at once, and less often, after an upload broke off', async () => {
    const a = chainOf(...LONG), h = home(a, (await serve(tempChain())).address);
    const real = (h.node as any).request.bind(h.node);
    (h.node as any).request = (to: string, path: string, body: any) => { if (path !== '/p2p/branch') return real(to, path, body); throw new Error('socket hang up'); };
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) { h.peer.giveAfter = 0; await h.node.handOver(h.peer); waits.push(Math.round((h.peer.giveAfter - Date.now()) / 1000)); }
    assert.deepEqual(waits, [30, 60, 120]);
    assert.equal(h.peer.giveSize, 62);
  });

  test('is not made to upload for ever by a node that never keeps the blocks', async () => {
    const a = tempChain(); grow(a, owner.addr, 5);
    let uploads = 0;
    const srv = createServer((req, res) => {
      req.resume();
      if (req.url === '/p2p/branch') uploads++;
      res.end(JSON.stringify(req.url === '/p2p/status' ? { work: '1', height: 0, takes: 1 } : { height: 0 }));
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const h = home(a, `127.0.0.1:${(srv.address() as AddressInfo).port}`);
    await h.node.handOver(h.peer);
    await h.node.handOver(h.peer);
    assert.equal(uploads, 1);
  });

  /** `h` hands over for real, but the blocks (which have no proof of work here) go straight into the server's chain. */
  const straightInto = (h: ReturnType<typeof home>, b: Chain) => {
    const real = (h.node as any).request.bind(h.node);
    (h.node as any).request = async (to: string, path: string, body: any) => {
      if (path !== '/p2p/branch') return real(to, path, body);
      const blocks = structuredClone(body.blocks).filter((x: Block) => !b.heightOf.has(x.hash));
      if (blocks.length) assert.equal(b.tryReorg(blocks, true).error, undefined);
      return {};
    };
  };

  test('fills a new server with a long chain in one go', async () => {
    const a = new Chain(tempDir(), { checkpoints: [] }), b = new Chain(tempDir(), { checkpoints: [] });
    grow(a, owner.addr, 2_600);
    const h = home(a, (await serve(b)).address); straightInto(h, b);
    await h.node.handOver(h.peer);
    assert.equal(b.height, 2_600);
  });

  test('finds exactly where a branch split off, however long ago', async () => {
    const a = new Chain(tempDir(), { checkpoints: [] }), b = new Chain(tempDir(), { checkpoints: [] });
    const all = grow(a, owner.addr, 1_500);
    for (const x of all.slice(0, 777)) assert.equal(b.addBlock(structuredClone(x), { persist: true, checkClock: true, checkPow: false }), null);
    grow(b, who().addr, 400);
    const s = await serve(b), h = home(a, s.address);
    assert.equal(await (h.node as any).splitFrom(h.peer, { tipHash: b.tip.hash }), 777);
    straightInto(h, b);
    await h.node.handOver(h.peer);
    assert.equal(b.tip.hash, a.tip.hash);
  });

  test('is not blamed for being out of reach', async () => {
    const b = chainOf(...LONG), s = await serve(b);
    const said: string[] = [];
    s.node.bans.punish = (_ip, points, why) => { if (points) said.push(`${points} ${why}`); return false; };
    const away = { address: '127.0.0.1:9', lastSeen: Date.now(), failures: 0, nextTry: 0, manual: false } as any;
    (s.node as any).peers.set(away.address, away);
    await s.node.syncFrom(away);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(said, []);
  });

  test('tells a restarted server about waiting payments again', () => {
    const node = new P2P(tempChain(), { host: '127.0.0.1', port: 9, dataDir: tempDir(), seeds: [] });
    const p = (node as any).peers.get(node.addPeer('127.0.0.1:1234', { source: 'manual' }));
    (node as any).markAlive(p, { nodeId: 'a' }); p.heard = new Set(['x']);
    (node as any).markAlive(p, { nodeId: 'a' }); assert.equal(p.heard.size, 1);
    (node as any).markAlive(p, { nodeId: 'b' }); assert.equal(p.heard, undefined);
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

  test('starting with a block we already have does not buy a free check of made-up ones', async () => {
    const b = chainOf(...LONG), s = await serve(b), said = banned(s.node);
    const more = chainOf(...LONG); const fake = grow(more, who().addr, 40);
    const t = performance.now();
    assert.equal((await handBlocks(s.address, [LONG[2], ...fake])).status, 400);
    assert.match(said.join(), /100 .*proof of work/);
    assert.ok(performance.now() - t < 1_000);
  });

  test('neither slow senders nor a slow sync keep others from handing blocks over', async () => {
    const b = tempChain(), s = await serve(b); banned(s.node);
    (s.node as any).syncing = true; // someone is dripping their chain to us
    const dropped: number[] = [];
    for (let i = 0; i < 8; i++) (s.node as any).handing.set(`slow${i}`, { net: `n${i}`, since: Date.now() - 1_500, got: 1_000 + i, done: false, drop: () => { dropped.push(i); (s.node as any).handing.delete(`slow${i}`); } });
    assert.equal((await handBlocks(s.address, LONG)).status, 200);
    assert.deepEqual(dropped, [0], 'the slowest one gave way');
    assert.equal(b.height, 3);
  });

  test('someone sending a byte at a time is cut off', async () => {
    const s = await serve(tempChain()), said = banned(s.node);
    const { connect } = await import('node:net');
    const [host, port] = s.address.split(':');
    const sock = connect(Number(port), host);
    sock.on('error', () => { /* cut off */ });
    sock.write(`POST /p2p/branch HTTP/1.1\r\nhost: x\r\nx-groat-chain: ${CHAIN_ID}\r\ncontent-type: application/json\r\ncontent-length: 5000000\r\n\r\n{`);
    const drip = setInterval(() => sock.write(' '), 300);
    await new Promise((r) => sock.once('close', r));
    clearInterval(drip);
    assert.match(said.join(), /too slowly/);
    assert.equal((s.node as any).handing.size, 0);
  });

  test('but nobody gives way who is sending at a normal speed', async () => {
    const s = await serve(tempChain()); banned(s.node);
    for (let i = 0; i < 8; i++) (s.node as any).handing.set(`busy${i}`, { net: `n${i}`, since: Date.now() - 1_500, got: 500_000, done: false, drop: () => assert.fail('cut off') });
    assert.equal((await handBlocks(s.address, LONG)).status, 429);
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
    for (const junk of [null, [], 'x', [null], [{ header: {} }], Array(5_001).fill(LONG[0])]) assert.equal((await handBlocks(s.address, junk)).status, 400);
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
    assert.equal(h.node.publicNode(), null, 'an address only this home can reach is no use to friends');
    h.peer.address = '203.0.114.5:7778';
    assert.deepEqual(h.node.publicNode(), { address: '203.0.114.5:7778', connected: true });
    h.peer.failures = 3;
    assert.deepEqual(h.node.publicNode(), { address: '203.0.114.5:7778', connected: false }, 'still offered while it is away');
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
