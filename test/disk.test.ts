// A nearly full disk: a write that saves only part of the data, then "no space left".
// Nothing already saved may be harmed, nothing may be reported as saved when it wasn't, and no peer may be blamed.
import { after, afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { Chain, SAVE_FAILED } from '../src/chain.ts';
import { writeFileAtomic } from '../src/safefile.ts';
import { Wallet } from '../src/wallet.ts';
import { add, cleanupAll, FEE, grow, makeBlock, pay, stateOf, tempChain, tempDir, who } from './helpers.ts';

const realWrite = fs.writeSync;
const realError = console.error;
/** From now on the disk has `room` bytes left (shared by every file), as Linux behaves: a short write, then ENOSPC. */
function diskHas(room: number) {
  console.error = () => {};
  (fs as any).writeSync = (fd: number, data: Buffer, at = 0, len = data.length - at) => {
    if (room <= 0) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    const n = Math.min(len, room);
    room -= n;
    return realWrite(fd, data, at, n);
  };
  syncBuiltinESMExports();
}
function diskIsFine() {
  (fs as any).writeSync = realWrite;
  console.error = realError;
  syncBuiltinESMExports();
}

afterEach(diskIsFine);
after(cleanupAll);

describe('a nearly full disk', () => {
  test('a save that runs out of room fails, and leaves the old file and no half-written copy', () => {
    const file = join(tempDir(), 'x.json');
    writeFileAtomic(file, '{"a":1}');
    diskHas(5);
    assert.throws(() => writeFileAtomic(file, '{"a":2,"b":3}'), /ENOSPC/);
    diskIsFine();
    assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
    assert.equal(fs.existsSync(`${file}.tmp`), false);
  });

  test('the wallet still opens, wherever the room runs out, and only keeps addresses it saved', () => {
    for (const room of [0, 100, 4_096, 9_000, 13_000, 20_000]) {
      const file = join(tempDir(), 'wallet.json');
      const w = new Wallet(file);
      const main = w.main.address;
      diskHas(room);
      let made: string | null = null;
      try { made = w.create('second').address; } catch { /* told it wasn't saved */ }
      diskIsFine();
      const again = new Wallet(file);
      assert.equal(again.main.address, main, `room ${room}`);
      if (made) assert.ok(again.get(made), `room ${room}: an address reported as made must be in the file`);
      else assert.equal(w.keys.length, 1, `room ${room}: an address that wasn't saved isn't shown`);
    }
  });

  test('a good wallet opens even when there is no room to refresh its backup copy', () => {
    const file = join(tempDir(), 'wallet.json');
    const main = new Wallet(file).main.address;
    fs.writeFileSync(`${file}.bak`, 'cut off');
    diskHas(0);
    const again = new Wallet(file);
    diskIsFine();
    assert.equal(again.main.address, main);
  });

  test('a block that cannot be saved is not added; once there is room, nothing is missing after a restart', () => {
    const dir = tempDir();
    const chain = tempChain(dir);
    const a = who();
    grow(chain, a.addr, 5);
    const before = stateOf(chain);
    for (const room of [0, 50]) {
      diskHas(room);
      assert.equal(add(chain, makeBlock(chain, a.addr)), SAVE_FAILED);
      diskIsFine();
      assert.deepEqual(stateOf(chain), before);
    }
    grow(chain, a.addr, 3);
    const again = new Chain(dir);
    assert.deepEqual(stateOf(again), stateOf(chain));
    assert.equal(fs.readdirSync(dir).some((f) => f.includes('damaged')), false);
  });

  test('switching to a heavier branch with no room is "try later", never a bad peer', () => {
    const dir = tempDir();
    const ours = tempChain(dir);
    const theirs = tempChain();
    const a = who();
    const b = who();
    for (const block of grow(ours, a.addr, 3)) assert.equal(add(theirs, block), null);
    const paid = pay(a, b.addr, 1_000, 0, { fee: FEE });
    assert.equal(add(ours, makeBlock(ours, a.addr, [paid])), null);
    const branch = grow(theirs, b.addr, 4);
    diskHas(600);
    const r = ours.tryReorg(structuredClone(branch), true);
    diskIsFine();
    assert.equal(r.later, true);
    assert.equal(r.invalid, undefined);
    assert.ok(ours.height >= 3);
    assert.ok(ours.txIndex.size + ours.mempool.size > ours.height, 'our payment is still mined or waiting');
    assert.deepEqual(stateOf(new Chain(dir)).tip, ours.tip.hash);
    assert.equal(ours.tryReorg(structuredClone(branch), true).error, undefined);
    assert.equal(ours.tip.hash, theirs.tip.hash);
    assert.equal(new Chain(dir).tip.hash, theirs.tip.hash);
  });
});
