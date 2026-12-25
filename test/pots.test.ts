// Pots: coins that obey rules (test chain only).
process.env.GROAT_TEST = '1';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Chain as ChainT } from '../src/chain.ts';
import type { Way, Step, Terms } from '../src/pots.ts';
import type { Tx } from '../src/tx.ts';
import type { Who } from './helpers.ts';

const { add, cleanupAll, grow, makeBlock, tempChain, tempDir, who, FEE } = await import('./helpers.ts');
const { Chain } = await import('../src/chain.ts');
const { betTerms, checkTerms, dealTerms, groupTerms, parseStep, safeTerms, waited } = await import('../src/pots.ts');
const { signTx, txId } = await import('../src/tx.ts');
const { COIN } = await import('../src/config.ts');
after(cleanupAll);

const DAY = 86_400;
const total = (c: ChainT) => [...c.accounts.values()].reduce((s, a) => s + a.balance, 0) + [...c.pots.values()].reduce((s, p) => s + p.balance, 0);
const bal = (c: ChainT, a: string) => c.accounts.get(a)?.balance ?? 0;
const nonce = (c: ChainT, a: string) => c.accounts.get(a)?.nonce ?? 0;
function step(c: ChainT, w: Who, s: Step, amount = 0, n = nonce(c, w.addr)): Tx {
  return signTx({ from: w.kp.publicKey, to: w.addr, amount, fee: FEE, nonce: n, memo: '', pot: JSON.stringify(s) }, w.kp);
}
const miner = who();
/** Mines the transactions into one block; returns the error or null. */
const mine = (c: ChainT, txs: Tx[], time?: number) => {
  const err = add(c, makeBlock(c, miner.addr, txs, time ? { time } : {}));
  if (!err) assert.equal(total(c), c.supply, 'coins were made or lost');
  return err;
};
const ok = (c: ChainT, ...txs: Tx[]) => assert.equal(mine(c, txs), null);
const no = (c: ChainT, why: RegExp, tx: Tx) => assert.match(mine(c, [tx]) ?? 'accepted', why);
/** Lets `seconds` pass with a block every 9 seconds, just enough of them for a wait. */
const pass = (c: ChainT, seconds: number) => { grow(c, miner.addr, Math.ceil(seconds / 9), 9); };
/** A chain long in the past, so there is room for time to pass, where each of `n` people has 1 coin. */
function setup(n: number) {
  const c = tempChain(), people = Array.from({ length: n }, who);
  for (const p of people) grow(c, p.addr, 2);
  grow(c, miner.addr, 12);
  return { c, people };
}
const open = (c: ChainT, w: Who, terms: Terms, amount: number) => { const t = step(c, w, { do: 'open', terms }, amount); ok(c, t); return txId(t); };

describe('a safe account', () => {
  const HOUR = 3600;
  const make = () => {
    const { c, people: [owner, friend, thief, heir, refuge] } = setup(5);
    const id = open(c, owner, safeTerms({ owner: owner.addr, guards: [friend.addr], refuge: refuge.addr, heir: heir.addr, heirAfter: 2 * HOUR, delay: HOUR }), COIN / 2);
    return { c, owner, friend, thief, heir, refuge, id };
  };

  test('pays the owner only after the wait, and only what was asked for', () => {
    const { c, owner, thief, id } = make();
    no(c, /ask for it first/, step(c, owner, { do: 'take', pot: id, way: 0 }));
    no(c, /may not use/, step(c, thief, { do: 'ask', pot: id, way: 0, to: thief.addr }));
    ok(c, step(c, owner, { do: 'ask', pot: id, way: 0, to: owner.addr, amount: 1000 }));
    no(c, /waiting time is not over/, step(c, owner, { do: 'take', pot: id, way: 0 }));
    pass(c, HOUR);
    no(c, /settled when it was asked/, step(c, owner, { do: 'take', pot: id, way: 0, to: thief.addr }));
    const before = bal(c, owner.addr);
    ok(c, step(c, owner, { do: 'take', pot: id, way: 0 }));
    assert.equal(bal(c, owner.addr), before + 1000 - FEE);
    assert.equal(c.pots.get(id)!.balance, COIN / 2 - 1000);
    no(c, /ask for it first/, step(c, owner, { do: 'take', pot: id, way: 0 }));
  });

  test("a thief with the owner's key gets nothing while a guard is awake, and a guard can't steal", () => {
    const { c, owner, friend, thief, refuge, id } = make();
    ok(c, step(c, owner, { do: 'ask', pot: id, way: 0, to: thief.addr }));
    no(c, /only a guard/, step(c, thief, { do: 'stop', pot: id }));
    ok(c, step(c, friend, { do: 'stop', pot: id }));
    pass(c, HOUR);
    no(c, /ask for it first/, step(c, owner, { do: 'take', pot: id, way: 0 }));
    no(c, /destination is fixed/, step(c, friend, { do: 'take', pot: id, way: 1, to: friend.addr }));
    no(c, /may not use/, step(c, friend, { do: 'ask', pot: id, way: 0, to: friend.addr }));
    const before = bal(c, refuge.addr);
    ok(c, step(c, friend, { do: 'take', pot: id, way: 1 }));
    assert.equal(bal(c, refuge.addr), before + COIN / 2);
    no(c, /closed/, step(c, owner, { do: 'put', pot: id }, 5));
  });

  test('goes to the heir only when the owner has not been seen for long enough', () => {
    const { c, owner, heir, id } = make();
    pass(c, 1.5 * HOUR);
    ok(c, step(c, owner, { do: 'seen', pot: id }));
    pass(c, 1.5 * HOUR);
    no(c, /too early/, step(c, heir, { do: 'take', pot: id, way: 2 }));
    no(c, /only its owner/, step(c, heir, { do: 'seen', pot: id }));
    pass(c, HOUR);
    ok(c, step(c, heir, { do: 'take', pot: id, way: 2 }));
    assert.ok(c.pots.get(id)!.closed);
  });

  test("can't be hurried by a miner who writes the wrong time after a night without mining", () => {
    const { c, owner, id } = make();
    const evening = c.tip.header.time;
    assert.equal(mine(c, [step(c, owner, { do: 'ask', pot: id, way: 0, to: owner.addr })], evening), null);
    assert.match(mine(c, [step(c, owner, { do: 'take', pot: id, way: 0 })], evening + 10 * HOUR)!, /waiting time is not over/);
    assert.equal(waited({ height: 1, time: 0 }, { height: 361, time: HOUR }, HOUR), true);
    assert.equal(waited({ height: 1, time: 0 }, { height: 360, time: HOUR }, HOUR), false);
    assert.equal(waited({ height: 1, time: 0 }, { height: 9999, time: HOUR - 1 }, HOUR), false);
  });
});

describe('a bet', () => {
  const STAKE = COIN / 4;
  const make = () => {
    const { c, people: [a, b, ref, other] } = setup(4);
    return { c, a, b, ref, other, id: open(c, a, betTerms({ a: a.addr, b: b.addr, referee: ref.addr, stake: STAKE, days: 1 / 24 }), STAKE) };
  };

  test('the referee picks the winner and can do nothing else', () => {
    const { c, a, b, ref, other, id } = make();
    no(c, /has not reached its goal/, step(c, ref, { do: 'take', pot: id, way: 0 }));
    no(c, /can't put coins/, step(c, other, { do: 'put', pot: id }, STAKE));
    no(c, /same amount, once/, step(c, a, { do: 'put', pot: id }, STAKE));
    no(c, /same amount, once/, step(c, b, { do: 'put', pot: id }, STAKE + 1));
    ok(c, step(c, b, { do: 'put', pot: id }, STAKE));
    no(c, /destination is fixed/, step(c, ref, { do: 'take', pot: id, way: 0, to: ref.addr }));
    no(c, /has reached its goal/, step(c, a, { do: 'take', pot: id, way: 2 }));
    no(c, /may not use/, step(c, a, { do: 'take', pot: id, way: 0 }));
    const before = bal(c, b.addr);
    ok(c, step(c, ref, { do: 'take', pot: id, way: 1 }));
    assert.equal(bal(c, b.addr), before + 2 * STAKE);
  });

  test('either side can give in, and an undecided bet goes back to both', () => {
    const one = make();
    ok(one.c, step(one.c, one.b, { do: 'put', pot: one.id }, STAKE));
    ok(one.c, step(one.c, one.a, { do: 'take', pot: one.id, way: 1 }));
    const { c, a, b, other, id } = make();
    ok(c, step(c, b, { do: 'put', pot: id }, STAKE));
    no(c, /too early/, step(c, other, { do: 'take', pot: id, way: 3 }));
    pass(c, 3600);
    const before = [bal(c, a.addr), bal(c, b.addr)];
    ok(c, step(c, other, { do: 'take', pot: id, way: 3 }));
    assert.deepEqual([bal(c, a.addr), bal(c, b.addr)], before.map((n) => n + STAKE));
  });

  test('nobody joined: whoever opened it takes the stake back at once', () => {
    const { c, a, id } = make();
    ok(c, step(c, a, { do: 'take', pot: id, way: 2 }));
    assert.ok(c.pots.get(id)!.closed);
  });
});

test('a deal: released, refunded or, without a word, paid at the end as agreed', () => {
  for (const [end, act] of [['seller', 'buyer'], ['buyer', 'seller'], ['seller', 'referee'], ['seller', 'nobody']] as const) {
    const { c, people: [buyer, seller, referee, other] } = setup(4);
    const id = open(c, buyer, dealTerms({ buyer: buyer.addr, seller: seller.addr, referee: referee.addr, days: 1 / 24, end }), 5000);
    no(c, /may not use/, step(c, seller, { do: 'take', pot: id, way: 0 }));
    no(c, /may not use/, step(c, buyer, { do: 'take', pot: id, way: 1 }));
    const [b0, s0] = [bal(c, buyer.addr), bal(c, seller.addr)];
    if (act === 'buyer') { ok(c, step(c, buyer, { do: 'take', pot: id, way: 0 })); assert.equal(bal(c, seller.addr), s0 + 5000); }
    else if (act === 'seller') { ok(c, step(c, seller, { do: 'take', pot: id, way: 1 })); assert.equal(bal(c, buyer.addr), b0 + 5000); }
    else if (act === 'referee') { ok(c, step(c, referee, { do: 'take', pot: id, way: 1 })); assert.equal(bal(c, buyer.addr), b0 + 5000); }
    else { pass(c, 3600); ok(c, step(c, other, { do: 'take', pot: id, way: 2 })); assert.equal(bal(c, seller.addr), s0 + 5000); }
  }
});

test('a group pot pays out when full, and otherwise gives everyone back what they put in', () => {
  const { c, people: [a, b, d, goal] } = setup(4);
  const terms = groupTerms({ to: goal.addr, goal: 6400, days: 1 / 24 });
  const id = open(c, a, terms, 100);
  no(c, /less than the smallest/, step(c, b, { do: 'put', pot: id }, 99));
  ok(c, step(c, b, { do: 'put', pot: id }, 6000), step(c, a, { do: 'put', pot: id }, 50 + 50));
  no(c, /not reached its goal/, step(c, d, { do: 'take', pot: id, way: 0 }));
  const short = [bal(c, a.addr), bal(c, b.addr)];
  pass(c, 3600);
  const saved = c.pots.get(id)!;
  ok(c, step(c, d, { do: 'take', pot: id, way: 1 }));
  assert.deepEqual([bal(c, a.addr), bal(c, b.addr)], [short[0] + 200, short[1] + 6000]);
  assert.equal(saved.balance, 6200, 'the pot as it was is left alone, for undoing');
  const full = open(c, a, terms, 6400);
  const before = bal(c, goal.addr);
  ok(c, step(c, d, { do: 'take', pot: full, way: 0 }));
  assert.equal(bal(c, goal.addr), before + 6400);
});

test('terms and steps that make no sense are refused', () => {
  const a = who().addr, b = who().addr;
  const good = betTerms({ a, b, referee: who().addr, stake: 5, days: 1 });
  assert.equal(checkTerms(good), null);
  const way = (w: any): any => ({ kind: 'x', note: '', from: 'anyone', least: 1, ways: [w] });
  const bad: any[] = [null, [], {}, { ...good, extra: 1 }, { ...good, goal: 11 }, { ...good, least: 0 }, { ...good, least: 1.5 }, { ...good, ways: [] },
    { ...good, ways: Array(9).fill(good.ways[0]) }, { ...good, note: 'x'.repeat(81) }, { ...good, from: [a, a] }, { ...good, guards: [] }, { ...good, kind: '<b>' },
    way({ by: 'anyone', to: 'any' }), way({ by: [a], to: 'back' }), way({ by: [a], to: 'nowhere' }), way({ by: [a], to: a, when: 'full' }), way({ by: [a], to: a, wait: 0 }),
    way({ by: [a], to: a, wait: 1e12 }), way({ by: [a], to: a, since: 'seen' }), way({ by: [a], to: a, wait: 5, since: 'seen' }), way({ by: [a], to: a, part: false })];
  for (const t of bad) assert.equal(typeof checkTerms(t), 'string', JSON.stringify(t));
  const id = '0'.repeat(64);
  for (const s of ['', '{', 'null', '[]', `{"do":"put","pot":"${id}" }`, `{"do":"put","do":"put","pot":"${id}"}`, `{"do":"put","pot":"${id}","__proto__":1}`,
    `{"do":"take","pot":"${id}","way":-1}`, `{"do":"take","pot":"${id}","way":0,"amount":0}`, `{"do":"burn","pot":"${id}"}`, `{"do":"put","pot":"${id.toUpperCase()}x"}`]) {
    assert.equal(typeof parseStep(s), 'string', s);
  }
});

test('a random crowd never makes or loses a coin, and undoing blocks or reloading gives exactly the same pots', () => {
  let seed = 7;
  const rnd = (n: number) => { // mulberry32
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  };
  const { c, people } = setup(6);
  const dir = tempDir();
  const other = new Chain(dir);
  for (const b of c.blocks.slice(1)) assert.equal(add(other, b), null);
  const snapshot = (x: ChainT) => JSON.stringify([[...x.pots].sort(), [...x.accounts].sort(), x.supply]);
  const start = snapshot(other);
  const at = c.height;
  const any = () => people[rnd(people.length)];
  let accepted = 0;
  const kinds = new Map<string, number>();
  for (let i = 0; i < 400; i++) {
    const ids = [...c.pots].filter(([, p]) => !p.closed || rnd(8) === 0).map(([id]) => id).slice(-5);
    const pot = ids[rnd(Math.max(1, ids.length))];
    // Usually somebody the pot has a role for, sometimes a stranger.
    const roles = pot ? people.filter((p) => JSON.stringify(c.pots.get(pot)!.terms).includes(p.addr)) : [];
    let w = roles.length && rnd(4) ? roles[rnd(roles.length)] : any();
    let s: Step, amount = 0;
    if (!pot || rnd(5) === 0) {
      const o = any().addr, p = people.find((x) => x.addr !== w.addr)!.addr;
      const terms = [
        () => safeTerms({ owner: w.addr, guards: [o], refuge: p, heir: p, heirAfter: 60, delay: 30 }),
        () => betTerms({ a: w.addr, b: p, referee: o, stake: 900, days: 0.001 }),
        () => dealTerms({ buyer: w.addr, seller: p, referee: o, days: 0.001, end: 'seller' }),
        () => groupTerms({ to: p, goal: 3000, days: 0.001 }),
      ][rnd(4)]();
      s = { do: 'open', terms };
      amount = terms.even ? terms.least : 100 + rnd(2000);
    } else {
      const p = c.pots.get(pot)!;
      // Left to chance, almost nobody would ever ask to take something out of a safe account.
      const asks = p.terms.kind === 'safe' && !p.closed && !p.asked && rnd(2) === 0;
      if (asks) w = people.find((x) => x.addr === p.terms.owners![0])!;
      const d = asks ? 'ask' : p.asked && rnd(3) === 0 ? 'stop' : (['put', 'ask', 'take', 'take', 'take', 'stop', 'seen'] as const)[rnd(7)];
      const i2 = asks ? 0 : rnd(p.terms.ways.length), wy: Way = p.terms.ways[i2];
      if (d === 'put') { s = { do: d, pot }; amount = p.terms.even ? p.terms.least : 1 + rnd(2000); }
      else if (d === 'ask' || d === 'take') s = { do: d, pot, way: i2, ...(wy.to === 'any' && d === 'ask' ? { to: any().addr } : {}), ...(wy.part && d === 'ask' && rnd(2) ? { amount: 1 + rnd(1500) } : {}) };
      else s = { do: d, pot };
    }
    const tx = step(c, w, s, amount);
    if (mine(c, [tx]) === null) { accepted++; kinds.set(s.do, (kinds.get(s.do) ?? 0) + 1); } else grow(c, miner.addr, 1, 9);
  }
  assert.ok(accepted > 100 && kinds.size === 6 && [...kinds.values()].every((n) => n >= 2), `${accepted} accepted, ${[...kinds]}`);
  assert.ok([...c.pots.values()].some((p) => p.closed));
  // The same history on another computer, undone by a longer branch, put back, and read from the file again.
  const branch = structuredClone(c.blocks.slice(at + 1).map((b) => ({ height: b.height, hash: b.hash, header: b.header, txs: b.txs })));
  const rival = tempChain();
  for (const b of c.blocks.slice(1, at + 1)) add(rival, b);
  const empty = grow(rival, who().addr, 5);
  assert.equal(other.tryReorg(structuredClone(empty), true).error, undefined);
  assert.equal(other.tryReorg(branch, true).error, undefined);
  assert.equal(snapshot(other), snapshot(c));
  assert.equal(snapshot(new Chain(dir)), snapshot(c), 'read from the file again');
  const undo = other as any;
  while (other.height > at) undo.disconnectTip();
  assert.equal(snapshot(other), start, 'all undone');
});

test('waiting steps go through the waiting room and a block template, like payments', () => {
  const { c, people: [a, b] } = setup(2);
  const t = step(c, a, { do: 'open', terms: safeTerms({ owner: a.addr, delay: 60 }) }, 700);
  assert.ok('txid' in c.submitTx(JSON.parse(JSON.stringify(t))));
  assert.ok('txid' in c.submitTx(step(c, b, { do: 'put', pot: txId(t) }, 5)));
  assert.match((c.submitTx(step(c, b, { do: 'take', pot: txId(t), way: 0 }, 0, 1)) as any).error, /may not use/);
  const moved = { ...t, to: b.addr };
  assert.match(mine(c, [signTx({ ...moved }, a.kp)])!, /addressed to its sender/);
  assert.equal((c.createTemplate(miner.addr) as any).txCount, 3);
});

test('the real chain has no pots: a stray one is dropped as before, and its rules are the ones of 1.6.0', () => {
  const url = (f: string) => JSON.stringify(new URL(`../src/${f}`, import.meta.url).href);
  const code = `const t=await import(${url('tx.ts')}),k=await import(${url('crypto.ts')}),g=await import(${url('config.ts')}),{Chain}=await import(${url('chain.ts')});
    const w=k.generateKeyPair(),a=k.addressFromPublicKey(w.publicKey);
    const tx=t.signTx({from:w.publicKey,to:a,amount:1,fee:1,nonce:0,memo:''},w);
    const n=t.normalizeTx({...tx,pot:'{}'});
    if('pot' in n||t.checkTx(n)!==null)throw Error('a stray pot changed a payment');
    if(!t.checkTx({...tx,pot:'{}'}))throw Error('pot accepted');
    const c=new Chain(process.argv[1]);
    console.log(JSON.stringify([g.CHAIN_ID,g.ADDRESS_PREFIX,g.TICKER,g.UPGRADE_HEIGHT,g.COINBASE_MATURITY,g.START_DIFFICULTY,g.CHECKPOINTS.length,c.blocks[0].hash]));`;
  const env = { ...process.env }; delete env.GROAT_TEST; delete env.GROAT_PORT;
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code, tempDir()], { env, encoding: 'utf8', cwd: fileURLToPath(new URL('..', import.meta.url)) });
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.deepEqual(got.slice(0, 7), ['groat-1', 'groat', 'GROAT', 500_000, 100, 16, 5]);
  assert.notEqual(got[7], tempChain().blocks[0].hash);
});
