// Friend packages: Windows ones carry Node.js so friends install nothing; the starters must use it.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { bundledRuntime, makeSharePackage, starters } from '../src/share.ts';

/** Lists a zip's entry names and reads one entry, from its central directory. */
function readZip(buf: Buffer) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const files = new Map<string, () => Buffer>();
  for (let i = 0; i < count; i++) {
    const size = buf.readUInt32LE(p + 20), nameLen = buf.readUInt16LE(p + 28), extra = buf.readUInt16LE(p + 30), comment = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString();
    files.set(name, () => {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      return inflateRawSync(buf.subarray(start, start + size));
    });
    p += 46 + nameLen + extra + comment;
  }
  return files;
}

describe('friend package', () => {
  test('Windows starters prefer the bundled runtime, then fall back to an installed Node', () => {
    const bat = starters().find((e) => e.name === 'Start Groat.bat')!.data.toString();
    const stop = starters().find((e) => e.name === 'Stop Groat.bat')!.data.toString();
    for (const s of [bat, stop]) assert.match(s, /if exist "runtime\\node\.exe" set "NODE=%~dp0runtime\\node\.exe"/);
    assert.ok(bat.indexOf('goto haveNode') < bat.indexOf('where node'), 'bundled Node is checked before looking for an installed one');
    assert.match(bat, /"%NODE%" --no-warnings src\\daemon\.ts up/);
    assert.doesNotMatch(bat, /^node /m, 'nothing calls a bare "node" any more');
  });

  test('a package without the runtime asks friends to install Node and has no runtime folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'groat-share-'));
    try {
      const r = await makeSharePackage([], dir, { runtime: false });
      const files = readZip(readFileSync(r.path));
      assert.ok(![...files.keys()].some((n) => n.includes('/runtime/')));
      assert.match(files.get('Groat/START HERE.txt')!().toString(), /Install Node\.js/);
      assert.ok(files.has('Groat/PROTOCOL.md'), 'the download includes the protocol description the README points to');
      assert.match(files.get('Groat/PROTOCOL.md')!().toString(), /chain id `groat-1`/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('on Windows the runtime is the running node.exe, with its licence beside it', { skip: process.platform !== 'win32' }, () => {
    const rt = bundledRuntime();
    assert.ok(rt, 'Node is bundled on Windows when the licence file is present');
    const names = rt!.map((e) => e.name);
    assert.deepEqual(names, ['runtime/node.exe', 'runtime/LICENSE.txt', 'runtime/README.txt']);
    assert.ok(rt![0].data.equals(readFileSync(process.execPath)), 'an exact copy of this Node');
    assert.match(rt![1].data.toString(), /^Node\.js is licensed for use as follows/);
  });
});
