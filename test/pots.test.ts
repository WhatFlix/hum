// Pots: coins that obey rules (test chain only).
process.env.GROAT_TEST = '1';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Chain as ChainT } from '../src/chain.ts';
import type { Step, Terms } from '../src/pots.ts';
import type { Who } from './helpers.ts';

const { add, cleanupAll, grow, tempChain, tempDir, who, pay } = await import('./helpers.ts');
const { bal, mine, miner, no, ok, random, setup, step, waitOut } = await import('./steps-helpers.ts');
const { Chain } = await import('../src/chain.ts');
const { betTerms, checkTerms, dealTerms, groupTerms, MAX_GIVERS, parseStep } = await import('../src/pots.ts');
const { DEFAULT_RULES } = await import('../src/safe.ts');
const { signTx, txId } = await import('../src/tx.ts');
const { COIN } = await import('../src/config.ts');
after(cleanupAll);

const HOUR = 3600;
const open = (c: ChainT, w: Who, terms: Terms, amount: number) => { const t = step(c, w, { do: 'open', terms }, amount); ok(c, t); return txId(t); };

describe('a bet', () => {
  const STAKE = COIN / 4;
  const make = () => {
    const { c, people: [a, b, ref, other] } = setup(4);
    return { c, a, b, ref, other, id: open(c, a, betTerms({ a: a.addr, b: b.addr, referee: ref.addr, stake: STAKE, join: 600, end: HOUR }), STAKE) };
  };

  test('the referee picks the winner and can do nothing else', () => {
    const { c, a, b, ref, other, id } = make();
    no(c, /has not reached its goal/, step(c, ref, { do: 'take', pot: id, way: 0 }));
    no(c, /can't put coins/, step(c, other, { do: 'put', pot: id }, STAKE));
    no(c, /same amount, once/, step(c, a, { do: 'put', pot: id }, STAKE));
    no(c, /same amount, once/, step(c, b, { do: 'put', pot: id }, STAKE + 1));
    ok(c, step(c, b, { do: 'put', pot: id }, STAKE));
    no(c, /has reached its goal/, step(c, a, { do: 'take', pot: id, way: 2 }));
    no(c, /may not use/, step(c, a, { do: 'take', pot: id, way: 0 }));
    no(c, /takes no coins/, step(c, ref, { do: 'take', pot: id, way: 0 }, 5));
    const before = bal(c, b.addr);
    ok(c, step(c, ref, { do: 'take', pot: id, way: 1 }));
    assert.equal(bal(c, b.addr), before + 2 * STAKE);
    no(c, /closed/, step(c, ref, { do: 'take', pot: id, way: 0 }));
  });

  test("nobody can join once the time for it is over, so not after the result is known", () => {
    const { c, a, b, id } = make();
    waitOut(c, 600);
    no(c, /too late/, step(c, b, { do: 'put', pot: id }, STAKE));
    ok(c, step(c, a, { do: 'take', pot: id, way: 2 }));
  });

  test('either side can give in, and an undecided bet goes back to both', () => {
    const one = make();
    ok(one.c, step(one.c, one.b, { do: 'put', pot: one.id }, STAKE));
    ok(one.c, step(one.c, one.a, { do: 'take', pot: one.id, way: 1 }));
    const { c, a, b, other, id } = make();
    ok(c, step(c, b, { do: 'put', pot: id }, STAKE));
    no(c, /too early/, step(c, other, { do: 'take', pot: id, way: 3 }));
    waitOut(c, HOUR);
    const before = [bal(c, a.addr), bal(c, b.addr)];
    ok(c, step(c, other, { do: 'take', pot: id, way: 3 }));
    assert.deepEqual([bal(c, a.addr), bal(c, b.addr)], before.map((n) => n + STAKE));
  });
});

test('a deal: released, refunded or, without a word, to the seller only if there was a referee to complain to', () => {
  for (const [referee, act] of [[true, 'buyer'], [true, 'seller'], [true, 'referee'], [true, 'nobody'], [false, 'nobody']] as const) {
    const { c, people: [buyer, seller, ref, other] } = setup(4);
    const id = open(c, buyer, dealTerms({ buyer: buyer.addr, seller: seller.addr, referee: referee ? ref.addr : undefined, end: 600 }), 5000);
    no(c, /may not use/, step(c, seller, { do: 'take', pot: id, way: 0 }));
    no(c, /may not use/, step(c, buyer, { do: 'take', pot: id, way: 1 }));
    no(c, /too early/, step(c, other, { do: 'take', pot: id, way: 2 }));
    if (act === 'nobody') waitOut(c, 600);
    const [b0, s0] = [bal(c, buyer.addr), bal(c, seller.addr)];
    const [w, way] = ({ buyer: [buyer, 0], seller: [seller, 1], referee: [ref, 1], nobody: [other, 2] } as const)[act];
    ok(c, step(c, w, { do: 'take', pot: id, way }));
    const toSeller = act === 'buyer' || (act === 'nobody' && referee);
    if (toSeller) assert.equal(bal(c, seller.addr), s0 + 5000);
    else assert.equal(bal(c, buyer.addr), b0 + 5000);
  }
});

test('a group pot pays out when full; after the end nobody can top it up to take the others\' coins', () => {
  const { c, people: [a, b, d, goal] } = setup(4);
  const terms = groupTerms({ to: goal.addr, goal: 6400, end: 600 });
  const id = open(c, a, terms, 100);
  no(c, /less than the smallest/, step(c, b, { do: 'put', pot: id }, 99));
  ok(c, step(c, b, { do: 'put', pot: id }, 6000), step(c, a, { do: 'put', pot: id }, 100));
  no(c, /not reached its goal/, step(c, d, { do: 'take', pot: id, way: 0 }));
  no(c, /too early/, step(c, d, { do: 'take', pot: id, way: 1 }));
  waitOut(c, 600);
  no(c, /too late/, step(c, goal, { do: 'put', pot: id }, 200));
  const before = [bal(c, a.addr), bal(c, b.addr)];
  ok(c, step(c, d, { do: 'take', pot: id, way: 1 }));
  assert.deepEqual([bal(c, a.addr), bal(c, b.addr)], [before[0] + 200, before[1] + 6000]);
  const full = open(c, a, terms, 6400);
  const was = bal(c, goal.addr);
  waitOut(c, 600);
  no(c, /has reached its goal/, step(c, d, { do: 'take', pot: full, way: 1 }));
  ok(c, step(c, d, { do: 'take', pot: full, way: 0 }));
  assert.equal(bal(c, goal.addr), was + 6400);
});

test('terms and steps that make no sense are refused', () => {
  const a = who().addr, b = who().addr;
  const good = betTerms({ a, b, referee: who().addr, stake: 5, join: 60, end: 600 });
  assert.equal(checkTerms(good), null);
  const way = (w: any): any => ({ kind: 'x', note: '', from: 'anyone', least: 1, ways: [w] });
  const bad: any[] = [null, [], {}, { ...good, extra: 1 }, { ...good, goal: 11 }, { ...good, least: 0 }, { ...good, least: 1.5 }, { ...good, ways: [] }, { ...good, until: 0 },
    { ...good, ways: Array(9).fill(good.ways[0]) }, { ...good, note: 'x'.repeat(81) }, { ...good, from: [a, a] }, { ...good, guards: [a] }, { ...good, kind: '<b>' },
    way({ by: 'anyone', to: 'any' }), way({ by: [a], to: 'back' }), way({ by: [a], to: 'nowhere' }), way({ by: [a], to: a, when: 'full' }), way({ by: [a], to: a, wait: 0 }),
    way({ by: [a], to: a, wait: 1e12 }), way({ by: [a], to: a, ask: 5 }), way({ by: [a], to: a, part: true })];
  for (const t of bad) assert.equal(typeof checkTerms(t), 'string', JSON.stringify(t));
  const id = '0'.repeat(64);
  for (const s of ['', '{', 'null', '[]', '{}', '{"do":"constructor"}', `{"do":"put","pot":"${id}" }`, `{"do":"put","do":"put","pot":"${id}"}`, `{"do":"put","pot":"${id}","__proto__":1}`,
    `{"do":"take","pot":"${id}","way":-1}`, `{"do":"take","pot":"${id}","way":0,"amount":5}`, `{"do":"burn","pot":"${id}"}`, `{"do":"put","pot":"${id}x"}`,
    `{"do":"ask","amount":5,"to":"${a}"}`, `{"do":"ask","to":"${a}","amount":-5}`, `{"do":"stop","of":"${id}"}`, `{"do":"finish","of":"${a}","id":"5"}`, '{"do":"here","x":1}', ' '.repeat(5000)]) {
    assert.equal(typeof parseStep(s), 'string', s);
  }
});

test('a random crowd never makes or loses a coin, and undoing blocks or reloading gives exactly the same chain', () => {
  const rnd = random(7);
  const { c, people } = setup(6, 30);
  const dir = tempDir();
  const other = new Chain(dir);
  for (const b of c.blocks.slice(1)) assert.equal(add(other, b), null);
  const snapshot = (x: ChainT) => JSON.stringify([[...x.pots].sort(), [...x.accounts].sort(), x.supply]);
  const start = snapshot(other);
  const at = c.height;
  const any = () => people[rnd(people.length)];
  /** Terms nobody would write by hand: any mix of ways out. */
  const wild = (w: Who): Terms => {
    const goal = 1 + rnd(3000);
    return { kind: 'x', note: '', from: rnd(2) ? 'anyone' : [w.addr, ...people.filter((p) => p !== w && rnd(2)).map((p) => p.addr)], least: 1 + rnd(400), ...(rnd(4) ? { goal } : {}), ...(rnd(2) ? { until: 1 + rnd(90) } : {}),
      ways: Array.from({ length: 1 + rnd(4) }, () => ({ by: rnd(3) ? [any().addr] : 'anyone' as const, to: rnd(2) ? 'back' : any().addr, ...(rnd(3) ? {} : { wait: 1 + rnd(60) }), ...(rnd(3) ? {} : { when: rnd(2) ? 'full' as const : 'short' as const }) })) };
  };
  const did = new Map<string, number>();
  for (let i = 0; i < 900; i++) {
    const pots = [...c.pots].filter(([, p]) => !p.closed || rnd(8) === 0).slice(-6);
    const [pot, p] = pots[rnd(Math.max(1, pots.length))] ?? [];
    let w = any(), s: Step | null = null, amount = 0;
    const own = c.accounts.get(w.addr)!;
    // Now and then everybody is quiet for a few minutes, or no heir's turn would ever come.
    const lull = rnd(30) === 0;
    if (lull) grow(c, miner.addr, 45, 5);
    const kind = lull ? 11 : rnd(12);
    if (kind < 2 || !pot || !p) {
      const o = people.filter((x) => x !== w);
      const terms = [() => betTerms({ a: w.addr, b: o[0].addr, referee: o[1].addr, stake: 900, join: 60, end: 90 }), () => dealTerms({ buyer: w.addr, seller: o[2].addr, referee: rnd(2) ? o[3].addr : undefined, end: 60 }),
        () => groupTerms({ to: o[1].addr, goal: 3000, end: 60 }), () => wild(w), () => wild(w)][rnd(5)]();
      if (checkTerms(terms)) continue;
      s = { do: 'open', terms };
      amount = terms.even ? terms.least : terms.least + rnd(2000);
    } else if (kind < 4) { s = { do: 'put', pot }; amount = p.terms.least + (p.terms.even ? 0 : rnd(900)); }
    else if (kind < 7) {
      const way = rnd(p.terms.ways.length), by = p.terms.ways[way].by;
      if (by !== 'anyone' && rnd(4)) w = people.find((x) => x.addr === by[rnd(by.length)]) ?? w;
      s = { do: 'take', pot, way };
    } else if (kind === 7) s = { do: 'ask', to: any().addr, amount: 1 + rnd(own.balance || 1) };
    else if (kind === 8) {
      const o = people.filter((x) => x !== w);
      s = { do: 'rules', rules: { limit: COIN * (1 + rnd(9)), wait: 60 + rnd(30), guards: [o[0].addr], refuge: o[1].addr, heir: o[2].addr, heirAfter: 120 + rnd(60) } };
    } else {
      const d = lull ? 'inherit' as const : (['finish', 'finish', 'finish', 'stop', 'rescue', 'inherit', 'here'] as const)[rnd(7)];
      // Whoever has been quiet the longest is the likeliest to have an heir who may take over.
      const quiet = [...people].sort((a, b) => (c.accounts.get(a.addr)!.safe?.seen?.height ?? 1e9) - (c.accounts.get(b.addr)!.safe?.seen?.height ?? 1e9));
      const of = d === 'inherit' ? quiet[0] : any(), h = c.accounts.get(of.addr)!, r = h.safe?.rules, ask = h.safe?.asked[0];
      const role = d === 'rescue' ? r?.guards[0] : d === 'inherit' ? r?.heir : d === 'stop' && rnd(2) ? r?.guards[0] : d === 'stop' ? of.addr : undefined;
      if (role) w = people.find((x) => x.addr === role)!;
      s = d === 'here' ? { do: d } : d === 'finish' || d === 'stop' ? { do: d, of: of.addr, id: ask?.id ?? '0'.repeat(64) } : { do: d, of: of.addr };
    }
    const txs = [step(c, w, s, amount)];
    if (rnd(4) === 0) txs.push(pay(w, any().addr, 1 + rnd(5000), txs[0].nonce + 1)); // two things in one block
    if (mine(c, txs) === null) did.set(s.do, (did.get(s.do) ?? 0) + 1);
    else grow(c, miner.addr, 1, 5);
  }
  assert.equal(did.size, 10, `not everything happened: ${[...did]}`);
  // The same history on another computer: undone by another branch, put back, and read from the file again.
  const branch = structuredClone(c.blocks.slice(at + 1).map((b) => ({ height: b.height, hash: b.hash, header: b.header, txs: b.txs })));
  const rival = tempChain();
  for (const b of c.blocks.slice(1, at + 1)) add(rival, b);
  assert.equal(other.tryReorg(structuredClone(grow(rival, who().addr, 5)), true).error, undefined);
  assert.equal(other.tryReorg(branch, true).error, undefined);
  assert.equal(snapshot(other), snapshot(c));
  assert.equal(snapshot(new Chain(dir)), snapshot(c), 'read from the file again');
  while (other.height > at) (other as any).disconnectTip();
  assert.equal(snapshot(other), start, 'all undone');
});

test('steps go through the waiting room and a block template, like payments', () => {
  const { c, people: [a, b] } = setup(2);
  const t = step(c, a, { do: 'open', terms: groupTerms({ to: b.addr, goal: 6400, end: 60 }) }, 700);
  assert.ok('txid' in c.submitTx(JSON.parse(JSON.stringify(t))));
  assert.ok('txid' in c.submitTx(step(c, b, { do: 'put', pot: txId(t) }, 500)));
  assert.match((c.submitTx(step(c, b, { do: 'take', pot: txId(t), way: 0 }, 0, { nonce: 1 })) as any).error, /not reached/);
  assert.match(mine(c, [signTx({ ...t, to: b.addr }, a.kp)])!, /addressed to its sender/);
  assert.equal((c.createTemplate(miner.addr) as any).txCount, 3);
  assert.equal(MAX_GIVERS, 64);
  assert.ok(DEFAULT_RULES.limit > 0);
});

test('the real chain has only payments: a stray step is dropped, changes no id, and nothing is limited', () => {
  const url = (f: string) => JSON.stringify(new URL(`../src/${f}`, import.meta.url).href);
  const code = `const t=await import(${url('tx.ts')}),k=await import(${url('crypto.ts')}),g=await import(${url('config.ts')}),{Chain}=await import(${url('chain.ts')});
    const w=k.generateKeyPair(),a=k.addressFromPublicKey(w.publicKey);
    const tx=t.signTx({from:w.publicKey,to:a,amount:1,fee:1,nonce:0,memo:''},w),odd={...tx,step:'{}'};
    const n=t.normalizeTx(odd);
    if('step' in n||t.checkTx(n)!==null||t.txId(odd)!==t.txId(tx))throw Error('a stray step changed a payment');
    if(!t.checkTx(odd))throw Error('step accepted');
    const c=new Chain(process.argv[1]);
    c.accounts.set(a,{balance:5e15,nonce:0});
    const big=t.signTx({from:w.publicKey,to:k.BURN_ADDRESS,amount:4e15,fee:10000,nonce:0,memo:''},w);
    const r=c.submitTx({...big,step:'{"do":"here"}'}); if(!r.txid)throw Error(r.error);
    console.log(JSON.stringify([g.CHAIN_ID,g.ADDRESS_PREFIX,g.TICKER,g.UPGRADE_HEIGHT,g.COINBASE_MATURITY,g.START_DIFFICULTY,g.CHECKPOINTS.length,c.blocks[0].hash]));`;
  const env = { ...process.env }; delete env.GROAT_TEST; delete env.GROAT_PORT;
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code, tempDir()], { env, encoding: 'utf8', cwd: fileURLToPath(new URL('..', import.meta.url)) });
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.deepEqual(got.slice(0, 7), ['groat-1', 'groat', 'GROAT', 500_000, 100, 16, 5]);
  assert.notEqual(got[7], tempChain().blocks[0].hash);
});
