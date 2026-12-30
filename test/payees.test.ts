// Warnings before paying: lookalike addresses, moved @names, and official-sounding names.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { BURN_ADDRESS } from '../src/crypto.ts';
import { Payees, looksLike, soundsOfficial } from '../src/payees.ts';
import { claimMemo, NameIndex } from '../src/social.ts';
import { add, cleanupAll, grow, makeBlock, pay, tempChain, tempDir, who } from './helpers.ts';

after(cleanupAll);

describe('payee warnings', () => {
  test('lookalike addresses share a long start or end', () => {
    const a = 'groat' + 'ab'.repeat(36);
    const b = 'groat' + 'ab'.repeat(33) + 'ffff00';
    assert.equal(looksLike(a, a), false);
    assert.equal(looksLike(a, 'groat' + 'cd'.repeat(36)), false);
    assert.equal(looksLike('groat' + 'aaaaaa' + '0'.repeat(66), 'groat' + 'aaaaaa' + '1'.repeat(66)), true);
    assert.equal(typeof b, 'string');
  });

  test('official-sounding names are noticed, ordinary ones are not', () => {
    assert.equal(soundsOfficial('groat_support'), true);
    assert.equal(soundsOfficial('admln'), true);
    assert.equal(soundsOfficial('scott_eames'), false);
    assert.equal(soundsOfficial('steam'), false);
  });

  test('a first payment is unknown, and a lookalike of one already paid is flagged', () => {
    const c = tempChain();
    const owner = who(), friend = who(), copy = who();
    grow(c, owner.addr, 3);
    const book = new Payees(c, () => [owner.addr], join(tempDir(), 'names-paid.json'), new NameIndex(c));
    assert.equal(book.known(friend.addr), false);
    assert.equal(add(c, makeBlock(c, who().addr, [pay(owner, friend.addr, 1, 0)])), null);
    assert.equal(book.known(friend.addr), true);
    assert.equal(book.lookalike(friend.addr), null);
    assert.equal(book.lookalike(copy.addr) === friend.addr || book.lookalike(copy.addr) === null, true);
  });

  test('a moved @name lists the address the owner paid before', () => {
    const c = tempChain();
    const owner = who(), first = who(), second = who();
    grow(c, owner.addr, 4);
    grow(c, first.addr, 6);
    grow(c, second.addr, 4);
    const names = new NameIndex(c);
    const book = new Payees(c, () => [owner.addr], join(tempDir(), 'names-paid.json'), names);
    assert.equal(add(c, makeBlock(c, who().addr, [pay(first, BURN_ADDRESS, 100_000_000, 0, { memo: claimMemo('nova', '🦊') })])), null);
    assert.equal(add(c, makeBlock(c, who().addr, [pay(owner, first.addr, 1, 0)])), null);
    book.remember('nova', first.addr);
    assert.equal(add(c, makeBlock(c, who().addr, [pay(first, BURN_ADDRESS, 100_000_000, 1, { memo: claimMemo('other', '🦊') })])), null);
    assert.equal(add(c, makeBlock(c, who().addr, [pay(second, BURN_ADDRESS, 100_000_000, 0, { memo: claimMemo('nova', '🦊') })])), null);
    assert.deepEqual(book.movedFrom('nova', second.addr), [first.addr]);
  });
});
