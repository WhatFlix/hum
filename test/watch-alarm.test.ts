// A deep switch raises an alarm that survives a restart, and looking at it clears it.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { DEEP_SWITCH, Watch } from '../src/watch.ts';
import { add, cleanupAll, grow, makeBlock, tempChain, tempDir, who } from './helpers.ts';

after(cleanupAll);

test('undoing half an hour of blocks raises an alarm that a restart does not clear', () => {
  const dir = tempDir();
  const c = tempChain(dir), rival = tempChain();
  const miner = who();
  for (const b of grow(c, miner.addr, 4)) assert.equal(add(rival, b), null);
  const file = join(dir, 'chain-watch.json');
  const w = new Watch(c, file, () => false);
  grow(c, who().addr, DEEP_SWITCH);
  assert.equal(c.tryReorg(structuredClone(grow(rival, who().addr, DEEP_SWITCH + 1)), true).error, undefined);
  assert.ok(w.alarm, 'alarm after a deep switch');
  const id = w.alarm!.id;
  const again = new Watch(c, file, () => false);
  assert.equal(again.alarm?.id, id);
  assert.equal(again.look('nope'), false);
  assert.equal(again.look(id), true);
  assert.equal(again.alarm, null);
});
