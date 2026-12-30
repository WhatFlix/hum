// @names and shop perks: memo-based features every node must work out identically, including after reorgs.
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { COIN } from '../src/config.ts';
import { BURN_ADDRESS } from '../src/crypto.ts';
import { checkOffer, confirmationsFor, endMemo, MIN_STAMP_SPEND, offerMemo, PerkIndex, useMemo } from '../src/perks.ts';
import { claimMemo, NAME_PRICE, NameIndex } from '../src/social.ts';
import { txId } from '../src/tx.ts';
import { add, cleanupAll, grow, makeBlock, pay, tempChain, who, type Who } from './helpers.ts';

after(cleanupAll);

/** Mines one block holding `txs` (to a throwaway miner) and asserts it was accepted. */
function mine(c: ReturnType<typeof tempChain>, ...txs: ReturnType<typeof pay>[]) {
  const err = add(c, makeBlock(c, who().addr, txs));
  assert.equal(err, null, err ?? '');
}

describe('@names', () => {
  function setup() {
    const c = tempChain();
    const a = who(), b = who();
    grow(c, a.addr, 6);
    grow(c, b.addr, 6);
    return { c, a, b, names: new NameIndex(c) };
  }
  const claim = (w: Who, name: string, nonce: number, amount = NAME_PRICE) => pay(w, BURN_ADDRESS, amount, nonce, { memo: claimMemo(name, '🦊') });

  test('the first claim of a name wins; a later claim by someone else is ignored', () => {
    const { c, a, b, names } = setup();
    mine(c, claim(a, 'aiden', 0));
    mine(c, claim(b, 'aiden', 0));
    assert.equal(names.lookup('aiden')?.address, a.addr);
    assert.equal(names.nameOf(b.addr), undefined);
  });

  test('paying less than the price, or not to the burn address, claims nothing', () => {
    const { c, a, b, names } = setup();
    mine(c, claim(a, 'cheap', 0, NAME_PRICE - 1));
    mine(c, pay(a, b.addr, NAME_PRICE, 1, { memo: '@sneaky 🦊' }));
    assert.equal(names.lookup('cheap'), undefined);
    assert.equal(names.lookup('sneaky'), undefined);
  });

  test('claiming a new name frees the old one for others', () => {
    const { c, a, b, names } = setup();
    mine(c, claim(a, 'first', 0));
    mine(c, claim(a, 'second', 1));
    mine(c, claim(b, 'first', 0));
    assert.equal(names.nameOf(a.addr)?.name, 'second');
    assert.equal(names.lookup('first')?.address, b.addr);
  });

  test('a name claimed in a block that is reorganised away is released', () => {
    const c = tempChain(), other = tempChain();
    const a = who();
    for (const blk of grow(c, a.addr, 4)) assert.equal(add(other, blk), null);
    const names = new NameIndex(c);
    mine(c, claim(a, 'gone', 0));
    assert.equal(names.lookup('gone')?.address, a.addr);
    assert.equal(c.tryReorg(structuredClone(grow(other, who().addr, 2)), true).error, undefined);
    assert.equal(names.lookup('gone'), undefined);
    assert.equal(names.had(a.addr, 'gone'), false, 'a name undone by a fork was never held');
  });

  test('an address still counts as having held a name after it claims another', () => {
    const { c, a, b, names } = setup();
    mine(c, claim(a, 'first', 0));
    mine(c, claim(a, 'second', 1));
    assert.equal(names.had(a.addr, 'first'), true);
    assert.equal(names.had(a.addr, 'second'), true);
    assert.equal(names.had(b.addr, 'first'), false);
    mine(c, claim(b, 'first', 0));
    assert.equal(names.had(a.addr, 'first'), true, 'the old holder still had it');
    assert.equal(names.had(b.addr, 'first'), true);
  });

  test('the newest waiting name claim is the one that will count', () => {
    const { c, a, names } = setup();
    const early = claim(a, 'early', 0), later = claim(a, 'later', 1);
    assert.ok(!('error' in c.submitTx(early)));
    assert.ok(!('error' in c.submitTx(later)));
    const pending = names.pendingClaim(new Set([a.addr]));
    assert.equal(pending?.name, 'later');
    assert.equal(pending?.txid, txId(later));
  });
});

describe('perks', () => {
  function shop() {
    const c = tempChain();
    const s = who(), cust = who();
    grow(c, s.addr, 4);
    grow(c, cust.addr, 8);
    const perks = new PerkIndex(c);
    return { c, s, cust, perks };
  }
  function offer(c: ReturnType<typeof tempChain>, s: Who, nonce: number, stamps = 2, min = COIN / 2, reward = 'Free coffee') {
    mine(c, pay(s, s.addr, 1, nonce, { memo: offerMemo(stamps, min, reward) }));
    return c.tip.txs[1];
  }

  test('offer settings are checked', () => {
    assert.equal(checkOffer(2, COIN, 'Free coffee'), null);
    assert.notEqual(checkOffer(1, COIN, 'x'), null);
    assert.notEqual(checkOffer(21, COIN, 'x'), null);
    assert.notEqual(checkOffer(2, COIN, ''), null);
    assert.notEqual(checkOffer(2, COIN, 'x'.repeat(41)), null);
    assert.notEqual(checkOffer(2, 0, 'Free coffee'), null, 'a minimum of 0 would let stamps be farmed with dust');
    assert.equal(checkOffer(2, MIN_STAMP_SPEND, 'Free coffee'), null);
  });

  test('a perk made with no minimum still gives stamps only from 0.01', () => {
    const { c, s, cust, perks } = shop();
    offer(c, s, 0, 2, 0); // as an older version could have made it
    const p = perks.forShop(s.addr, true)[0];
    mine(c, pay(cust, s.addr, 1, 0));
    mine(c, pay(cust, s.addr, MIN_STAMP_SPEND - 1, 1));
    assert.equal(perks.stampsOf(p.id, cust.addr), 0);
    mine(c, pay(cust, s.addr, MIN_STAMP_SPEND, 2));
    assert.equal(perks.stampsOf(p.id, cust.addr), 1);
  });

  test('the till waits longer for bigger payments', () => {
    assert.equal(confirmationsFor(COIN / 2), 1);
    assert.equal(confirmationsFor(COIN), 1);
    assert.equal(confirmationsFor(COIN + 1), 6);
    assert.equal(confirmationsFor(10 * COIN), 6);
    assert.equal(confirmationsFor(10 * COIN + 1), 30);
  });

  test('payments at or above the minimum earn stamps; a full card can be used once', () => {
    const { c, s, cust, perks } = shop();
    offer(c, s, 0);
    const p = perks.forShop(s.addr, true)[0];
    assert.ok(p, 'perk created');
    mine(c, pay(cust, s.addr, COIN / 2, 0));
    mine(c, pay(cust, s.addr, COIN / 4, 1)); // below the minimum: no stamp
    assert.equal(perks.stampsOf(p.id, cust.addr), 1);
    mine(c, pay(cust, s.addr, COIN, 2));
    assert.equal(perks.stampsOf(p.id, cust.addr), 2);
    mine(c, pay(cust, s.addr, 1, 3, { memo: useMemo(p.id) }));
    assert.equal(perks.stampsOf(p.id, cust.addr), 0);
    assert.equal(perks.usesAt(s.addr).length, 1);
    mine(c, pay(cust, s.addr, 1, 4, { memo: useMemo(p.id) })); // card is empty now: ignored
    assert.equal(perks.usesAt(s.addr).length, 1);
  });

  test('using a perk without enough stamps is ignored', () => {
    const { c, s, cust, perks } = shop();
    offer(c, s, 0);
    const p = perks.forShop(s.addr, true)[0];
    mine(c, pay(cust, s.addr, 1, 0, { memo: useMemo(p.id) }));
    assert.equal(perks.usesAt(s.addr).length, 0);
  });

  test('only the shop can end its perk; an ended perk gives no stamps and no uses', () => {
    const { c, s, cust, perks } = shop();
    offer(c, s, 0);
    const p = perks.forShop(s.addr, true)[0];
    mine(c, pay(cust, cust.addr, 1, 0, { memo: endMemo(p.id) })); // customer tries to end it
    assert.equal(perks.forShop(s.addr, true).length, 1);
    mine(c, pay(s, s.addr, 1, 1, { memo: endMemo(p.id) }));
    assert.equal(perks.forShop(s.addr, true).length, 0);
    mine(c, pay(cust, s.addr, COIN, 1));
    assert.equal(perks.stampsOf(p.id, cust.addr), 0);
  });

  test('a shop can run at most 5 perks at once', () => {
    const { c, s, perks } = shop();
    for (let i = 0; i < 6; i++) offer(c, s, i, 2, COIN / 2, `Reward ${i}`);
    assert.equal(perks.forShop(s.addr, true).length, 5);
  });

  test('stamps earned in a block that is reorganised away disappear', () => {
    const c = tempChain(), other = tempChain();
    const s = who(), cust = who();
    for (const blk of [...grow(c, s.addr, 4), ...grow(c, cust.addr, 4)]) assert.equal(add(other, blk), null);
    const perks = new PerkIndex(c);
    offer(c, s, 0);
    assert.equal(add(other, structuredClone(c.tip)), null);
    const p = perks.forShop(s.addr, true)[0];
    mine(c, pay(cust, s.addr, COIN, 0));
    assert.equal(perks.stampsOf(p.id, cust.addr), 1);
    assert.equal(c.tryReorg(structuredClone(grow(other, who().addr, 2)), true).error, undefined);
    assert.equal(perks.stampsOf(p.id, cust.addr), 0);
  });
});
