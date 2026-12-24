// Syncing from a peer over real HTTP: a node weighs a competing branch from its headers before downloading it,
// checks every block's difficulty exactly, and blames peers that lie, without being stalled by them.
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, test } from 'node:test';
import { meetsTarget, powHashBytes, serializeHeader, type Block } from '../src/block.ts';
import { Chain, FUTURE_BLOCK, MAX_BITS } from '../src/chain.ts';
import { CHAIN_ID } from '../src/config.ts';
import { P2P } from '../src/p2p.ts';
import { add, cleanupAll, grow, makeBlock, tempChain, tempDir, who } from './helpers.ts';

after(cleanupAll);
const servers: Server[] = [];
after(() => { for (const s of servers) s.close(); });

/** Mines `n` blocks with real (easy) proof of work on `c`, 5 seconds apart. */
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

// Blocks at the starting difficulty take thousands of Argon2d hashes each, so only blocks a test downloads get real
// proof of work, mined once for the whole file: two shared blocks, then a two-block branch on top.
const template = tempChain();
const SHARED = grow(template, who().addr, 2);
const BRANCH = mine(template, 2);

/** Our chain and the peer's: both share two blocks; we add `ours` blocks of our own, the peer the mined branch. */
function twins(ours: number) {
  const a = tempChain(), b = tempChain();
  for (const blk of SHARED) { assert.equal(add(a, blk), null); assert.equal(add(b, blk), null); }
  grow(a, who().addr, ours);
  for (const blk of BRANCH) assert.equal(add(b, blk), null);
  return { a, b };
}

type Override = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;

/** Serves `chain` as a peer would, with optional overrides. Records the paths asked for. */
async function serve(chain: Chain, override: Override = () => false) {
  const node = new P2P(chain, { host: '127.0.0.1', port: 0, dataDir: tempDir(), seeds: [] });
  const asked: string[] = [];
  const srv = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://p');
    asked.push(url.pathname);
    if (override(req, res, url)) return;
    void (node as any).handle(req, res);
  });
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { address: `127.0.0.1:${(srv.address() as AddressInfo).port}`, asked };
}

/** A node on `chain` that knows the peer at `address`. Returns it, the peer entry and its log. */
function client(chain: Chain, address: string) {
  const node = new P2P(chain, { host: '127.0.0.1', port: 7899, dataDir: tempDir(), seeds: [] });
  const log: string[] = [];
  node.log = (m) => log.push(m);
  const added = node.addPeer(address, { source: 'manual' });
  assert.ok(added);
  return { node, peer: (node as any).peers.get(added), log };
}

const json = (res: ServerResponse, body: unknown) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

describe('syncing from a peer', () => {
  test('a heavier competing branch is weighed from its headers, then downloaded and switched to', async () => {
    const { a, b } = twins(1);
    const { address, asked } = await serve(b);
    const { node, peer, log } = client(a, address);
    await node.syncFrom(peer);
    assert.equal(a.tip.hash, b.tip.hash, log.join('\n'));
    assert.ok(asked.includes('/p2p/headers'));
    assert.ok(log.some((m) => /replaced our last 1 block/.test(m)), log.join('\n'));
  });

  test('a peer claiming more work than its branch has is caught from its headers, before any block is downloaded', async () => {
    const { a, b } = twins(3);
    const before = a.tip.hash;
    const { address, asked } = await serve(b, (req, res, url) => {
      if (url.pathname !== '/p2p/status') return false;
      json(res, { chainId: 'groat-1', genesis: b.blocks[0].hash, height: b.height, tipHash: b.tip.hash, work: (b.totalWork * 100n).toString(), nodeId: 'liar' });
      return true;
    });
    const { node, peer, log } = client(a, address);
    await node.syncFrom(peer);
    assert.equal(a.tip.hash, before);
    assert.ok(log.some((m) => /claimed more work than its branch has/.test(m)), log.join('\n'));
    assert.ok(!asked.includes('/p2p/blocks'), 'no blocks downloaded');
  });

  test('a header with the wrong difficulty is refused before any block is downloaded', async () => {
    const { a, b } = twins(1);
    const before = a.tip.hash;
    const { address, asked } = await serve(b, (_req, res, url) => {
      if (url.pathname !== '/p2p/headers') return false;
      const from = Number(url.searchParams.get('from'));
      const headers = b.blocks.slice(from).map((x) => ({ ...x.header }));
      headers[0].bits -= 1; // a target the rules don't give
      json(res, headers);
      return true;
    });
    const { node, peer, log } = client(a, address);
    await node.syncFrom(peer);
    assert.equal(a.tip.hash, before);
    assert.ok(log.some((m) => /wrong difficulty/.test(m)), log.join('\n'));
    assert.ok(!asked.includes('/p2p/blocks'));
  });

  test('an older peer without headers is still synced from, block by block', async () => {
    const { a, b } = twins(1);
    const { address } = await serve(b, (_req, res, url) => {
      if (url.pathname !== '/p2p/headers') return false;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return true;
    });
    const { node, peer, log } = client(a, address);
    await node.syncFrom(peer);
    assert.equal(a.tip.hash, b.tip.hash, log.join('\n'));
  });

  test('catching up, a block with the wrong difficulty is refused before its proof of work is checked', async () => {
    // These blocks have no proof of work at all: the difficulty must be checked first for the right reason to show.
    const a = tempChain(), b = tempChain();
    for (const blk of grow(a, who().addr, 3)) assert.equal(add(b, blk), null);
    grow(b, who().addr, 3);
    const before = a.tip.hash;
    const { address } = await serve(b, (_req, res, url) => {
      if (url.pathname !== '/p2p/blocks') return false;
      const from = Number(url.searchParams.get('from'));
      const blocks = structuredClone(b.blocks.slice(from));
      blocks.at(-1)!.header.bits -= 1;
      json(res, blocks);
      return true;
    });
    const { node, peer, log } = client(a, address);
    await node.syncFrom(peer);
    assert.equal(a.tip.hash, before);
    assert.ok(log.some((m) => /wrong difficulty at block 6/.test(m)), log.join('\n'));
  });

  test('a block that does not build on our tip needs real proof of work before it can make us sync', async () => {
    const b = tempChain();
    grow(b, who().addr, 2);
    const { address } = await serve(b);
    const orphan = makeBlock(b, who().addr, [], { prevHash: 'ab'.repeat(32) });
    const post = (block: Block) => fetch(`http://${address}/p2p/block`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-groat-chain': 'groat-1' }, body: JSON.stringify({ block }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
    // Odds of a zero nonce meeting even this easy target are about 1 in 16: make sure it doesn't.
    while (meetsTarget(powHashBytes(serializeHeader(orphan.header)).toString('hex'), orphan.header.bits)) orphan.header.nonce++;
    const lazy = await post(orphan);
    assert.equal(lazy.status, 400);
    assert.match(lazy.body.error, /does not meet its target/);
    while (!meetsTarget(powHashBytes(serializeHeader(orphan.header)).toString('hex'), orphan.header.bits)) orphan.header.nonce++;
    const real = await post(orphan);
    assert.equal(real.status, 200);
    assert.equal(real.body.status, 'syncing');
  });

  test('a made-up difficulty is no way round that: impossible ones are blamed, far too easy ones ignored', async () => {
    const c = tempChain();
    grow(c, who().addr, 3);
    const peer = await serve(tempChain());
    const { node } = client(c, peer.address);
    let syncs = 0, blamed = 0;
    (node as any).syncFrom = async () => { syncs++; };
    (node as any).bans.punish = () => { blamed++; return false; };
    const srv = createServer((req, res) => void (node as any).handle(req, res));
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const send = async (bits: number, at = c) => {
      const block = makeBlock(at, who().addr, [], { prevHash: 'ab'.repeat(32), bits });
      const res = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/p2p/block`, {
        method: 'POST', body: JSON.stringify({ block }), headers: { 'content-type': 'application/json', 'x-groat-chain': CHAIN_ID, 'x-groat-port': peer.address.split(':')[1] },
      });
      return [res.status, await res.json()];
    };
    for (const bits of [0x2100ffff, 0x217fffff, 0xff7fffff, 0x1f800000, 0]) assert.deepEqual(await send(bits), [400, { error: 'impossible difficulty' }], bits.toString(16));
    assert.equal(blamed, 5);
    (c as any).blocks.at(-1).header.bits = 0x1d00ffff; // as if ours had grown far harder
    assert.deepEqual(await send(MAX_BITS), [200, { status: 'ignored' }]);
    assert.equal(blamed, 5, 'an easy block is no proof of a bad peer');
    assert.equal(syncs, 0);
  });

  test('headers are served in order from the height asked for', async () => {
    const b = tempChain();
    grow(b, who().addr, 5);
    const { address } = await serve(b);
    const r = await fetch(`http://${address}/p2p/headers?from=2&limit=2`, { headers: { 'x-groat-chain': 'groat-1' } });
    assert.deepEqual(await r.json(), [b.blocks[2].header, b.blocks[3].header]);
  });
});

describe('an honest peer is never blamed', () => {
  /** `n` near-empty blocks dated in the past, for a peer far ahead of us. */
  function ahead(n: number) {
    const b = tempChain();
    grow(b, who().addr, n);
    return b;
  }

  test('a peer that says "slow down" is waited for, and the whole chain arrives', { timeout: 60_000 }, async () => {
    const b = tempChain();
    for (const blk of [...SHARED, ...BRANCH]) assert.equal(add(b, blk), null);
    const a = tempChain();
    for (const blk of SHARED) assert.equal(add(a, blk), null);
    let refused = 0;
    const { address } = await serve(b, (_req, res, url) => {
      if (url.pathname !== '/p2p/blocks' || refused >= 2) return false;
      refused++;
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end('{"error":"slow down"}');
      return true;
    });
    const { node, peer, log } = client(a, address);
    await node.syncFrom(peer);
    assert.equal(refused, 2);
    assert.equal(a.tip.hash, b.tip.hash, log.join('\n'));
    assert.equal(peer.failures, 0);
  });

  test('a new node can ask for 5,000 blocks in one go without being refused', async () => {
    const { address } = await serve(ahead(5));
    let got = 0;
    for (let i = 0; i < 10; i++) got += (await fetch(`http://${address}/p2p/blocks?from=1&limit=500`)).status === 200 ? 1 : 0;
    assert.equal((await fetch(`http://${address}/p2p/locate`, { method: 'POST', body: '{"locator":[]}' })).status, 200);
    assert.equal(got, 10);
  });

  test('what was downloaded before the line dropped is kept', async () => {
    const b = tempChain();
    for (const blk of [...SHARED, ...BRANCH]) assert.equal(add(b, blk), null);
    const a = tempChain();
    for (const blk of SHARED) assert.equal(add(a, blk), null);
    const { address } = await serve(b, (req, res, url) => {
      if (url.pathname !== '/p2p/blocks') return false;
      const from = Number(url.searchParams.get('from'));
      if (from > 3) { req.socket.destroy(); return true; }
      json(res, [b.blocks[3]]);
      return true;
    });
    const { node, peer, log } = client(a, address);
    await node.syncFrom(peer);
    assert.equal(a.height, 3, log.join('\n'));
    await node.syncFrom(peer);
    assert.equal(a.height, 3, 'but a peer that hands over a block at a time lets others go first');
  });

  test('finding our own block while syncing is not the peer\'s fault', async () => {
    for (const during of ['/p2p/locate', '/p2p/blocks']) {
      const a = tempChain(), b = tempChain();
      for (const blk of [...SHARED, BRANCH[0]]) assert.equal(add(b, blk), null);
      for (const blk of SHARED) assert.equal(add(a, blk), null);
      let mined = false;
      const { address } = await serve(b, (_req, _res, url) => {
        if (url.pathname === during && !mined) { mined = true; grow(a, who().addr, 1); }
        return false;
      });
      const { node, peer, log } = client(a, address);
      await node.syncFrom(peer);
      assert.ok(mined);
      assert.deepEqual(log.filter((m) => /claimed|stalled/.test(m)), [], during);
    }
  });

  test('a peer that switches branch between two answers is asked again, not banned', async () => {
    const { a, b } = twins(0);
    const { address } = await serve(b, (_req, res, url) => {
      if (url.pathname !== '/p2p/blocks') return false;
      const other = structuredClone(b.blocks[4]); // doesn't follow on from where we asked
      json(res, [other]);
      return true;
    });
    const { node, peer } = client(a, address);
    const points: number[] = [];
    (node.bans as any).punish = (_ip: string, n: number) => { points.push(n); return false; };
    await node.syncFrom(peer);
    assert.ok(points.every((n) => n <= 2), points.join());
    assert.equal(a.height, 2);
  });

  test('a block dated just past our clock costs whoever relays it nothing', async () => {
    const c = tempChain();
    const node = new P2P(c, { host: '127.0.0.1', port: 0, dataDir: tempDir(), seeds: [] });
    const blamed: string[] = [];
    (node.bans as any).punish = (_ip: string, _n: number, why: string) => { blamed.push(why); return false; };
    (c as any).addBlock = () => FUTURE_BLOCK;
    const srv = createServer((req, res) => void (node as any).handle(req, res));
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const block = makeBlock(tempChain(), who().addr);
    const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/p2p/block`, { method: 'POST', body: JSON.stringify({ block }) });
    assert.equal(r.status, 400);
    assert.deepEqual(blamed, []);
  });
});
