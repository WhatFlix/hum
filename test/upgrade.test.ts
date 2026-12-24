// The "steady" upgrade: difficulty that follows every block, clocks that can't run backwards, and a wait on fresh coins.
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { bitsToTarget, targetToBits, workForBits } from '../src/block.ts';
import { Chain, emaBits, MAX_BITS, retargetBits, START_BITS } from '../src/chain.ts';
import { CHECKPOINTS, COIN, COINBASE_MATURITY, EMA_HALFLIFE, EMA_MAX_GAP, MAX_FUTURE_DRIFT, MAX_TARGET, UPGRADE_HEIGHT } from '../src/config.ts';
import { add, cleanupAll, grow, makeBlock, pay, stateOf, tempChain, tempDir, who } from './helpers.ts';

after(cleanupAll);
const upgraded = (at: number, dir = tempDir()) => new Chain(dir, { upgradeHeight: at });
const ratio = (a: number, b: number) => Number((bitsToTarget(a) * 1_000_000n) / bitsToTarget(b)) / 1e6;

describe('difficulty from the upgrade on', () => {
  test('an on-time block changes nothing; a late one eases the next, an early one hardens it', () => {
    assert.ok(Math.abs(ratio(emaBits(START_BITS, 5), START_BITS) - 1) < 1e-3);
    assert.ok(Math.abs(ratio(emaBits(START_BITS, 5 + EMA_HALFLIFE), START_BITS) - 2) < 1e-2, 'one half-life late: twice as easy');
    assert.ok(Math.abs(ratio(emaBits(START_BITS, 0), START_BITS) - 2 ** (-5 / EMA_HALFLIFE)) < 1e-3);
  });

  test('one block can never ease it more than the capped gap allows, nor past the easiest target', () => {
    assert.equal(emaBits(START_BITS, 10 ** 9), emaBits(START_BITS, EMA_MAX_GAP));
    assert.ok(ratio(emaBits(START_BITS, 10 ** 9), START_BITS) < 4);
    assert.equal(emaBits(MAX_BITS, 300), MAX_BITS);
    assert.ok(bitsToTarget(emaBits(MAX_BITS, 300)) <= MAX_TARGET);
  });

  test('a negative gap counts as zero, and the hardest target stays a real one', () => {
    assert.equal(emaBits(START_BITS, -5000), emaBits(START_BITS, 0));
    assert.ok(bitsToTarget(emaBits(targetToBits(1n), 0)) >= 1n);
  });

  test('known answers, so every computer and every future version agrees', () => {
    assert.deepEqual([0, 1, 4, 5, 6, 30, 120, 300].map((g) => emaBits(0x1f0fffff, g).toString(16)), KNOWN);
  });

  test('it settles where blocks take 5 seconds, whatever the mining power, from either side', () => {
    for (const start of [START_BITS, targetToBits(MAX_TARGET >> 24n)]) {
      const power = 20_000; // guesses a second
      let bits = start;
      for (let i = 0; i < 3000; i++) bits = emaBits(bits, Math.round(Number(workForBits(bits)) / power));
      const seconds = Number(workForBits(bits)) / power;
      assert.ok(seconds > 4 && seconds < 6, `${seconds} s a block`);
    }
  });

  test('old rules before the upgrade height, new ones from it, on the same chain', () => {
    const c = upgraded(30);
    grow(c, who().addr, 28, 60);
    assert.equal(c.expectedBits(29), START_BITS, 'still the old rule: nothing until block 40');
    grow(c, who().addr, 1, 60);
    assert.equal(c.expectedBits(30), emaBits(START_BITS, 60));
    grow(c, who().addr, 10, 60);
    assert.equal(c.height, 39);
    assert.equal(c.expectedBits(40), retargetBits(40, (h) => c.blocks[h].header, 30));
  });

  test('the real upgrade is ahead of every checkpoint', () => {
    assert.ok(UPGRADE_HEIGHT > Math.max(...CHECKPOINTS.map(([h]) => h)));
  });
});
// Worked out separately (in Python) from the formula in emaBits.
const KNOWN = ['1f0fa29f', '1f0fb527', '1f0fed27', '1f0fffff', '1f1012fe', '1f11f5fe', '1f1b392e', '1f3e8a7c'];

describe('clocks', () => {
  test('from the upgrade on a block cannot be dated before the one it builds on', () => {
    for (const [at, refused] of [[1000, false], [15, true]] as const) {
      const c = upgraded(at);
      grow(c, who().addr, 20);
      const err = add(c, makeBlock(c, who().addr, [], { time: c.tip.header.time - 1 }));
      if (refused) assert.match(err!, /too early/);
      else assert.equal(err, null, 'fine under the old rules');
    }
  });

  test('after a block dated ahead of our clock, our own next block is still a valid one', () => {
    const c = upgraded(1);
    grow(c, who().addr, 12);
    const ahead = Math.floor(Date.now() / 1000) + MAX_FUTURE_DRIFT - 5;
    assert.equal(add(c, makeBlock(c, who().addr, [], { time: ahead })), null);
    const t = c.createTemplate(who().addr);
    assert.ok(!('error' in t));
    assert.equal(Buffer.from(t.header, 'hex').readUInt32BE(68), ahead);
  });
});

describe('freshly mined coins', () => {
  test('wait 100 blocks, then can be spent; coins received do not wait', () => {
    const c = upgraded(1);
    const miner = who(), friend = who(), other = who();
    grow(c, miner.addr, 1);
    const spend = pay(miner, friend.addr, COIN / 10, 0);
    assert.match(add(c, makeBlock(c, other.addr, [spend]))!, /freshly mined/);
    assert.match((c.submitTx(spend) as any).error, /freshly mined/);
    grow(c, other.addr, COINBASE_MATURITY - 1);
    assert.equal(c.maturing(miner.addr), COIN / 2);
    grow(c, other.addr, 1);
    assert.equal(c.maturing(miner.addr), 0);
    assert.equal(add(c, makeBlock(c, other.addr, [spend])), null);
    assert.equal(add(c, makeBlock(c, other.addr, [pay(friend, other.addr, COIN / 20, 0)])), null, 'received coins spend at once');
  });

  test('before the upgrade nothing waits', () => {
    const c = tempChain();
    const miner = who();
    grow(c, miner.addr, 1);
    assert.equal(c.maturing(miner.addr), 0);
    assert.equal(add(c, makeBlock(c, who().addr, [pay(miner, who().addr, COIN / 10, 0)])), null);
  });

  test('forks and restarts keep the count exactly right', () => {
    const dir = tempDir();
    const c = upgraded(1, dir), twin = upgraded(1);
    const a = who(), b = who();
    for (const [w, n] of [[a, 60], [b, 70], [a, 10]] as const) for (const blk of grow(c, w.addr, n)) assert.equal(add(twin, blk), null);
    const count = (x: Chain) => [x.maturing(a.addr), x.maturing(b.addr)];
    const before = count(c), state = stateOf(c);
    const sum = (x: Chain, who: string) => x.blocks.slice(-COINBASE_MATURITY).filter((blk) => blk.height && blk.txs[0].to === who).reduce((s, blk) => s + blk.txs[0].amount, 0);
    assert.deepEqual(before, [sum(c, a.addr), sum(c, b.addr)]);
    grow(c, a.addr, 3);
    assert.equal(c.tryReorg(structuredClone(grow(twin, b.addr, 5)), true).error, undefined);
    assert.deepEqual(count(c), count(twin));
    assert.deepEqual(count(c), [sum(c, a.addr), sum(c, b.addr)]);
    const again = upgraded(1, dir);
    assert.deepEqual(count(again), count(c));
    assert.equal(again.tip.hash, c.tip.hash);
    assert.notEqual(stateOf(c).tip, state.tip);
  });
});
