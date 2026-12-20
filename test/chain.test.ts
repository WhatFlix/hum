// Consensus rules: what makes a block and a payment valid, replays, difficulty, forks and reloading.
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { bitsToTarget } from '../src/block.ts';
import { blockReward, Chain, START_BITS } from '../src/chain.ts';
import { CHAIN_ID, COIN, MAX_ADJUST, MAX_PENDING_PER_SENDER, MAX_TARGET, MIN_RELAY_FEE, RETARGET_INTERVAL } from '../src/config.ts';
import { txId, txPayload } from '../src/tx.ts';
import { add, cleanupAll, FEE, grow, makeBlock, pay, stateOf, tempChain, tempDir, who } from './helpers.ts';

after(cleanupAll);

describe('blocks', () => {
  test('a fresh chain starts at genesis with nothing pre-mined', () => {
    const c = tempChain();
    assert.equal(c.height, 0);
    assert.equal(c.supply, 0);
    assert.equal(c.accounts.size, 0);
  });

  test('mining a block pays the miner the block reward', () => {
    const c = tempChain();
    const m = who();
    grow(c, m.addr, 3);
    assert.equal(c.height, 3);
    assert.equal(c.accounts.get(m.addr)?.balance, 3 * blockReward(1));
    assert.equal(c.supply, 3 * blockReward(1));
    assert.equal(blockReward(1), COIN / 2);
  });

  test('the coinbase must pay exactly the reward plus fees', () => {
    const c = tempChain();
    const m = who();
    assert.match(add(c, makeBlock(c, m.addr, [], { coinbaseAmount: blockReward(1) + 1 }))!, /wrong amount/);
    assert.match(add(c, makeBlock(c, m.addr, [], { coinbaseAmount: blockReward(1) - 1 }))!, /wrong amount/);
    assert.equal(add(c, makeBlock(c, m.addr)), null);
  });

  test('the coinbase nonce must be the block height (no two identical coinbases)', () => {
    const c = tempChain();
    assert.match(add(c, makeBlock(c, who().addr, [], { coinbaseNonce: 7 }))!, /coinbase nonce/);
  });

  test('header checks: prev hash, merkle root, difficulty, version', () => {
    const c = tempChain();
    const m = who().addr;
    assert.match(add(c, makeBlock(c, m, [], { prevHash: 'ab'.repeat(32) }))!, /stale/);
    assert.match(add(c, makeBlock(c, m, [], { merkle: 'cd'.repeat(32) }))!, /merkle/);
    assert.match(add(c, makeBlock(c, m, [], { bits: START_BITS - 1 }))!, /difficulty/);
    const b = makeBlock(c, m);
    assert.match(add(c, { ...b, header: { ...b.header, version: 99 } })!, /version/);
    assert.equal(c.height, 0);
  });

  test('timestamps: must be after the median of the last 11, and not far in the future', () => {
    const c = tempChain();
    const m = who().addr;
    grow(c, m, 11);
    assert.match(add(c, makeBlock(c, m, [], { time: c.medianTimePast() }))!, /too early/);
    assert.match(add(c, makeBlock(c, m, [], { time: Math.floor(Date.now() / 1000) + 3600 }))!, /future/);
    assert.equal(add(c, makeBlock(c, m, [], { time: c.medianTimePast() + 1 })), null);
  });

  test('malformed blocks are refused without throwing', () => {
    const c = tempChain();
    for (const raw of [null, {}, { header: {} }, { header: { version: 2 }, txs: 'x' }, { header: makeBlock(c, who().addr).header, txs: [] }]) {
      assert.equal(typeof c.addBlock(raw as any, { persist: false, checkClock: true, checkPow: false }), 'string');
    }
    const b = makeBlock(c, who().addr);
    assert.equal(typeof c.addBlock({ ...b, txs: [{ from: { x: [[[1]]] } }] } as any, { persist: false, checkClock: true, checkPow: false }), 'string');
    assert.equal(c.height, 0);
  });
});

describe('payments', () => {
  function funded() {
    const c = tempChain();
    const a = who();
    grow(c, a.addr, 4); // 2 GROAT
    return { c, a };
  }

  test('a signed payment moves coins; the fee goes to the miner', () => {
    const { c, a } = funded();
    const b = who(), m = who();
    const tx = pay(a, b.addr, COIN, 0);
    assert.equal(add(c, makeBlock(c, m.addr, [tx])), null);
    assert.equal(c.accounts.get(a.addr)!.balance, 2 * COIN - COIN - FEE);
    assert.equal(c.accounts.get(a.addr)!.nonce, 1);
    assert.equal(c.accounts.get(b.addr)!.balance, COIN);
    assert.equal(c.accounts.get(m.addr)!.balance, blockReward(5) + FEE);
  });

  test('a payment cannot be replayed, in a later block or the same one', () => {
    const { c, a } = funded();
    const b = who();
    const tx = pay(a, b.addr, COIN / 4, 0);
    assert.equal(add(c, makeBlock(c, a.addr, [tx])), null);
    assert.match(add(c, makeBlock(c, a.addr, [tx]))!, /bad nonce/);
    assert.deepEqual(c.submitTx(tx), { error: 'transaction already known' });
    const { c: c2, a: a2 } = funded();
    const tx2 = pay(a2, b.addr, COIN / 4, 0);
    assert.match(add(c2, makeBlock(c2, a2.addr, [tx2, tx2]))!, /duplicate/);
  });

  test('forged or altered payments are refused', () => {
    const { c, a } = funded();
    const thief = who();
    const tx = pay(a, thief.addr, COIN / 2, 0);
    assert.match(add(c, makeBlock(c, thief.addr, [{ ...tx, amount: COIN }]))!, /bad signature/);
    assert.match(add(c, makeBlock(c, thief.addr, [{ ...tx, to: who().addr }]))!, /bad signature/);
    // signing someone else's account with your own key
    const fake = pay(thief, a.addr, 1, 0);
    assert.match(add(c, makeBlock(c, thief.addr, [{ ...fake, from: a.kp.publicKey }]))!, /bad signature/);
  });

  test('no overspending, no overflow, no zero or negative amounts', () => {
    const { c, a } = funded();
    const b = who().addr;
    assert.match(add(c, makeBlock(c, a.addr, [pay(a, b, 2 * COIN, 0)]))!, /insufficient/); // plus fee is too much
    assert.match(add(c, makeBlock(c, a.addr, [pay(a, b, Number.MAX_SAFE_INTEGER, 0)]))!, /insufficient/);
    assert.match(add(c, makeBlock(c, a.addr, [pay(a, b, 0, 0)]))!, /positive/);
    assert.match(add(c, makeBlock(c, a.addr, [pay(a, b, -5, 0)]))!, /invalid amount/);
    assert.match(add(c, makeBlock(c, a.addr, [pay(a, b, 1.5, 0)]))!, /invalid amount/);
    // two payments in one block that together overspend
    assert.match(add(c, makeBlock(c, a.addr, [pay(a, b, COIN, 0), pay(a, b, COIN, 1)]))!, /insufficient/);
    assert.equal(c.accounts.get(a.addr)!.balance, 2 * COIN);
  });

  test('paying yourself only costs the fee', () => {
    const { c, a } = funded();
    assert.equal(add(c, makeBlock(c, who().addr, [pay(a, a.addr, COIN, 0)])), null);
    assert.equal(c.accounts.get(a.addr)!.balance, 2 * COIN - FEE);
  });

  test('the signed bytes include the chain id (no replay from another chain)', () => {
    const { a } = funded();
    const tx = pay(a, who().addr, 1, 0);
    assert.equal(JSON.parse(txPayload(tx).toString())[0], CHAIN_ID);
    assert.notEqual(txId(tx), txId({ ...tx, memo: 'x' }));
  });
});

describe('mempool', () => {
  test('pending payments chain by nonce, then clear once mined', () => {
    const c = tempChain();
    const a = who(), b = who();
    grow(c, a.addr, 4);
    assert.ok('txid' in c.submitTx(pay(a, b.addr, 1000, 0)));
    assert.equal(c.pendingNonce(a.addr), 1);
    assert.ok('txid' in c.submitTx(pay(a, b.addr, 1000, 1)));
    assert.match((c.submitTx(pay(a, b.addr, 1000, 5)) as any).error, /bad nonce/);
    const t = c.createTemplate(who().addr);
    assert.ok(!('error' in t) && t.txCount === 3);
    assert.equal(add(c, makeBlock(c, who().addr, [...c.mempool.values()])), null);
    assert.equal(c.mempool.size, 0);
  });

  test('spam guards: minimum fee and a cap per sender', () => {
    const c = tempChain();
    const a = who(), b = who();
    grow(c, a.addr, 4);
    assert.match((c.submitTx(pay(a, b.addr, 1000, 0, { fee: MIN_RELAY_FEE - 1 })) as any).error, /fee too low/);
    for (let i = 0; i < MAX_PENDING_PER_SENDER; i++) assert.ok('txid' in c.submitTx(pay(a, b.addr, 1000, i)), `tx ${i}`);
    assert.match((c.submitTx(pay(a, b.addr, 1000, MAX_PENDING_PER_SENDER)) as any).error, /too many/);
  });

  test('a mined payment that conflicts with a pending one removes the pending one', () => {
    const c = tempChain();
    const a = who(), b = who();
    grow(c, a.addr, 4);
    assert.ok('txid' in c.submitTx(pay(a, b.addr, 1000, 0)));
    assert.equal(add(c, makeBlock(c, a.addr, [pay(a, b.addr, 2000, 0)])), null);
    assert.equal(c.mempool.size, 0);
  });
});

describe('difficulty', () => {
  test('stays put until the first retarget, then follows block speed within 4x', () => {
    const c = tempChain();
    const m = who().addr;
    grow(c, m, 2 * RETARGET_INTERVAL - 1, 1); // blocks 1 s apart: 5x too fast
    assert.equal(c.tip.header.bits, START_BITS);
    const next = c.expectedBits(c.height + 1);
    const ratio = Number(bitsToTarget(START_BITS) * 1000n / bitsToTarget(next)) / 1000;
    assert.ok(Math.abs(ratio - MAX_ADJUST) < 0.01, `harder by ${ratio}x, capped at ${MAX_ADJUST}x`);
  });

  test('slow blocks make it easier, but never easier than the maximum target', () => {
    const c = tempChain();
    const m = who().addr;
    grow(c, m, 2 * RETARGET_INTERVAL - 1, 120); // 24x too slow; stays behind the real clock
    const next = c.expectedBits(c.height + 1);
    assert.ok(bitsToTarget(next) > bitsToTarget(START_BITS));
    assert.ok(bitsToTarget(next) <= MAX_TARGET);
  });

  test('a block with the old difficulty after a retarget is refused', () => {
    const c = tempChain();
    const m = who().addr;
    grow(c, m, 2 * RETARGET_INTERVAL - 1, 1);
    assert.match(add(c, makeBlock(c, m, [], { bits: START_BITS }))!, /difficulty/);
  });
});

describe('forks', () => {
  /** Two chains sharing the first `shared` blocks. */
  function twins(shared: number) {
    const a = tempChain(), b = tempChain();
    const m = who();
    for (const blk of grow(a, m.addr, shared)) assert.equal(add(b, blk), null);
    return { a, b, m };
  }

  test('a branch with more work replaces ours; balances and supply follow it', () => {
    const { a, b, m } = twins(4);
    const alice = who(), bob = who();
    // our side: m pays alice, mined by alice
    assert.equal(add(a, makeBlock(a, alice.addr, [pay(m, alice.addr, COIN, 0)])), null);
    // their side: 3 blocks to bob
    const branch = grow(b, bob.addr, 3, 6);
    const r = a.tryReorg(structuredClone(branch), true);
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.disconnected, 1);
    assert.equal(a.tip.hash, b.tip.hash);
    assert.equal(stateOf(a).accounts, stateOf(b).accounts);
    assert.equal(a.accounts.get(alice.addr), undefined); // her reward and payment are gone with our block
    assert.equal(a.accounts.get(bob.addr)!.balance, 3 * blockReward(5));
    assert.equal(a.supply, b.supply);
    // m's payment to alice is back in the mempool, waiting to be mined again
    assert.equal(r.restored!.length, 1);
    assert.equal(a.mempool.size, 1);
  });

  test('a branch with equal or less work is refused and changes nothing', () => {
    const { a, b } = twins(4);
    grow(a, who().addr, 2);
    const before = stateOf(a);
    const branch = grow(b, who().addr, 2);
    assert.match(a.tryReorg(structuredClone(branch), true).error!, /more work/);
    assert.deepEqual(stateOf(a), before);
  });

  test('a heavier branch with a bad block in it leaves our chain exactly as it was', () => {
    const { a, b, m } = twins(4);
    grow(a, who().addr, 1);
    assert.ok('txid' in a.submitTx(pay(m, who().addr, 1000, 0)));
    const before = stateOf(a);
    const branch = grow(b, who().addr, 3);
    branch[1] = { ...branch[1], txs: [{ ...branch[1].txs[0], amount: 999 * COIN }] }; // greedy coinbase
    const r = a.tryReorg(structuredClone(branch), true);
    assert.equal(r.invalid, true);
    assert.deepEqual(stateOf(a), before);
    // and it survives a restart the same way
    assert.equal(new Chain(dirOf(a)).tip.hash, before.tip);
  });

  test('without real proof of work a heavier branch is refused and changes nothing', () => {
    const { a, b } = twins(4);
    grow(a, who().addr, 1);
    const before = stateOf(a);
    const r = a.tryReorg(structuredClone(grow(b, who().addr, 3)));
    assert.match(r.error!, /proof of work/);
    assert.deepEqual(stateOf(a), before);
  });

  test('branches that do not attach, or are malformed, are refused', () => {
    const c = tempChain();
    grow(c, who().addr, 2);
    assert.match(c.tryReorg([]).error!, /no blocks/);
    assert.match(c.tryReorg([{ header: { prevHash: 'ff'.repeat(32), bits: 1 } }]).error!, /attach/);
    assert.equal(c.tryReorg([{ header: { prevHash: c.blocks[1].hash, bits: 'x' } }]).invalid, true);
    assert.equal(c.height, 2);
  });
});

/** The data folder a test chain was opened from. */
const dirOf = (c: Chain): string => (c as any).blocksFile.replace(/[\\/]blocks\.jsonl$/, '');

describe('saving and reloading', () => {
  test('a restart rebuilds the same chain and balances', () => {
    const dir = tempDir();
    const c = tempChain(dir);
    const a = who(), b = who();
    grow(c, a.addr, 5);
    assert.equal(add(c, makeBlock(c, a.addr, [pay(a, b.addr, COIN, 0)])), null);
    const again = new Chain(dir);
    assert.deepEqual(stateOf(again), { ...stateOf(c), mempool: '' });
  });

  test('a block cut off by a power cut is dropped and the rest kept', () => {
    const dir = tempDir();
    const c = tempChain(dir);
    grow(c, who().addr, 6);
    const file = join(dir, 'blocks.jsonl');
    const text = readFileSync(file, 'utf8');
    writeFileSync(file, text.slice(0, text.length - 40)); // last block half written
    const again = new Chain(dir);
    assert.equal(again.height, 5);
    assert.equal(again.tip.hash, c.blocks[5].hash);
  });

  test('zero bytes left by a power cut are handled', () => {
    const dir = tempDir();
    const c = tempChain(dir);
    grow(c, who().addr, 3);
    appendFileSync(join(dir, 'blocks.jsonl'), Buffer.alloc(300));
    assert.equal(new Chain(dir).height, 3);
  });

  test('a reorg is saved, so a restart lands on the new branch', () => {
    const a = tempChain(), b = tempChain();
    const m = who();
    for (const blk of grow(a, m.addr, 3)) assert.equal(add(b, blk), null);
    grow(a, who().addr, 1);
    const branch = grow(b, who().addr, 2);
    assert.equal(a.tryReorg(structuredClone(branch), true).error, undefined);
    assert.equal(new Chain(dirOf(a)).tip.hash, b.tip.hash);
  });
});
