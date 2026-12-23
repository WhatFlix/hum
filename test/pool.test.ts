// The phone pool: shares are real work, blocks are split fairly, only confirmed blocks pay, payouts are safe.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { meetsTarget, powHashBytes, serializeHeader } from '../src/block.ts';
import { blockReward } from '../src/chain.ts';
import { CONFIRMS, MIN_SHARE_WORK, PAYOUT_FEE, PAYOUT_MIN, Pool } from '../src/pool.ts';
import { signTx } from '../src/tx.ts';
import { add, cleanupAll, grow, makeBlock, tempChain, tempDir, who } from './helpers.ts';

after(cleanupAll);

function setup() {
  const dir = tempDir();
  const c = tempChain(dir);
  const owner = who();
  const sent: { to: string; amount: number; txid: string }[] = [];
  let failPay = false;
  let locked = false;
  let tries = 0;
  const pool = new Pool({
    chain: c,
    file: join(dir, 'pool.json'),
    address: () => owner.addr,
    ready: () => !locked,
    pay: (to, amount, fee, memo) => {
      tries++;
      if (failPay) throw new Error('not enough coins');
      const tx = signTx({ from: owner.kp.publicKey, to, amount, fee, nonce: c.pendingNonce(owner.addr), memo }, owner.kp);
      const r = c.submitTx(tx);
      if ('error' in r) throw new Error(r.error);
      sent.push({ to, amount, txid: r.txid });
      return r.txid;
    },
  });
  pool.setEnabled(true);
  return { c, dir, owner, pool, sent, setFail: (v: boolean) => { failPay = v; }, setLocked: (v: boolean) => { locked = v; }, tries: () => tries };
}

/** Mines one block to `to` (including what's waiting in the mempool), then runs the pool's tick. */
function mineTo(s: ReturnType<typeof setup>, to: string, tick = true) {
  const txs = [...s.c.mempool.values()];
  assert.equal(add(s.c, makeBlock(s.c, to, txs)), null);
  if (tick) s.pool.tick([]);
}

describe('pool', () => {
  test('work in the last 10 minutes sets each member\'s part', () => {
    const { pool } = setup();
    const now = Date.now();
    pool.credit('a', 300, now);
    pool.credit('b', 100, now);
    pool.credit('c', 1000, now - 11 * 60_000); // too old
    const parts = pool.shares(now);
    assert.equal(parts.get('a'), 0.75);
    assert.equal(parts.get('b'), 0.25);
    assert.equal(parts.has('c'), false);
  });

  test('a pool block is split by work, and only pays once it has enough confirmations', () => {
    const s = setup();
    const phone = who().addr;
    s.pool.credit(s.owner.addr, 950);
    s.pool.credit(phone, 50);
    mineTo(s, s.owner.addr);
    assert.equal(s.pool.member(phone).pending, Math.floor(blockReward(1) * 0.05));
    assert.equal(s.pool.member(phone).owed, 0);
    for (let i = 0; i < CONFIRMS; i++) mineTo(s, who().addr); // blocks by others don't pay the pool
    assert.equal(s.pool.member(phone).pending, 0);
    assert.equal(s.pool.member(phone).owed, Math.floor(blockReward(1) * 0.05));
    assert.equal(s.pool.summary().members.find((m) => m.you)?.owed ?? 0, 0, 'the owner\'s part just stays at the mining address');
  });

  test('a pool block lost in a fork pays nobody', () => {
    const s = setup();
    const other = tempChain();
    const phone = who().addr;
    for (const b of grow(s.c, who().addr, 3)) assert.equal(add(other, b), null);
    s.pool.credit(phone, 100);
    mineTo(s, s.owner.addr);
    assert.ok(s.pool.member(phone).pending > 0);
    // a heavier branch without our block wins
    assert.equal(s.c.tryReorg(structuredClone(grow(other, who().addr, 3)), true).error, undefined);
    for (let i = 0; i < CONFIRMS; i++) mineTo(s, who().addr);
    assert.equal(s.pool.member(phone).owed, 0);
    assert.equal(s.pool.member(phone).pending, 0);
  });

  test('members are paid once they are owed enough, minus the fee, and it is remembered', () => {
    const s = setup();
    const phone = who().addr;
    grow(s.c, s.owner.addr, 4); // coins to pay with (mined before anyone else joined)
    s.pool.tick([]);
    s.pool.credit(phone, 1);
    s.pool.credit(s.owner.addr, 1); // phone gets half of each pool block: 0.25
    mineTo(s, s.owner.addr);
    for (let i = 0; i < CONFIRMS; i++) mineTo(s, who().addr);
    const owed = Math.floor(blockReward(1) / 2);
    assert.ok(owed >= PAYOUT_MIN);
    assert.equal(s.sent.length, 1);
    assert.equal(s.sent[0].amount, owed - PAYOUT_FEE);
    assert.equal(s.pool.member(phone).owed, 0);
    assert.equal(s.pool.member(phone).sending, owed - PAYOUT_FEE, 'it is on its way, not gone');
    for (let i = 0; i <= CONFIRMS; i++) mineTo(s, who().addr);
    assert.equal(s.pool.member(phone).sending, 0);
    assert.equal(s.c.accounts.get(phone)?.balance, owed - PAYOUT_FEE);
    assert.equal(s.pool.member(phone).paid, owed - PAYOUT_FEE);
    // after a restart (or power cut) the pool remembers what it paid
    const again = new Pool({ chain: s.c, file: join(s.dir, 'pool.json'), address: () => s.owner.addr, pay: () => { throw new Error('x'); } });
    assert.equal(again.member(phone).paid, owed - PAYOUT_FEE);
    assert.equal(again.enabled, true);
  });

  test('small amounts wait until they reach the payout minimum', () => {
    const s = setup();
    const phone = who().addr;
    s.pool.credit(phone, 1);
    s.pool.credit(s.owner.addr, 99); // 1% of 0.5 = 0.005, below 0.05
    mineTo(s, s.owner.addr);
    for (let i = 0; i < CONFIRMS; i++) mineTo(s, who().addr);
    assert.equal(s.sent.length, 0);
    assert.equal(s.pool.member(phone).owed, Math.floor(blockReward(1) / 100));
  });

  test('while the wallet is locked, what is owed waits without a try, and is paid once it is unlocked', () => {
    const s = setup();
    const phone = who().addr;
    s.pool.credit(phone, 100);
    s.setLocked(true);
    mineTo(s, s.owner.addr);
    grow(s.c, who().addr, CONFIRMS);
    for (let i = 0; i < 3; i++) s.pool.tick([]);
    assert.equal(s.tries(), 0);
    assert.equal(s.pool.member(phone).owed, blockReward(1));
    s.setLocked(false);
    s.pool.tick([]);
    assert.deepEqual(s.sent.map((p) => p.amount), [blockReward(1) - PAYOUT_FEE]);
  });

  test('a payout that can\'t be sent yet stays owed', () => {
    const s = setup();
    const phone = who().addr;
    s.setFail(true);
    s.pool.credit(phone, 1);
    mineTo(s, s.owner.addr);
    for (let i = 0; i < CONFIRMS; i++) mineTo(s, who().addr);
    assert.equal(s.sent.length, 0);
    assert.equal(s.pool.member(phone).owed, blockReward(1));
  });

  test('a payout that vanishes from the network is owed again', () => {
    const s = setup();
    const phone = who().addr;
    grow(s.c, s.owner.addr, 2);
    s.pool.tick([]);
    s.pool.credit(phone, 1);
    mineTo(s, s.owner.addr);
    for (let i = 0; i < CONFIRMS; i++) mineTo(s, who().addr, i < CONFIRMS - 1);
    s.pool.tick([]);
    assert.equal(s.sent.length, 1);
    s.c.mempool.clear(); // e.g. dropped after a restart
    s.pool.tick([], Date.now() + 4 * 60_000);
    assert.equal(s.sent.length, 2, 'paid again');
    assert.equal(s.sent[1].amount, s.sent[0].amount);
    assert.equal(s.pool.summary().payouts.filter((p) => p.status === 'failed').length, 1);
  });

  test('this PC\'s own miners count by their reported speed; miners paying elsewhere don\'t', () => {
    const s = setup();
    s.pool.tick([{ hashrate: 1000, address: s.owner.addr }, { hashrate: 5000, address: who().addr }], Date.now() + 2000);
    const parts = s.pool.shares(Date.now() + 2000);
    assert.equal(parts.size, 1);
    assert.equal(parts.get(s.owner.addr), 1);
  });

  test('switched off, the pool splits nothing', () => {
    const s = setup();
    s.pool.setEnabled(false);
    const phone = who().addr;
    s.pool.credit(phone, 1);
    mineTo(s, s.owner.addr);
    for (let i = 0; i < CONFIRMS; i++) mineTo(s, who().addr);
    assert.equal(s.pool.member(phone).owed, 0);
  });
});

/** Finds a share for template `t` (or the first nonce from `from`), checking hashes on this side. */
function findShare(c: any, t: any, target: string, from = 0) {
  const time = Buffer.from(t.header, 'hex').readUInt32BE(68);
  for (let nonce = from; ; nonce++) {
    const h = c.workHeader(t.id, time, nonce)!;
    if (BigInt('0x' + powHashBytes(serializeHeader(h)).toString('hex')) <= BigInt('0x' + target)) return { time, nonce, h };
  }
}

describe('pool shares', () => {
  test('a phone\'s reported speed is ignored: targets start at a slow phone\'s and stay between a share and a block', () => {
    const { pool, c } = setup();
    const bits = c.expectedBits(1);
    const block = BigInt('0x' + (c.createTemplate(who().addr, true) as any).target);
    const easiest = (1n << 256n) / BigInt(MIN_SHARE_WORK) - 1n;
    const start = BigInt('0x' + pool.shareTarget('honest', 30, bits));
    for (const rate of [0, 0.5, 100, 1e9, 1e300, 1e308, Infinity, NaN, -5]) {
      const t = BigInt('0x' + pool.shareTarget('phone-' + rate, rate, bits)); // never throws, whatever is claimed
      assert.equal(t, start, `rate ${rate} changes nothing`);
      assert.ok(t <= easiest && t >= block);
    }
  });

  test('a real share is credited once; a replay or a miss is refused', async () => {
    const { pool, c, owner } = setup();
    const phone = who().addr;
    const t = c.createTemplate(owner.addr, true);
    assert.ok(!('error' in t));
    const target = pool.shareTarget(phone, 0, t.bits);
    const time = Buffer.from(t.header, 'hex').readUInt32BE(68);
    let nonce = 0, miss = -1;
    for (;; nonce++) {
      const h = c.workHeader(t.id, time, nonce)!;
      const hit = BigInt('0x' + powHashBytes(serializeHeader(h)).toString('hex')) <= BigInt('0x' + target);
      if (!hit && miss < 0) miss = nonce;
      if (hit) break;
    }
    assert.equal(await pool.share(phone, c.workHeader(t.id, time, nonce)!, target), meetsTarget(powHashBytes(serializeHeader(c.workHeader(t.id, time, nonce)!)).toString('hex'), t.bits) ? 'block' : 'share');
    assert.ok((pool.shares().get(phone) ?? 0) > 0);
    assert.deepEqual(await pool.share(phone, c.workHeader(t.id, time, nonce)!, target), { error: 'share already counted' });
    assert.deepEqual(await pool.share(phone, c.workHeader(t.id, time, miss)!, target), { error: 'share does not meet its target' });
  });

  test('the same share can\'t be counted twice through two identical templates, or twice at once', async () => {
    const { pool, c, owner } = setup();
    const phone = who().addr;
    // Phones' templates all pay the pool: two made on the same tip are the same block apart from their ids.
    const t1 = c.createTemplate(owner.addr, true) as any;
    const t2 = c.createTemplate(owner.addr, true) as any;
    assert.equal(t1.header.slice(0, 136), t2.header.slice(0, 136));
    const target = pool.shareTarget(phone, 0, t1.bits);
    const { time, nonce } = findShare(c, t1, target);
    const both = await Promise.all([pool.share(phone, c.workHeader(t1.id, time, nonce)!, target), pool.share(phone, c.workHeader(t1.id, time, nonce)!, target)]);
    assert.equal(both.filter((r) => typeof r === 'string').length, 1, 'sent twice at once, counted once');
    assert.deepEqual(await pool.share(phone, c.workHeader(t2.id, time, nonce)!, target), { error: 'share already counted' });
  });

  test('shares stay counted however many arrive, and work from older blocks is stale', async () => {
    const { pool, c, owner } = setup();
    const phone = who().addr;
    const t = c.createTemplate(owner.addr, true) as any;
    const target = pool.shareTarget(phone, 0, t.bits);
    const first = findShare(c, t, target);
    assert.equal(typeof (await pool.share(phone, c.workHeader(t.id, first.time, first.nonce)!, target)), 'string');
    // Many more shares (the old pool forgot everything after 20,000): the first is still known.
    let from = first.nonce + 1;
    for (let i = 0; i < 40; i++) { const s2 = findShare(c, t, target, from); from = s2.nonce + 1; await pool.share(phone, s2.h, target); }
    assert.deepEqual(await pool.share(phone, c.workHeader(t.id, first.time, first.nonce)!, target), { error: 'share already counted' });
    // A few blocks later the template's work is stale: shares on it aren't counted at all.
    for (let i = 0; i < 4; i++) mineTo({ c, pool } as any, who().addr, false);
    const late = findShare(c, t, target, from);
    assert.deepEqual(await pool.share(phone, late.h, target), { stale: true });
  });

  test('a big split is shared among the biggest contributors only', () => {
    const s = setup();
    for (let i = 0; i < 80; i++) s.pool.credit(who().addr, 1 + i);
    mineTo(s, s.owner.addr);
    const split = (s.pool as any).state.pending.at(-1).split;
    assert.equal(Object.keys(split).length, 50);
  });
});
