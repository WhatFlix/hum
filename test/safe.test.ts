// Safe by default: accounts protected by the chain (test chain only).
process.env.GROAT_TEST = '1';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Chain } from '../src/chain.ts';
import type { Rules } from '../src/safe.ts';
import type { Who } from './helpers.ts';

const { add, cleanupAll, FEE, grow, makeBlock, pay, tempDir } = await import('./helpers.ts');
const { bal, mine, miner, no, nonce, ok, pass, setup, step, stop, waitOut } = await import('./steps-helpers.ts');
const { COIN } = await import('../src/config.ts');
const { checkRules, DEFAULT_RULES, leaving, OVER_LIMIT, STEP_ROOM, STOP_FEE } = await import('../src/safe.ts');
const { txId } = await import('../src/tx.ts');
const { waited } = await import('../src/clock.ts');
after(cleanupAll);

const LIMIT = DEFAULT_RULES.limit, WAIT = DEFAULT_RULES.wait;
const over = new RegExp(OVER_LIMIT.slice(7));
/** Everyone has 15 coins, more than the standard limit of 10. */
const rich = (n: number) => setup(n, 30);
const rulesWith = (o: Partial<Rules>): Rules => ({ ...DEFAULT_RULES, ...o });

describe('an account nobody has set up', () => {
  test('can spend up to the limit, fees included, and more once the wait has passed', () => {
    const { c, people: [a, b] } = rich(2);
    no(c, over, pay(a, b.addr, LIMIT - FEE + 1, 0));
    no(c, over, pay(a, b.addr, 1, 0, { fee: LIMIT }));
    ok(c, pay(a, b.addr, LIMIT - 3 * FEE, 0));
    ok(c, pay(a, b.addr, FEE, 1));
    no(c, over, pay(a, b.addr, 1, 2));
    waitOut(c, WAIT);
    ok(c, pay(a, b.addr, COIN, 2));
  });

  test('sends more only after asking and waiting, to exactly where it asked', () => {
    const { c, people: [a, b, d] } = rich(3);
    const ask = step(c, a, { do: 'ask', to: b.addr, amount: 12 * COIN });
    ok(c, ask);
    const acct = c.accounts.get(a.addr)!;
    assert.equal(leaving(acct), 12 * COIN + STOP_FEE);
    assert.equal(acct.balance, 3 * COIN - FEE - STOP_FEE);
    no(c, /insufficient/, pay(a, b.addr, 4 * COIN, 1));
    const finish = () => step(c, d, { do: 'finish', of: a.addr, id: txId(ask) });
    no(c, /wait is not over/, finish());
    waitOut(c, WAIT);
    const before = bal(c, b.addr);
    ok(c, finish());
    assert.equal(bal(c, b.addr), before + 12 * COIN);
    no(c, /not waiting/, finish());
  });

  // Everything a thief with the same key can use up: the coins, the limit, the order of payments, the places in a block.
  test('can always stop what was asked for, whatever a thief does with the same key', () => {
    const { c, people: [a, thief, x, y] } = rich(4);
    const ask = step(c, a, { do: 'ask', to: thief.addr, amount: 15 * COIN - FEE - STOP_FEE });
    ok(c, ask);
    assert.equal(bal(c, a.addr), 0, 'nothing left to pay with');
    no(c, /only the owner or a guard/, stop(c, thief, ask));
    no(c, /at most/, stop(c, a, ask, { fee: STOP_FEE + 1 }));
    no(c, /bad nonce/, stop(c, a, ask, { nonce: 1 }));
    ok(c, stop(c, a, ask));
    assert.equal(bal(c, a.addr), 15 * COIN - 2 * FEE);
    no(c, /not waiting/, stop(c, a, ask));

    // The limit used up, 25 payments waiting that depend on coins that never come, and a crowd that pays more.
    const again = step(c, a, { do: 'ask', to: thief.addr, amount: 4 * COIN });
    ok(c, again, pay(a, thief.addr, LIMIT - 10 * FEE, 2));
    no(c, over, pay(a, thief.addr, 10 * FEE, 3));
    for (let i = 0; i < 25; i++) assert.ok('txid' in c.submitTx(pay(a, a.addr, 1, 3 + i, { fee: 1000 })));
    for (let i = 0; i < 25; i++) for (const w of [thief, x, y]) assert.ok('txid' in c.submitTx(pay(w, w.addr, 1, i, { fee: FEE + 1 })));
    assert.ok('txid' in c.submitTx(stop(c, a, again)));
    const t: any = c.createTemplate(miner.addr);
    const txs = (c as any).templates.get(t.id).block.txs;
    assert.equal(txId(txs[1]), txId(stop(c, a, again)), 'first in the block');
    assert.equal(mine(c, txs.slice(1)), null);
    assert.equal(c.accounts.get(a.addr)!.safe!.asked.length, 0);
  });

  test("a guard's rescue goes first too, with what the guard has waiting before it", () => {
    const { c, people: [a, g, r, x, y, z] } = rich(6);
    ok(c, step(c, a, { do: 'rules', rules: rulesWith({ guards: [g.addr], refuge: r.addr }) }));
    for (let i = 0; i < 25; i++) for (const w of [x, y, z]) c.submitTx(pay(w, w.addr, 1, i, { fee: FEE + 1 }));
    const before = [pay(g, r.addr, 5, 0, { fee: 1000 }), step(c, g, { do: 'rescue', of: a.addr }, 0, { nonce: 1 })];
    for (const t of before) assert.ok('txid' in c.submitTx(t));
    const txs = (c as any).templates.get((c.createTemplate(miner.addr) as any).id).block.txs;
    assert.deepEqual(txs.slice(1, 3).map(txId), before.map(txId));
    assert.equal(mine(c, txs.slice(1)), null);
  });

  // Found in review: one guard sending coins round between its own accounts, every rescue going first and never making way.
  test("rescues between somebody's own accounts can't crowd out a stop", () => {
    const { c, people: [a, b, g, victim, thief] } = rich(5);
    ok(c, step(c, a, { do: 'rules', rules: rulesWith({ guards: [g.addr], refuge: b.addr }) }), step(c, b, { do: 'rules', rules: rulesWith({ guards: [g.addr], refuge: a.addr }) }));
    const ask = step(c, victim, { do: 'ask', to: thief.addr, amount: 14 * COIN });
    ok(c, ask);
    const rescue = (of: Who, n: number) => step(c, g, { do: 'rescue', of: of.addr }, 0, { nonce: n, fee: 1000 });
    assert.ok('txid' in c.submitTx(rescue(a, 0)));
    assert.ok('txid' in c.submitTx(rescue(b, 1)));
    assert.match((c.submitTx(rescue(a, 2)) as any).error, /already being rescued/);
    // A full waiting room makes way for a stop, also when a block is undone.
    const saved = stop(c, victim, ask);
    const junk = step(c, thief, { do: 'here' });
    for (let i = 0; c.mempool.size < 10_000; i++) c.mempool.set(`junk${i}`, i ? { ...junk, from: `${i}` } as any : junk);
    assert.ok('txid' in c.submitTx(saved, true));
    assert.equal(c.mempool.size, 10_000);
    c.mempool.clear();
    for (const t of [rescue(a, 0), rescue(b, 1), saved]) assert.ok('txid' in c.submitTx(t));
    assert.equal(txId((c as any).templates.get((c.createTemplate(miner.addr) as any).id).block.txs[1]), txId(saved));
  });

  test('asking and stopping over and over counts against the limit', () => {
    const { c, people: [a] } = rich(1);
    ok(c, step(c, a, { do: 'rules', rules: rulesWith({ limit: COIN / 10, wait: 86_400 }) }));
    const start = bal(c, a.addr);
    let n = 0;
    for (;; n++) {
      const ask = step(c, a, { do: 'ask', to: miner.addr, amount: 1 }, 0, { fee: 0 });
      if (mine(c, [ask, stop(c, a, ask)]) !== null) break;
    }
    assert.ok(n > 500 && start - bal(c, a.addr) <= COIN / 10 + STEP_ROOM, `${n} times`);
  });

  test('can still ask for more when the limit is used up, and everyone it concerns sees it in their history', () => {
    const { c, people: [a, b] } = rich(2);
    ok(c, pay(a, b.addr, LIMIT - FEE, 0));
    no(c, over, pay(a, b.addr, 1, 1));
    const ask = step(c, a, { do: 'ask', to: b.addr, amount: 2 * COIN });
    ok(c, ask);
    waitOut(c, WAIT);
    const seen = c.addressIndex.get(b.addr)!.length, t = step(c, miner, { do: 'finish', of: a.addr, id: txId(ask) });
    ok(c, t);
    assert.deepEqual(c.moves.get(txId(t))!.filter(([, by]) => by), [[b.addr, 2 * COIN]]);
    assert.equal(c.addressIndex.get(b.addr)!.length, seen + 1);
    (c as any).disconnectTip();
    assert.equal(c.addressIndex.get(b.addr)!.length, seen);
    assert.equal(c.moves.has(txId(t)), false);
  });

  test("can't put more than its limit in a pot either", () => {
    const { c, people: [a, b] } = rich(2);
    const terms = { kind: 'x', note: '', from: [a.addr], least: 1, ways: [{ by: [b.addr], to: b.addr }] };
    no(c, over, step(c, a, { do: 'open', terms }, LIMIT));
  });
});

describe('an account with a guard and an heir', () => {
  const make = () => {
    const { c, people } = rich(5);
    const [owner, friend, refuge, heir, thief] = people;
    const rules = rulesWith({ limit: COIN, guards: [friend.addr], refuge: refuge.addr, heir: heir.addr, heirAfter: 4 * WAIT });
    ok(c, step(c, owner, { do: 'rules', rules }));
    assert.deepEqual(c.accounts.get(owner.addr)!.safe!.rules, rules, 'the first thing it does counts at once');
    return { c, owner, friend, refuge, heir, thief, rules };
  };

  test('a stolen key gets one limit, and the guard saves the rest', () => {
    const { c, owner, friend, refuge, thief } = make();
    ok(c, pay(owner, thief.addr, COIN - 6 * FEE, 1));
    ok(c, step(c, owner, { do: 'ask', to: thief.addr, amount: 13 * COIN }));
    no(c, /only a guard/, step(c, thief, { do: 'rescue', of: owner.addr }));
    const before = bal(c, refuge.addr), all = bal(c, owner.addr) + 13 * COIN + STOP_FEE;
    // The guard needs no coins for it, and no room in a limit.
    ok(c, pay(friend, thief.addr, LIMIT - FEE, 0));
    no(c, over, pay(friend, thief.addr, 1, 1));
    ok(c, step(c, friend, { do: 'rescue', of: owner.addr }));
    assert.equal(bal(c, refuge.addr), before + all - FEE);
    assert.equal(bal(c, owner.addr), 0);
    waitOut(c, WAIT);
    assert.equal(c.accounts.get(owner.addr)!.safe!.asked.length, 0);
  });

  test("a thief can't switch the protection off, and a guard can stop the change", () => {
    const { c, owner, friend, thief, rules } = make();
    const change = step(c, owner, { do: 'rules', rules: rulesWith({ limit: 1000 * COIN, guards: [thief.addr], refuge: miner.addr }) });
    ok(c, change);
    assert.deepEqual(c.accounts.get(owner.addr)!.safe!.rules, rules);
    no(c, /only a guard/, step(c, thief, { do: 'rescue', of: owner.addr }));
    ok(c, stop(c, friend, change));
    waitOut(c, WAIT);
    no(c, /not waiting/, step(c, thief, { do: 'finish', of: owner.addr, id: txId(change) }));
  });

  test('a change of the rules counts after the wait; what was asked for before keeps its own wait', () => {
    const { c, owner, thief } = make();
    const quick = step(c, owner, { do: 'rules', rules: rulesWith({ limit: 5 * COIN, wait: 60 }) });
    ok(c, quick);
    pass(c, WAIT / 2);
    const ask = step(c, owner, { do: 'ask', to: thief.addr, amount: 3 * COIN });
    ok(c, ask);
    waitOut(c, WAIT / 2);
    ok(c, step(c, owner, { do: 'finish', of: owner.addr, id: txId(quick) }));
    assert.equal(c.accounts.get(owner.addr)!.safe!.rules!.wait, 60);
    assert.equal(c.accounts.get(owner.addr)!.safe!.seen, undefined, 'no heir any more');
    waitOut(c, 25);
    no(c, /wait is not over/, step(c, thief, { do: 'finish', of: owner.addr, id: txId(ask) }));
  });

  test('the heir takes over only after a long silence', () => {
    const { c, owner, friend, heir } = make();
    pass(c, 3 * WAIT);
    ok(c, step(c, owner, { do: 'here' }));
    ok(c, pay(friend, owner.addr, 5, 0)); // being paid is no sign of life
    pass(c, 3 * WAIT);
    const ask = step(c, owner, { do: 'ask', to: friend.addr, amount: 5 });
    ok(c, ask);
    pass(c, 3 * WAIT);
    ok(c, stop(c, owner, ask)); // so is stopping something
    pass(c, 3 * WAIT);
    no(c, /too early/, step(c, heir, { do: 'inherit', of: owner.addr }));
    no(c, /only the heir/, step(c, friend, { do: 'inherit', of: owner.addr }));
    waitOut(c, WAIT);
    const before = bal(c, heir.addr), all = bal(c, owner.addr);
    ok(c, step(c, heir, { do: 'inherit', of: owner.addr }));
    assert.equal(bal(c, heir.addr), before + all - FEE);
  });

  test("coins just mined can't be moved, and stay with the account", () => {
    const { c, owner, friend, refuge } = make();
    grow(c, owner.addr, 3);
    const before = bal(c, refuge.addr), all = bal(c, owner.addr), fresh = c.maturing(owner.addr);
    assert.ok(fresh >= 1.5 * COIN);
    ok(c, step(c, friend, { do: 'rescue', of: owner.addr }));
    assert.equal(bal(c, refuge.addr), before + all - fresh - FEE);
    assert.equal(bal(c, owner.addr), fresh);
  });
});

describe('a wait', () => {
  // Found in review: dated 10 seconds apart back in a night without mining, blocks get easier and easier, so all the
  // blocks of a wait could be mined in minutes.
  test("can't be mined through in minutes after a night without mining", () => {
    const { c, people: [a, thief] } = rich(2);
    for (let i = 0; i < 400; i++) assert.equal(mine(c, [], c.tip.header.time + (i < 250 ? 1 : 5)), null); // a chain with real mining power
    const usual = c.work[c.height] - c.work[c.height - 1];
    assert.ok(usual > 50n * (c.work[1] - c.work[0]), 'blocks are much harder than the easiest');
    const ask = step(c, a, { do: 'ask', to: thief.addr, amount: 12 * COIN });
    ok(c, ask);
    const from = c.height, began = c.tip.header.time;
    const finish = () => step(c, thief, { do: 'finish', of: a.addr, id: txId(ask) });
    while (c.height - from < WAIT / 5) assert.equal(mine(c, [], c.tip.header.time + 30), null);
    assert.ok(c.tip.header.time - began > 5 * WAIT, 'more than enough time and blocks');
    assert.ok(c.work[c.height] - c.work[from - 1] < 12n * usual, 'for the work of a few ordinary blocks');
    no(c, /wait is not over/, finish());
    // With the network's ordinary power behind it, the wait does end.
    while (mine(c, [finish()], c.tip.header.time + 1) !== null) assert.equal(mine(c, [], c.tip.header.time + 1), null);
    assert.ok(c.work[c.height] - c.work[from - 1] >= 12n * usual);
  });

  test("can't be ended at once by one miner with a fast clock", () => {
    const { c, people: [a, b] } = rich(2);
    const ask = step(c, a, { do: 'ask', to: b.addr, amount: 12 * COIN });
    ok(c, ask);
    pass(c, WAIT - 60);
    assert.match(mine(c, [step(c, b, { do: 'finish', of: a.addr, id: txId(ask) })], c.tip.header.time + 120)!, /wait is not over/);
  });

  test('needs the time, half the blocks and a quarter of the usual work', () => {
    // 1,000 blocks of 100 work each, then blocks of `w` work.
    const now = (height: number, time: number, w: bigint) => ({ height, time, clock: () => time, work: (h: number) => BigInt(Math.min(h, 1000)) * 100n + BigInt(Math.max(0, h - 1000)) * w });
    const from = { height: 1001, time: 0 };
    assert.equal(waited(from, now(1201, 1000, 100n), 1000), true);
    assert.equal(waited(from, now(1201, 999, 100n), 1000), false);
    assert.equal(waited(from, now(1101, 1000, 100n), 1000), true);
    assert.equal(waited(from, now(1100, 1000, 100n), 1000), false);
    assert.equal(waited(from, now(1201, 1000, 25n), 1000), true);
    assert.equal(waited(from, now(1201, 1000, 24n), 1000), false, 'easy blocks');
    assert.equal(waited(from, now(1210, 1000, 24n), 1000), true, 'more of them make up for it');
  });
});

test('rules that make no sense are refused', () => {
  const { people: [a, b, d] } = setup(3, 1);
  const good = rulesWith({ guards: [b.addr], refuge: d.addr });
  assert.equal(checkRules(good, a.addr), null);
  for (const o of [{ limit: 0 }, { limit: COIN / 10 - 1 }, { limit: 1e300 }, { wait: 0 }, { wait: 59 }, { wait: 1e9 }, { wait: 60.5 }, { guards: [] }, { refuge: '' }, { refuge: b.addr }, { guards: [b.addr, b.addr] },
    { guards: [a.addr] }, { refuge: a.addr }, { heir: a.addr, heirAfter: 1e6 }, { heir: b.addr }, { heir: b.addr, heirAfter: 2 * WAIT - 1 }, { heirAfter: 5 }, { extra: 1 }] as any[]) {
    assert.equal(typeof checkRules({ ...good, ...o }, a.addr), 'string', JSON.stringify(o));
  }
});

test('waiting payments work through the waiting room, a block template and at most eight at once', () => {
  const { c, people: [a, b] } = rich(2);
  assert.match((c.submitTx(pay(a, b.addr, LIMIT, 0)) as any).error, over);
  for (let i = 0; i < 9; i++) {
    const r: any = c.submitTx(step(c, a, { do: 'ask', to: b.addr, amount: 100 }, 0, { nonce: i }));
    if (i < 8) assert.ok(r.txid, r.error);
    else assert.match(r.error, /at most 8/);
  }
  assert.equal((c.createTemplate(miner.addr) as any).txCount, 9);
  assert.equal(nonce(c, a.addr), 0);
});

test('the test chain refuses the folder of a real wallet, and the real one refuses a test folder', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const run = (test: boolean, dir: string) => {
    const env: any = { ...process.env, GROAT_DATA: dir, GROAT_TEST_DATA: dir };
    if (test) env.GROAT_TEST = '1'; else delete env.GROAT_TEST;
    const code = `import(${JSON.stringify(new URL('../src/paths.ts', import.meta.url).href)}).then((m) => m.prepareDataDir(m.DEFAULT_DATA_DIR))`;
    const direct = spawnSync(process.execPath, ['--no-warnings', '-e', code], { env, encoding: 'utf8', cwd: root });
    const daemon = spawnSync(process.execPath, ['--no-warnings', 'src/daemon.ts', 'down'], { env, encoding: 'utf8', cwd: root });
    return [direct.stderr, daemon.stderr];
  };
  for (const f of ['wallet.json', 'blocks.jsonl', 'wallet.json.bak']) {
    const real = tempDir();
    writeFileSync(join(real, f), '{}\n');
    for (const e of run(true, real)) assert.match(e, /holds a real Groat wallet or chain/);
    assert.deepEqual(readdirSync(real), [f], 'nothing was written');
  }
  const testing = tempDir();
  assert.doesNotMatch(run(true, testing)[0], /Error/);
  assert.ok(existsSync(join(testing, 'THIS IS THE TEST CHAIN.txt')));
  for (const e of run(false, testing)) assert.match(e, /belongs to the test chain/);
  assert.doesNotMatch(run(true, testing)[0], /Error/, 'and works again afterwards');
});
