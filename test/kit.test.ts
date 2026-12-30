// Invite sheets tell a friend to phone first and to check the download's fingerprint.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DOWNLOAD_URL, inviteSheet } from '../src/kit.ts';

test('an invite asks for a phone call and a fingerprint read aloud', () => {
  const html = inviteSheet({ from: null, pocketUrl: null, pocketQr: '', internet: false, nodeAddress: '1.2.3.4:7778' });
  assert.equal(DOWNLOAD_URL, 'https://github.com/WhatFlix/hum/releases/latest');
  assert.match(html, /Phone me first/);
  assert.match(html, /fingerprint/);
  assert.match(html, /Groat-Windows\.zip/);
  assert.match(html, /fake until you have phoned me/);
  assert.doesNotMatch(html, /releases\/latest\/download\/Groat\.zip/);
});
