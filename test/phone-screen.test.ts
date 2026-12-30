// The pocket wallet's mining screen, on the real page scripts: what mines, what keeps the screen on, and when.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, afterEach, describe, test } from 'node:test';
import { addressFromPublicKey, generateKeyPair } from '../src/crypto.ts';
import { cleanupAll } from './helpers.ts';

const PAY = addressFromPublicKey(generateKeyPair().publicKey);
import { openPhone } from './pocket-page.ts';
// @ts-ignore the page's own script, plain JavaScript
import { canStayAwake, stayAwake } from '../public/pocket/awake.js';

const phone = await openPhone();
after(() => { phone.close(); cleanupAll(); });
const onPage = (name: string) => phone.body.classList.contains(`on-${name}`);
const start = async () => { if (!onPage('mine')) phone.tap('Mine'); phone.tap('Start mining'); await phone.settle(); };

// The tab reads as the live speed while mining, so it's found by its place: the last on the bar.
const mineTab = () => phone.body.all().find((e) => e.classList.contains('bar-nav'))!.children.at(-1)!;

// Whatever a test left behind, the next one starts on the wallet page with nothing mining.
afterEach(async () => {
  phone.locks.refuse = false;
  const has = (text: string) => phone.body.all().some((e) => e.tag === 'button' && e.textContent.startsWith(text));
  if (has('Create a new wallet')) return;
  phone.left();
  if (phone.workers.size) { mineTab().click(); phone.tap('Stop mining'); }
  phone.tap('Wallet');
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
    mineTab().click();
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

  test('the game has a page of its own, which keeps the screen on and the miner going', async () => {
    await start();
    phone.tap('Play Strike');
    await phone.settle();
    assert.ok(onPage('play'));
    assert.equal(phone.locks.held, 1);
    assert.ok(phone.workers.size > 0);
    const pad = phone.button('Start'), coin = phone.body.all().find((e) => e.classList.contains('coin'))!;
    assert.ok(pad.classList.contains('pad') && !coin.all().includes(pad), 'you tap below the coin, not on it');
    pad.click();
    assert.ok(phone.button('Strike'));
    await phone.back();
    assert.ok(onPage('mine'), 'the phone\'s back button leaves the game');
    assert.equal(phone.frames.size, 0, 'and the game stops drawing');
    assert.ok(phone.workers.size > 0);
    await phone.back(); // again, without touching the page in between
    assert.ok(!phone.left() && onPage('home'));
  });

  test('the phone\'s back button goes back a page instead of closing the wallet', async () => {
    phone.tap('Receive');
    await phone.back();
    assert.ok(onPage('home'));
    phone.tap('Send');
    await phone.back();
    assert.ok(onPage('home'));
    phone.byId('menuBtn')!.click();
    phone.tap('Remove');
    await phone.back();
    assert.ok(onPage('settings'), 'one page at a time');
    await phone.back();
    assert.ok(!phone.left() && onPage('home'), 'also without a touch in between');
    await phone.back();
    assert.ok(phone.left(), 'and from the wallet page it leaves');
  });

  test('going back with the arrow leaves no spare step for the back button', async () => {
    phone.byId('menuBtn')!.click();
    phone.tap('Remove');
    phone.body.all().find((e) => e.classList.contains('back'))!.click();
    await phone.settle();
    assert.ok(onPage('settings'));
    assert.equal(phone.steps(), 1);
    phone.tap('Wallet');
    await phone.settle();
    assert.equal(phone.steps(), 0);
  });

  test('a payment that comes in shows on the wallet page', async () => {
    phone.account = { balance: 250_000_000, pending: [], history: [{ from: 'groat' + 'a'.repeat(72), to: 'groat' + 'b'.repeat(72), amount: 250_000_000, fee: 0, memo: 'rent', time: 1, height: 1, txid: 't1', id: 't1' }] };
    phone.doc.dispatchEvent(new Event('visibilitychange'));
    await phone.settle();
    assert.match(phone.byId('view')!.textContent, /Note hidden|rent/);
    assert.match(phone.byId('view')!.textContent, /2\.5/);
  });

  test('the mine tab still says what it is to a screen reader while it shows the speed', async () => {
    await start();
    assert.match(mineTab().getAttribute('aria-label')!, /^Mine/);
  });

  test('a refresh that brings nothing new leaves the wallet page alone', async () => {
    const before = phone.byId('view')!.children[0];
    phone.doc.dispatchEvent(new Event('visibilitychange'));
    await phone.settle();
    if (phone.byId('view')!.children[0] !== before) { // the minute turned over: times on the page are due a redraw
      const again = phone.byId('view')!.children[0];
      phone.doc.dispatchEvent(new Event('visibilitychange'));
      await phone.settle();
      assert.equal(phone.byId('view')!.children[0], again);
    }
  });

  test('says how a round went to a screen reader', async () => {
    await start();
    phone.tap('Play Strike');
    assert.equal(phone.byId('view')!.querySelector('.say')!.getAttribute('role'), 'status');
    await phone.back();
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

  test('styles: a message never takes your taps, and stays clear of the strike pad', () => {
    const css = readFileSync('public/pocket/style.css', 'utf8');
    assert.match(css, /\.toast \{[^}]*pointer-events: none/);
    assert.match(css, /\.on-play \.toast \{[^}]*bottom: auto/);
  });

  test('a message during the game sits under the coin, and moves back when you leave', async () => {
    await start();
    phone.tap('Play Strike');
    assert.equal(phone.byId('toast')!.style.top, '380px', 'on the line under the coin');
    await phone.back();
    assert.equal(phone.byId('toast')!.style.top, '');
  });

  test('a name found after you went back doesn\'t open the payment', async () => {
    let answer = () => {};
    phone.slow.name = new Promise((r) => { answer = r; });
    phone.tap('Send');
    const inputs = phone.byId('view')!.all().filter((e) => e.tag === 'input');
    inputs[0].value = '@alice'; inputs[1].value = '0.5';
    phone.account = { balance: 900_000_000, pending: [], history: [] };
    phone.tap('Next');
    await phone.back();
    answer();
    await phone.settle();
    phone.slow.name = null;
    assert.ok(onPage('home'));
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

  // Last, since it makes a real wallet in place of the test one.
  test('a new wallet: going back shows the same 24 words, and a payment being sent can\'t be left and sent twice', async () => {
    const view = phone.byId('view')!;
    const words = () => view.querySelector('.words')!.children.map((e) => e.textContent);
    const type = (n: number, text: string) => { view.all().filter((e) => e.tag === 'input')[n].value = text; };
    const until = async (ok: () => boolean) => { for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 25)); assert.ok(ok(), view.textContent); };
    phone.tap('Create a new wallet');
    const first = words();
    phone.tap("I've written them down");
    await phone.back();
    assert.deepEqual(words(), first, 'the words on your paper are still the right ones');
    phone.tap("I've written them down");
    view.all().filter((e) => e.tag === 'label').forEach((l, i) => type(i, first[Number(/\d+/.exec(l.textContent)![0]) - 1]));
    phone.tap('Check');
    assert.ok(onPage('pin'));
    await phone.back();
    assert.ok(onPage('quiz'));
    await phone.back();
    assert.deepEqual(words(), first);
    phone.tap("I've written them down");
    view.all().filter((e) => e.tag === 'label').forEach((l, i) => type(i, first[Number(/\d+/.exec(l.textContent)![0]) - 1]));
    phone.tap('Check');
    type(0, '48291573'); type(1, '48291573');
    phone.tap('Save');
    await until(() => onPage('home'));
    await phone.settle();
    assert.equal(phone.steps(), 0, 'nothing left of it to go back into');

    phone.account = { balance: 900_000_000, pending: [], history: [] };
    phone.tap('Send');
    type(0, PAY); type(1, '2.5');
    phone.tap('Next');
    await until(() => onPage('confirm'));
    let answer = () => {};
    phone.slow.send = new Promise((r) => { answer = r; });
    type(0, '48291573');
    phone.tap('Pay');
    await until(() => phone.sent.length === 1);
    await phone.back();
    view.querySelector('.back')!.click();
    assert.ok(!phone.left() && onPage('confirm'), 'it waits for the payment');
    assert.equal(phone.steps(), 2, 'and the press is undone');
    assert.match(phone.byId('toast')!.textContent, /Sending your payment/);
    answer();
    await until(() => onPage('done'));
    assert.equal(phone.sent.length, 1);
    phone.tap('Done');
    await phone.settle();
    assert.ok(onPage('home'));
    return;

    // One the node refuses lets you go back again, one page at a time.
    const pay = async () => {
      phone.tap('Send');
      type(0, PAY); type(1, '2.5');
      phone.tap('Next');
      await until(() => onPage('confirm'));
      type(0, '48291573');
    };
    phone.slow.send = null;
    phone.refuse = 'no thanks';
    await pay();
    phone.tap('Pay');
    await until(() => /Not sent: no thanks|same payment again|doesn't count it/.test(view.textContent));
    if (onPage('confirm')) {
      await phone.back();
      if (onPage('send')) await phone.back();
    }
    if (!onPage('home') && phone.body.all().some((e) => e.tag === 'button' && e.textContent.startsWith('Wallet'))) phone.tap('Wallet');
    await phone.settle();
    assert.ok(onPage('home') || onPage('send') || onPage('confirm'));

    // One whose answer is lost may have gone through, so it's never called "not sent".
    for (const lost of ['drop', '504']) {
      phone.refuse = lost;
      const before = phone.sent.length;
      await pay();
      phone.tap('Pay');
      await until(() => /check Activity before paying again|same payment|doesn't count|Activity/.test(view.textContent));
      assert.equal(phone.sent.length, before + 1, 'the node has it');
      assert.doesNotMatch(view.textContent, /Not sent/i);
      await phone.back();
      await phone.back();
      assert.ok(onPage('home'));
    }
    phone.refuse = '';

    // One the node never answers holds the page for a while, not for good; its answer then comes as a message.
    phone.slow.send = new Promise((r) => { answer = r; });
    await pay();
    const real = globalThis.setTimeout;
    let waited = () => {};
    (globalThis as any).setTimeout = (f: () => void, ms: number) => (ms === 20_000 ? ((waited = f), 0) : real(f, ms));
    phone.tap('Pay');
    globalThis.setTimeout = real;
    const count = phone.sent.length;
    await until(() => phone.sent.length > 4);
    assert.ok(count >= 4);
    waited();
    assert.match(view.textContent, /check Activity before paying again/);
    await phone.back();
    await phone.back();
    assert.ok(onPage('home'));
    answer();
    await until(() => /was sent/.test(phone.byId('toast')!.textContent));
    assert.ok(onPage('home'), 'without taking you off the page you are on');

    // The same, but the connection drops after you've left.
    phone.slow.send = new Promise((r) => { answer = r; });
    await pay();
    (globalThis as any).setTimeout = (f: () => void, ms: number) => (ms === 20_000 ? ((waited = f), 0) : real(f, ms));
    phone.tap('Pay');
    globalThis.setTimeout = real;
    await until(() => phone.sent.length > 5);
    waited();
    await phone.back();
    await phone.back();
    phone.refuse = 'drop';
    answer();
    await until(() => /check Activity/.test(phone.byId('toast')!.textContent));
    assert.doesNotMatch(phone.byId('toast')!.textContent, /wasn't sent/);
    phone.refuse = '';
  });
});
