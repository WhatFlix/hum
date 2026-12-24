// Random play: throw thousands of random blocks, payments, forks and junk at the chain, and check after each round that
// the rules nobody may ever break still hold. The seed is printed with any failure, so it can be played again:
//   GROAT_SEED=123 npm test
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, test } from 'node:test';
import { Chain } from '../src/chain.ts';
import { COIN } from '../src/config.ts';
import { P2P } from '../src/p2p.ts';
import type { Tx } from '../src/tx.ts';
import { add, cleanupAll, grow, makeBlock, pay, stateOf, tempDir, who } from './helpers.ts';

after(cleanupAll);
const servers: Server[] = [];
after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });
const SEED = Number(process.env.GROAT_SEED) || Math.floor(Math.random() * 2 ** 31);

/** mulberry32: small repeatable random numbers. */
function dice(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(a: readonly T[]): T => a[Math.floor(next() * a.length)] };
}

/** What must hold for any chain at any moment. */
function checkBooks(c: Chain) {
  let total = 0;
  for (const [a, acct] of c.accounts) {
    assert.ok(Number.isSafeInteger(acct.balance) && acct.balance >= 0, `${a} has ${acct.balance}`);
    total += acct.balance;
  }
  assert.equal(total, c.supply, 'coins in all accounts = coins ever mined');
  let work = 0n;
  for (const b of c.blocks) {
    if (b.height) assert.equal(b.header.prevHash, c.blocks[b.height - 1].hash);
    assert.equal(c.heightOf.get(b.hash), b.height);
    work = c.work[b.height];
  }
  assert.equal(c.totalWork, work);
  assert.equal(c.heightOf.size, c.blocks.length);
}

describe(`random play (GROAT_SEED=${SEED})`, () => {
  test('no coin is ever made or lost, across payments, forks, bad blocks and restarts', () => {
    const d = dice(SEED);
    const people = Array.from({ length: 5 }, who);
    const dirs = [tempDir(), tempDir()];
    const opts = { upgradeHeight: 60, keepBodies: 15 }; // plays through the upgrade, with old payments on disk
    const nodes = dirs.map((dir) => new Chain(dir, opts));
    const randomTxs = (c: Chain): Tx[] => {
      const nonce = new Map(people.map((p) => [p.addr, c.accounts.get(p.addr)?.nonce ?? 0]));
      return Array.from({ length: d.int(4) }, () => {
        const from = d.pick(people);
        const n = nonce.get(from.addr)!;
        nonce.set(from.addr, n + 1);
        return pay(from, d.pick(people).addr, 1 + d.int(COIN), d.next() < 0.1 ? n + 1 : n, { fee: 1_000 + d.int(50_000) });
      });
    };
    let accepted = 0, refused = 0, forks = 0;
    for (let round = 0; round < 260; round++) {
      const i = d.int(2), c = nodes[i], other = nodes[1 - i];
      const before = stateOf(c);
      const roll = d.next();
      if (roll < 0.7) {
        const err = add(c, makeBlock(c, d.pick(people).addr, randomTxs(c), { time: c.tip.header.time + 1 + d.int(12) }));
        if (err) { refused++; assert.deepEqual(stateOf(c), before, `a refused block (${err}) changed something`); } else accepted++;
      } else if (roll < 0.8) {
        for (const t of randomTxs(c)) c.submitTx(t);
      } else {
        // Follow the other node's branch, sometimes with a spoiled block in it.
        let fork = 0;
        while (c.blocks[fork + 1] && c.blocks[fork + 1].hash === other.blocks[fork + 1]?.hash) fork++;
        const branch = structuredClone(other.blocks.slice(fork + 1).map((b) => ({ height: b.height, hash: b.hash, header: b.header, txs: b.txs })));
        const spoiled = branch.length > 0 && d.next() < 0.3;
        if (spoiled) d.pick(branch).txs[0].amount += 1;
        const heavier = other.totalWork > c.totalWork;
        const r = c.tryReorg(branch, true);
        if (r.error) {
          const now = stateOf(c);
          assert.deepEqual({ ...now, mempool: '' }, { ...before, mempool: '' }, 'a refused branch changed something');
          assert.ok(spoiled || !heavier, `an honest heavier branch was refused: ${r.error}`);
        } else {
          forks++;
          assert.equal(c.tip.hash, other.tip.hash);
          assert.deepEqual([...c.accounts].sort(), [...other.accounts].sort(), 'two nodes on one chain disagree');
        }
      }
      if (round % 10 === 0) checkBooks(c);
      if (round % 65 === 64) {
        nodes[i] = new Chain(dirs[i], opts);
        assert.deepEqual({ ...stateOf(nodes[i]), mempool: '' }, { ...stateOf(c), mempool: '' }, 'a restart changed something');
      }
    }
    nodes.forEach(checkBooks);
    assert.ok(accepted > 50 && refused > 5 && forks > 3, `the dice did something (${accepted} accepted, ${refused} refused, ${forks} forks)`);
  });

  test('junk sent to the open port is always answered, never crashes the node, and changes nothing', async () => {
    const d = dice(SEED + 1);
    const c = new Chain(tempDir());
    grow(c, who().addr, 5);
    const before = stateOf(c);
    const node = new P2P(c, { host: '127.0.0.1', port: 0, dataDir: tempDir(), seeds: [] });
    (node as any).limiter.take = () => true; // junk faster than the rate limit would let through
    const srv = createServer((req, res) => (node as any).handle(req, res).catch(() => { res.statusCode = 599; res.end('{}'); }));
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const good = structuredClone(makeBlock(c, who().addr, []));
    const atoms = [null, true, -1, 0, 1.5, 2 ** 53, 1e308, '', 'x', '\ud800', 'f'.repeat(64), '0'.repeat(64), [], {}, [[[[[]]]]], { toString: 1 }, '__proto__', c.tip.hash];
    const junk = (depth = 0): unknown => d.next() < 0.6 || depth > 3 ? d.pick(atoms)
      : d.next() < 0.5 ? Array.from({ length: d.int(4) }, () => junk(depth + 1))
        : Object.fromEntries(Array.from({ length: d.int(4) }, () => [d.pick(['header', 'txs', 'tx', 'from', 'to', 'bits', 'locator', '__proto__']), junk(depth + 1)]));
    /** A real block with one field, somewhere, replaced by junk. */
    const mutant = () => {
      const b: any = structuredClone(good);
      const where = d.pick([b, b.header, b.txs[0], b.txs]);
      where[d.pick(Object.keys(where))] = junk();
      return b;
    };
    for (let i = 0; i < 400; i++) {
      const post = d.next() < 0.7;
      const path = post ? d.pick(['/p2p/block', '/p2p/tx', '/p2p/locate', '/p2p/nothing'])
        : `${d.pick(['/p2p/blocks', '/p2p/headers', '/p2p/peers', '/p2p/status'])}?from=${d.pick(['-1', '1.5', '1e999', 'NaN', '', '3', '%00'])}&limit=${d.pick(['-1', '0', '2.5', '1e9', 'x'])}`;
      const body = d.next() < 0.1 ? '{"block":' : JSON.stringify(d.next() < 0.5 ? { block: mutant() } : { block: junk(), tx: junk(), locator: junk() });
      const res = await fetch(base + path, post ? { method: 'POST', body, headers: { 'content-type': 'application/json' } } : {});
      const text = await res.text();
      assert.ok(res.status < 500, `${path} ${body.slice(0, 300)} -> ${res.status} ${text}`);
    }
    assert.deepEqual(stateOf(c), before);
  });
});
