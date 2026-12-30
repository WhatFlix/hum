// Blocks a new node has just downloaded stay on trial, so a heavier real chain can still replace them.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Chain } from '../src/chain.ts';
import { add, cleanupAll, grow, tempDir, who } from './helpers.ts';

after(cleanupAll);

test('while blocks are on trial, a deeper rewrite than the usual limit can still be followed', () => {
  const dir = tempDir(), rivalDir = tempDir();
  const c = new Chain(dir, { maxReorgDepth: 4 }), rival = new Chain(rivalDir, { maxReorgDepth: 4 });
  const miner = who();
  for (const b of grow(c, miner.addr, 3)) assert.equal(add(rival, b), null);
  grow(c, who().addr, 8);
  const deep = structuredClone(grow(rival, who().addr, 9));
  assert.match(c.tryReorg(deep, true).error ?? '', /limit/);
  c.trialFrom = 3;
  assert.equal(c.tryReorg(deep, true).error, undefined);
  assert.equal(c.height, 12);
});
