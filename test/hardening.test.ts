// Fixes from the security review: big chain files, fork handling, sync limits, and the mempool under spam.
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { meetsTarget, powHashBytes, serializeHeader, type Block } from '../src/block.ts';
import { Chain, FUTURE_BLOCK } from '../src/chain.ts';
import { MAX_MEMPOOL, MAX_TXS_PER_BLOCK } from '../src/config.ts';
import { checkBatch } from '../src/p2p.ts';
import { txId } from '../src/tx.ts';
import { add, cleanupAll, grow, makeBlock, pay, stateOf, tempChain, tempDir, who } from './helpers.ts';

after(cleanupAll);

const dirOf = (c: Chain): string => (c as any).blocksFile.replace(/[\\/]blocks\.jsonl$/, '');
const fileOf = (c: Chain) => join(dirOf(c), 'blocks.jsonl');
const linesOf = (c: Chain) => readFileSync(fileOf(c), 'utf8').split('\n').filter(Boolean);

describe('chain file', () => {
  test('blocks bigger than the read buffer, and a file over 4 MB, load correctly', () => {
    const dir = tempDir();
    const c = tempChain(dir);
    const a = who(), b = who();
    grow(c, a.addr, 1);
    let nonce = 0;
    // Full blocks are about 460 KB each: ten of them make a file past the 4 MB read buffer, with a block across its edge.
    for (let k = 0; k < 10; k++) {
      const txs = Array.from({ length: MAX_TXS_PER_BLOCK - 1 }, () => pay(a, b.addr, 1, nonce++, { memo: 'x'.repeat(80) }));
      assert.equal(add(c, makeBlock(c, b.addr, txs)), null);
    }
    grow(c, a.addr, 2);
    assert.ok(statSync(fileOf(c)).size > 4_300_000, 'ten full blocks are bigger than the 4 MB read buffer');
    assert.deepEqual(stateOf(new Chain(dir)), { ...stateOf(c), mempool: '' });
  });

  test('a fork cuts the file back to the split and saves the new branch, without rewriting it all', () => {
    const a = tempChain(), b = tempChain();
    const m = who();
    for (const blk of grow(a, m.addr, 5)) assert.equal(add(b, blk), null);
    grow(a, who().addr, 2);
    const branch = grow(b, who().addr, 3);
    assert.equal(a.tryReorg(structuredClone(branch), true).error, undefined);
    assert.deepEqual(linesOf(a).map((l) => Chain.hashOf(JSON.parse(l))), b.blocks.slice(1).map((x) => x.hash));
    assert.equal(new Chain(dirOf(a)).tip.hash, b.tip.hash);
    // and the chain keeps growing normally afterwards
    grow(a, who().addr, 2);
    assert.equal(new Chain(dirOf(a)).height, a.height);
  });

  test('a failed fork puts our own blocks back in the file', () => {
    const a = tempChain(), b = tempChain();
    for (const blk of grow(a, who().addr, 4)) assert.equal(add(b, blk), null);
    grow(a, who().addr, 2);
    const before = readFileSync(fileOf(a), 'utf8');
    const branch = grow(b, who().addr, 4);
    branch[2] = { ...branch[2], txs: [{ ...branch[2].txs[0], amount: 1 }] }; // breaks the rules
    assert.equal(a.tryReorg(structuredClone(branch), true).invalid, true);
    assert.equal(readFileSync(fileOf(a), 'utf8'), before);
  });
});

describe('forks and clocks', () => {
  test('a branch dated slightly ahead of our clock is "try later", not proof of a bad peer', () => {
    const a = tempChain(), b = tempChain();
    for (const blk of grow(a, who().addr, 3)) assert.equal(add(b, blk), null);
    grow(a, who().addr, 1);
    const before = stateOf(a);
    // their clock runs 5 minutes ahead of ours
    const branch: Block[] = [];
    for (let i = 0; i < 2; i++) {
      const blk = makeBlock(b, who().addr, [], { time: Math.floor(Date.now() / 1000) + 300 + i });
      assert.equal(b.addBlock(structuredClone(blk), { persist: false, checkClock: false, checkPow: false }), null);
      branch.push(blk);
    }
    const r = a.tryReorg(structuredClone(branch), true);
    assert.match(r.error!, new RegExp(FUTURE_BLOCK));
    assert.equal(r.later, true);
    assert.notEqual(r.invalid, true);
    assert.deepEqual(stateOf(a), before);
  });
});

describe('sync batches', () => {
  /** A block with real (easy) proof of work on top of `c`. */
  function mined(c: Chain, extra: (b: any) => void = () => {}) {
    const b: any = makeBlock(c, who().addr);
    extra(b);
    while (!meetsTarget(powHashBytes(serializeHeader(b.header)).toString('hex'), b.header.bits)) b.header.nonce++;
    return b;
  }

  test('junk padded into synced blocks is stripped before it is kept', async () => {
    const c = tempChain();
    const b = mined(c);
    b.junk = 'x'.repeat(100_000);
    b.txs[0].junk = [[[]]];
    const r = await checkBatch([b], c.tip.hash);
    assert.ok(!('problem' in r));
    assert.equal((r.blocks[0] as any).junk, undefined);
    assert.equal((r.blocks[0].txs[0] as any).junk, undefined);
    assert.ok(r.bytes < 1000);
    assert.equal(txId(r.blocks[0].txs[0]), txId(b.txs[0]));
    assert.equal(add(c, r.blocks[0]), null, 'the stripped block is still the same valid block');
  });

  test('blocks with too many transactions are refused before download continues', async () => {
    const c = tempChain();
    const b = mined(c, (x) => { x.txs = Array.from({ length: MAX_TXS_PER_BLOCK + 1 }, () => []); });
    assert.deepEqual(await checkBatch([b], c.tip.hash), { problem: 'bad transaction count' });
  });

  test('blocks that do not link up, or lack proof of work, are refused', async () => {
    const c = tempChain();
    const b = mined(c);
    assert.deepEqual(await checkBatch([b], 'ab'.repeat(32)), { problem: 'does not follow on from the last batch' });
    assert.deepEqual(await checkBatch([b, b], b.header.prevHash), { problem: 'blocks out of order' });
    const lazy = makeBlock(c, who().addr);
    while (meetsTarget(powHashBytes(serializeHeader(lazy.header)).toString('hex'), lazy.header.bits)) lazy.header.nonce++;
    assert.deepEqual(await checkBatch([lazy], c.tip.hash), { problem: 'proof of work does not meet the target' });
  });
});

describe('mempool under spam', () => {
  function full() {
    const c = tempChain();
    const a = who();
    grow(c, a.addr, 4);
    // Fill the pool with cheap junk entries from many senders (inserted directly: signing 10,000 is slow).
    for (let i = 0; i < MAX_MEMPOOL; i++) c.mempool.set(`junk${i}`, { from: `junk-sender-${i}`, to: a.addr, amount: 1, fee: 1000, nonce: 0, memo: '', sig: '' });
    return { c, a };
  }

  test('when full, a better-paying payment bumps the cheapest one', () => {
    const { c, a } = full();
    const r = c.submitTx(pay(a, who().addr, 1000, 0, { fee: 20_000 }));
    assert.ok('txid' in r, JSON.stringify(r));
    assert.equal(c.mempool.size, MAX_MEMPOOL);
  });

  test('when full, a payment that pays no more than the cheapest is turned away', () => {
    const { c, a } = full();
    assert.deepEqual(c.submitTx(pay(a, who().addr, 1000, 0, { fee: 1000 })), { error: 'mempool is full' });
  });

  test('blocks take the best-paying payments first, keeping each sender\'s in order', () => {
    const c = tempChain();
    const a = who(), b = who();
    grow(c, a.addr, 4);
    grow(c, b.addr, 4);
    const a0 = pay(a, b.addr, 1, 0, { fee: 1000 });
    const a1 = pay(a, b.addr, 1, 1, { fee: 90_000 });
    const b0 = pay(b, a.addr, 1, 0, { fee: 50_000 });
    for (const tx of [a0, a1, b0]) assert.ok('txid' in c.submitTx(tx));
    const t = c.createTemplate(who().addr);
    assert.ok(!('error' in t));
    const block = (c as any).templates.get(t.id).block as Block;
    assert.deepEqual(block.txs.slice(1).map(txId), [b0, a0, a1].map(txId));
  });
});

test('tunnel: the real visitor address is used only for connections from this PC', async () => {
  const { callerIp } = await import('../src/netguard.ts');
  const req = (from: string, cf?: string, host = 'quiet-river-sample-name.trycloudflare.com') =>
    ({ socket: { remoteAddress: from }, headers: { host, ...(cf ? { 'cf-connecting-ip': cf } : {}) } });
  assert.equal(callerIp(req('127.0.0.1', '2a00:1:2::5')), '2a00:1:2::5');
  assert.equal(callerIp(req('::1', '81.2.3.4')), '81.2.3.4');
  assert.equal(callerIp(req('::ffff:127.0.0.1', '81.2.3.4')), '81.2.3.4');
  // Anyone else claiming to be someone else is ignored.
  assert.equal(callerIp(req('81.2.3.4', '192.168.1.5')), '81.2.3.4');
  assert.equal(callerIp(req('192.168.1.9', '127.0.0.1')), '192.168.1.9');
  // A page in this PC's browser reaching the node by DNS rebinding comes under its own name: not believed.
  assert.equal(callerIp(req('127.0.0.1', '81.2.3.4', 'evil.example')), '127.0.0.1');
  assert.equal(callerIp(req('127.0.0.1', '81.2.3.4', 'x.trycloudflare.com.evil.example')), '127.0.0.1');
  assert.equal(callerIp(req('127.0.0.1', '81.2.3.4', '127.0.0.1:7778')), '127.0.0.1');
  // Junk in the header is ignored too.
  assert.equal(callerIp(req('127.0.0.1', 'not an ip')), '127.0.0.1');
  assert.equal(callerIp(req('127.0.0.1')), '127.0.0.1');
});
