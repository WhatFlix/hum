// The pocket wallet's mining screen, on the real page scripts: what mines, what keeps the screen on, and when.
import assert from 'node:assert/strict';
import { after, afterEach, describe, test } from 'node:test';
import { cleanupAll } from './helpers.ts';
import { openPhone } from './pocket-page.ts';
// @ts-ignore the page's own script, plain JavaScript
import { canStayAwake, stayAwake } from '../public/pocket/awake.js';

const phone = await openPhone();
after(() => { phone.close(); cleanupAll(); });
const start = async () => { phone.tap('Start mining'); await phone.settle(); };

// Whatever a test left behind, the next one starts on the wallet page with nothing mining.
afterEach(async () => {
  phone.locks.refuse = false;
  const has = (text: string) => phone.body.all().some((e) => e.tag === 'button' && e.textContent.startsWith(text));
  if (has('Create a new wallet')) return;
  if (!has('Start mining') && !has('Stop mining')) phone.byId('menuBtn')!.click();
  if (has('Stop mining')) phone.tap('Stop mining');
  await phone.settle();
});

describe('the mining screen', () => {
  test('keeps the screen on while you mine, and lets it sleep once you stop', async () => {
    await start();
    assert.equal(phone.locks.held, 1);
    assert.ok(phone.workers.size > 0);
    assert.match(phone.byId('mAwake')!.textContent, /screen stays on/);
    phone.tap('Stop mining');
    await phone.settle();
    assert.equal(phone.locks.held, 0);
    assert.equal(phone.workers.size, 0);
    assert.equal(phone.frames.size, 0, 'the game stops drawing too');
  });

  test('stopping and starting again at once still keeps it on', async () => {
    await start();
    phone.tap('Stop mining');
    phone.tap('Start mining');
    await phone.settle();
    assert.equal(phone.locks.held, 1);
    phone.tap('Stop mining');
    await phone.settle();
    assert.equal(phone.locks.held, 0);
  });

  test('asks again after a refusal, without waiting for you to leave and come back', async () => {
    phone.locks.refuse = true;
    await start();
    assert.equal(phone.locks.held, 0);
    assert.match(phone.byId('mAwake')!.textContent, /If your screen turns itself off/);
    phone.locks.refuse = false;
    await new Promise((r) => setTimeout(r, 4300)); // the next time it fetches work
    assert.equal(phone.locks.held, 1);
    phone.tap('Stop mining');
    await phone.settle();
  });

  test('lets the phone sleep on every other screen, such as the one with your 24 words', async () => {
    await start();
    phone.byId('menuBtn')!.click(); // settings
    await phone.settle();
    assert.equal(phone.locks.held, 0);
    assert.ok(phone.workers.size > 0, 'mining goes on');
    phone.byId('menuBtn')!.click(); // back to the wallet
    await phone.settle();
    assert.equal(phone.locks.held, 1);
    phone.tap('Stop mining');
    await phone.settle();
  });

  test('money on its way to the phone is shown, and only confirmed money fills the bar', async () => {
    phone.pool = { part: 0.02, pending: 9_000_000, owed: 1_000_000, sending: 6_000_000, paid: 40_000_000, payoutMin: 5_000_000 };
    await start();
    assert.match(phone.byId('mPaid')!.textContent, /0\.4 GROAT paid/);
    assert.match(phone.byId('mPart')!.textContent, /0\.06 GROAT has been sent and is confirming/);
    assert.equal(phone.byId('mBar')!.style.width, '20%');
    phone.tap('Stop mining');
    await phone.settle();
  });

  test('says how a round went to a screen reader', async () => {
    await start();
    assert.equal(phone.byId('view')!.querySelector('.say')!.getAttribute('role'), 'status');
    phone.tap('Stop mining');
    await phone.settle();
  });

  test('doesn\'t claim to keep an iPhone awake where that never worked', () => {
    const iphone = (os: string, standalone: boolean) => canStayAwake({ wakeLock: {}, standalone, userAgent: `Mozilla/5.0 (iPhone; CPU iPhone OS ${os} like Mac OS X)` });
    assert.equal(iphone('17_5', true), false, 'from the Home Screen, before iOS 18.4');
    assert.equal(iphone('18_3_2', true), false);
    assert.equal(iphone('18_4', true), true);
    assert.equal(iphone('17_5', false), true, 'in Safari it works');
    const ipad = (version: string, standalone?: boolean) => canStayAwake({ wakeLock: {}, standalone, maxTouchPoints: 5, userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)${version}` });
    assert.equal(ipad(' Version/17.5 Safari/604.1', true), false, 'an iPad calls itself a Mac');
    assert.equal(ipad('', true), false, 'and may not say which version');
    assert.equal(ipad(' Version/18.4 Safari/604.1', true), true);
    assert.equal(ipad(' Version/17.5 Safari/604.1', false), true);
    assert.equal(canStayAwake({ wakeLock: {}, userAgent: 'Mozilla/5.0 (Linux; Android 16)' }), true);
    assert.equal(canStayAwake({ userAgent: 'Mozilla/5.0 (Linux; Android 16)' }), false);
  });

  test('on such an iPhone the page tells you to keep the screen on yourself', async () => {
    const nav = navigator as any, before = nav.userAgent;
    Object.assign(nav, { standalone: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)' });
    try {
      await start();
      assert.match(phone.byId('mAwake')!.textContent, /If your screen turns itself off/);
    } finally { Object.assign(nav, { standalone: undefined, userAgent: before }); }
  });

  test('asking again while the last one is still closing works at once', async () => {
    let want = true;
    const awake = stayAwake(() => want);
    await awake.check();
    want = false; awake.check();
    want = true; await awake.check();
    await phone.settle();
    assert.equal(phone.locks.held, 1);
    want = false; awake.check();
    await phone.settle();
    assert.equal(phone.locks.held, 0);
  });

  test('removing the wallet stops the mining', async () => {
    await start();
    phone.byId('menuBtn')!.click();
    phone.tap('Remove');
    phone.body.all().find((e) => e.attrs.placeholder === 'REMOVE')!.value = 'REMOVE';
    phone.body.all().filter((e) => e.tag === 'button' && e.textContent === 'Remove').at(-1)!.click();
    await phone.settle();
    assert.equal(phone.workers.size, 0);
    assert.equal(phone.locks.held, 0);
    assert.ok(phone.button('Create a new wallet'));
  });
});
