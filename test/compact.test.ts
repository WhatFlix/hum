// Old blocks are kept in compact form. Whatever that does inside, nobody may be able to tell from outside.
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { Chain } from '../src/chain.ts';
import { IdIndex, OldBlock, type Loc } from '../src/compact.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Follower } from '../src/follow.ts';
import { txId } from '../src/tx.ts';
import { add, cleanupAll, makeBlock, pay, tempDir, who } from './helpers.ts';

after(cleanupAll);

const SMALL = { checkpoints: [], maxReorgDepth: 12, keepBodies: 4 };
const packed = (c: Chain) => c.blocks.filter((b) => b instanceof OldBlock).length;

/** Everything a node, its dashboard or another node can see of a chain. */
function look(c: Chain) {
  const ids = c.blocks.flatMap((b) => b.txs.map(txId));
  return JSON.parse(JSON.stringify({
    blocks: c.blocks, headers: c.blocks.map((b) => b.header), work: c.work.map(String), supply: c.supply, locator: c.locator(),
    accounts: [...c.accounts].sort(([a], [b]) => (a < b ? -1 : 1)),
    ids: ids.map((id) => [id, c.txIndex.get(id)]), sizes: [c.txIndex.size, c.heightOf.size],
    heights: c.blocks.map((b) => c.heightOf.get(b.hash)),
    rewards: c.blocks.map((_, h) => [c.coinbaseAt(h), c.txCountAt(h), c.minerAt(h), c.timeAt(h), c.txAt(h, 1) ?? null, c.txAt(h, 9) ?? null]),
    places: [...c.addressIndex].map(([a, l]) => [a, [...l], l.at(-1), l.length]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1)),
  }));
}

describe('old blocks in compact form', () => {
  test('look exactly like they would otherwise, through forks and restarts', () => {
    const people = [who(), who(), who()];
    const dirs = [tempDir(), tempDir()];
    const open = (i: number) => new Chain(dirs[i], { ...SMALL, packEvery: i ? 1 : Infinity });
    let [plain, tight] = [open(0), open(1)];
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const next = (c: Chain, i: number, step = 5) => {
      const from = people[rnd(3)];
      const rich = (c.accounts.get(from.addr)?.balance ?? 0) > 200_000;
      const txs = rich && rnd(2) ? [pay(from, people[rnd(3)].addr, 1_000 + i, c.accounts.get(from.addr)!.nonce, { memo: i % 5 ? '' : `note ${i}` })] : [];
      return makeBlock(c, people[rnd(3)].addr, txs, { time: c.tip.header.time + step });
    };
    for (let i = 0; i < 150; i++) {
      const b = next(plain, i);
      assert.deepEqual([add(plain, b), add(tight, b)], [null, null]);
      if (i % 25 === 20) { // a longer branch from a few blocks back
        const back = 1 + rnd(9);
        const rival = new Chain(tempDir(), { ...SMALL, packEvery: Infinity });
        for (const x of plain.blocks.slice(1, -back)) assert.equal(add(rival, JSON.parse(JSON.stringify(x))), null);
        const branch = [];
        for (let k = 0; k <= back; k++) { const y = next(rival, 1000 + i + k, 6); assert.equal(add(rival, y), null); branch.push(y); }
        for (const c of [plain, tight]) assert.equal(c.tryReorg(structuredClone(branch), true).disconnected, back);
      }
      if (i % 40 === 39) [plain, tight] = [open(0), open(1)];
      if (i % 10 === 9) assert.deepEqual(look(tight), look(plain));
    }
    assert.equal(packed(plain), 0);
    assert.ok(packed(tight) > 120, `${packed(tight)} packed`);
    assert.ok(tight.blocks.some((b) => b instanceof OldBlock && b.txs.length > 1), 'some with payments');
    assert.deepEqual(look(open(1)), look(plain));
  });

  test('ids that are not there, or are not ids, are not found', () => {
    const c = new Chain(tempDir(), { ...SMALL, packEvery: 1 });
    for (let i = 0; i < 40; i++) assert.equal(add(c, makeBlock(c, who().addr)), null);
    for (const id of ['', 'x', '0'.repeat(64), c.blocks[3].hash.toUpperCase(), c.blocks[3].hash.slice(1), undefined, null, 5, {}] as any[]) {
      if (typeof id === 'string' && /^\d+$/.test(c.blocks[3].hash)) continue;
      assert.equal(c.heightOf.get(id), undefined);
      assert.equal(c.txIndex.has(id), false);
    }
    assert.equal(c.heightOf.get(c.blocks[3].hash), 3);
  });

  test('an id counts only if all of it is right', () => {
    const [a, b] = [who(), who()];
    const c = new Chain(tempDir(), { ...SMALL, packEvery: 1 });
    assert.equal(add(c, makeBlock(c, a.addr)), null);
    for (let i = 0; i < 40; i++) assert.equal(add(c, makeBlock(c, a.addr, [pay(a, b.addr, 1000, i)])), null);
    const [hash, reward, paid] = [c.blocks[5].hash, txId(c.blocks[5].txs[0]), txId(c.blocks[5].txs[1])];
    assert.deepEqual([c.heightOf.get(hash), c.txIndex.get(reward), c.txIndex.get(paid)], [5, { height: 5, index: 0 }, { height: 5, index: 1 }]);
    const off = (id: string) => id.slice(0, 63) + (id[63] === '0' ? '1' : '0');
    assert.deepEqual([c.heightOf.get(off(hash)), c.txIndex.get(off(reward)), c.txIndex.get(off(paid)), c.locate([off(hash)])], [undefined, undefined, undefined, 0]);
  });

  test('picking ids that start alike does not slow the lookup down, and any height fits', () => {
    // 20,000 ids alike in their first 12 bytes but for a few bits: as bad as somebody could make them.
    const ids = Array.from({ length: 20_000 }, (_, i) => 'ab'.repeat(8) + createHash('sha256').update(String(i)).digest('hex').slice(16));
    const far = 100_000_000;
    const index = new IdIndex<Loc>((l) => l, (l) => l, (l) => ids[l.height - far]);
    ids.forEach((id, i) => index.set(id, { height: far + i, index: 0 }));
    const start = performance.now();
    index.settle(far + ids.length);
    ids.forEach((id, i) => assert.equal(index.get(id)!.height, far + i));
    for (let i = 0; i < 20_000; i++) assert.equal(index.get('ab'.repeat(8) + createHash('sha256').update(`no${i}`).digest('hex').slice(16)), undefined);
    assert.equal(index.size, ids.length);
    assert.ok(performance.now() - start < 3_000, `${performance.now() - start} ms`);
  });

  test('a blank line in the chain file does not make later blocks land in the wrong place', () => {
    const dir = tempDir();
    const [a, b] = [who(), who()];
    let c = new Chain(dir, SMALL);
    for (let i = 0; i < 6; i++) add(c, makeBlock(c, a.addr));
    const rival = new Chain(tempDir(), SMALL);
    writeFileSync(join(dir, 'blocks.jsonl'), readFileSync(join(dir, 'blocks.jsonl'), 'utf8') + '\n\r\n');
    c = new Chain(dir, SMALL);
    for (let i = 0; i < 4; i++) add(c, makeBlock(c, a.addr));
    for (const x of c.blocks.slice(1, 9)) add(rival, x); // the split comes after the blank line
    const branch = [0, 1, 2, 3].map(() => { const x = makeBlock(rival, b.addr); add(rival, x); return x; });
    assert.equal(c.tryReorg(structuredClone(branch), true).disconnected, 2);
    assert.equal(new Chain(dir, SMALL).tip.hash, c.tip.hash);
    for (let i = 0; i < 20; i++) assert.equal(add(c, makeBlock(c, a.addr, i < 5 ? [pay(a, b.addr, 1000, i)] : [])), null);
    const again = new Chain(dir, SMALL);
    assert.deepEqual([again.damaged, again.tip.hash], [false, c.tip.hash]);
    assert.equal(again.blocks[14].txs.length, 2);
  });

  test('changing what was read changes nothing in the chain', () => {
    const c = new Chain(tempDir(), { ...SMALL, packEvery: 1 });
    for (let i = 0; i < 30; i++) assert.equal(add(c, makeBlock(c, who().addr)), null);
    const before = JSON.stringify(c.blocks[2]);
    c.blocks[2].header.nonce = 99; c.blocks[2].txs[0].amount = 1;
    assert.equal(JSON.stringify(c.blocks[2]), before);
  });

  test('names and perks carry on after a block that could not be read for a moment', () => {
    const [a, b] = [who(), who()];
    const c = new Chain(tempDir(), SMALL);
    const seen: number[] = [];
    let fail = true;
    const f = new Follower<number>(c, { fresh: () => { seen.length = 0; return 0; }, get: () => 0, set: () => {}, apply: (x) => { if (fail && x.height === 8) throw new Error('locked'); seen.push(x.height); } });
    for (let i = 0; i < 3; i++) add(c, makeBlock(c, a.addr));
    for (let i = 0; i < 10; i++) assert.equal(add(c, makeBlock(c, a.addr, [pay(a, b.addr, 1000, i)])), null);
    assert.throws(() => f.sync(), /locked/);
    fail = false;
    f.sync();
    assert.deepEqual(seen, [4, 5, 6, 7, 8, 9, 10, 11, 12, 13], 'each once, in order');
  });
});
