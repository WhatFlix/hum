// Release signing helpers refuse an empty key list and never ship a private key.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { KEY_LIST, NEEDED, RELEASE_KEYS, usableKeys } from '../src/release.ts';

test('release keys stay empty until SEBA adds the public halves', () => {
  assert.deepEqual(RELEASE_KEYS, []);
  assert.equal(usableKeys().length, 0);
  assert.equal(NEEDED, 2);
  assert.equal(KEY_LIST, 1);
  const src = readFileSync(new URL('../src/release.ts', import.meta.url), 'utf8');
  assert.match(src, /export const RELEASE_KEYS: readonly ReleaseKey\[] = \[]/);
  assert.doesNotMatch(src, /BEGIN (OPENSSH |ENCRYPTED )?PRIVATE KEY/);
});
