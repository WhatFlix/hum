// The chain watch, miners' mottoes, and the checkpoint tool.
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { findCheckpoints } from '../src/checkpoints.ts';
import { COIN } from '../src/config.ts';
import { confirmationsFor } from '../src/perks.ts';
import { cleanLine, cleanMotto, MOTTO_MAX } from '../src/social.ts';
import { txId } from '../src/tx.ts';
import { NOTABLE_DEPTH, Watch, type ReorgNote } from '../src/watch.ts';
import { add, cleanupAll, grow, makeBlock, pay, tempChain, tempDir, who } from './helpers.ts';

after(cleanupAll);

/** Two chains sharing four blocks mined by `payer`. */
function twins() {
  const payer = who(), shop = who();
  const c = tempChain(), rival = tempChain();
  for (const b of grow(c, payer.addr, 4)) assert.equal(add(rival, b), null);
  return { c, rival, payer, shop };
}

describe('chain watch', () => {
  test('coins spent twice: the payment taken back is reported, to the person it was for', () => {
    const { c, rival, payer, shop } = twins();
    const w = new Watch(c);
    const told: ReorgNote[] = [];
    w.onNotable = (n) => told.push(n);
    const paid = pay(payer, shop.addr, COIN, 0);
    assert.equal(add(c, makeBlock(c, who().addr, [paid])), null);
    // The payer mines another branch in which the same coins go back to themselves.
    const theft = makeBlock(rival, payer.addr, [pay(payer, who().addr, COIN, 0)]);
    assert.equal(add(rival, theft), null);
    const branch = [theft, ...grow(rival, payer.addr, 1)];
    assert.equal(c.tryReorg(structuredClone(branch), true).error, undefined);
    assert.equal(told.length, 1);
    assert.deepEqual(told[0].reversed.map((p) => p.txid), [txId(paid)]);
    const report = w.report(new Set([shop.addr]), []);
    assert.equal(report.warnings[0].level, 'alert');
    assert.match(report.warnings[0].title, /1 payment to you was taken back/);
    assert.ok(!w.report(new Set([who().addr]), []).warnings.some((x) => x.level === 'alert'), 'nobody else is alarmed');
  });

  test('an ordinary fork whose payments survive raises nothing', () => {
    const { c, rival, payer, shop } = twins();
    const w = new Watch(c);
    w.onNotable = () => assert.fail('not worth telling');
    assert.equal(add(c, makeBlock(c, who().addr, [pay(payer, shop.addr, COIN, 0)])), null);
    assert.equal(c.tryReorg(structuredClone(grow(rival, who().addr, 2)), true).disconnected, 1);
    assert.equal(w.recent()[0].reversed.length, 0, 'the payment is waiting to be mined again');
    assert.equal(c.mempool.size, 1);
    assert.ok(w.report(new Set([shop.addr]), []).warnings.every((x) => x.level === 'info'));
  });

  test('a deep fork makes the till wait longer for a day, except for small change', () => {
    const { c, rival } = twins();
    const w = new Watch(c);
    grow(c, who().addr, NOTABLE_DEPTH);
    assert.equal(c.tryReorg(structuredClone(grow(rival, who().addr, NOTABLE_DEPTH + 1)), true).error, undefined);
    assert.equal(w.deepest(), NOTABLE_DEPTH);
    assert.equal(confirmationsFor(COIN, w.deepest()), 1);
    assert.equal(confirmationsFor(2 * COIN, w.deepest()), 6 + NOTABLE_DEPTH);
    assert.equal(confirmationsFor(20 * COIN, 1e6), 30 + 360, 'never more than half an hour extra');
    assert.equal(w.deepest(Date.now() + 25 * 3_600_000), 0);
  });

  test('says who mines most, and which nodes will be left behind', () => {
    const c = tempChain();
    const big = who();
    grow(c, big.addr, 90);
    grow(c, who().addr, 30);
    const r = new Watch(c).report(new Set(), [{ connected: true, ready: false }, { connected: true, ready: true }, { connected: false, ready: false }]);
    assert.equal(r.miners[0].address, big.addr);
    assert.equal(r.miners[0].part, 0.75);
    assert.ok(r.warnings.some((x) => /75%/.test(x.title)));
    assert.ok(r.warnings.some((x) => /1 connected node needs a newer Groat/.test(x.title)));
  });
});

describe('mottoes', () => {
  test('are struck into the block reward and accepted by every node', () => {
    const c = tempChain();
    const t = c.createTemplate(who().addr, false, 'Money made common');
    assert.ok(!('error' in t));
    const b = makeBlock(c, who().addr);
    b.txs[0].memo = 'Money made common';
    const fixed = makeBlock(c, b.txs[0].to, [], {});
    fixed.txs[0].memo = 'Money made common';
    fixed.header.merkleRoot = txId(fixed.txs[0]);
    assert.equal(add(c, fixed), null);
    assert.equal(c.coinbaseAt(1).memo, 'Money made common');
  });

  test('are one clean line, never cut through an emoji', () => {
    assert.equal(cleanMotto('  two\nlines\t here '), 'two lines here');
    assert.equal(cleanMotto('safe\u202egnp.exe\u0000'), 'safegnp.exe');
    assert.equal(cleanMotto(undefined), '');
    assert.equal(cleanMotto('👨‍👩‍👧'), '👨‍👩‍👧');
    const long = cleanMotto('x'.repeat(MOTTO_MAX - 1) + '🦊🦊');
    assert.equal(long, 'x'.repeat(MOTTO_MAX - 1));
  });

  test('stranger text loses hidden marks, leftover joiners, and piles of accents', () => {
    assert.equal(cleanLine('pay\u200b me'), 'pay me');
    assert.equal(cleanLine('safe\u202egnp.exe'), 'safegnp.exe');
    assert.equal(cleanLine('\u0301\u0301hello'), 'hello');
    assert.equal(cleanLine('e\u0301\u0301\u0301'), 'e\u0301\u0301');
    assert.equal(cleanLine('🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}'), '🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}');
    assert.equal(cleanMotto('a\u200db'), 'ab');
  });
});

describe('checkpoint tool', () => {
  test('lists old enough blocks, and ignores a half-written last line', async () => {
    const dir = tempDir();
    const c = tempChain(dir);
    grow(c, who().addr, 25);
    const file = join(dir, 'blocks.jsonl');
    appendFileSync(file, '{"height":26,"head');
    const { height, found } = await findCheckpoints(file, 10, 5, []);
    assert.equal(height, 25);
    assert.deepEqual(found, [[10, c.blocks[10].hash], [20, c.blocks[20].hash]]);
    await assert.rejects(findCheckpoints(file, 10, 5, [[10, 'f'.repeat(64)]]), /not the real chain/);
  });
});
