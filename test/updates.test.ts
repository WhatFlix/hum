// Signed updates stay off while RELEASE_KEYS is empty: nothing unsigned is installed.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NO_KEYS, RELEASE_KEYS, usableKeys, verifyRelease } from '../src/release.ts';
import { Updater } from '../src/updater.ts';

test('the committed release key list is empty, and an empty list accepts nothing', () => {
  assert.deepEqual(RELEASE_KEYS, []);
  assert.deepEqual(usableKeys(), []);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const fake = Buffer.from('groat-release-1\n');
  const sig = sign(null, fake, privateKey);
  assert.throws(() => verifyRelease(fake, [sig]), new RegExp(NO_KEYS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(publicKey.asymmetricKeyType, 'ed25519');
});

test('install refuses while updates are not set up', async () => {
  const data = mkdtempSync(join(tmpdir(), 'groat-update-'));
  const updater = new Updater({ data, base: 'http://127.0.0.1:9', start: () => () => {} });
  await assert.rejects(() => updater.install('a'.repeat(64)), new RegExp(NO_KEYS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(updater.status().set, false);
  assert.equal(updater.status().why, NO_KEYS);
});
