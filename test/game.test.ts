// The pocket wallet's coin-striking game: its rules, and that it stays apart from the wallet.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
// @ts-ignore the page's own script, plain JavaScript
import { createGame, GOLD_POINTS, LIVES, mountGame } from '../public/pocket/game.js';

const FRAME = 1 / 60;
const gap = (g: any) => Math.abs(((((g.at - g.pos + 0.5) % 1) + 1) % 1) - 0.5);
/** Lets the marker run to the middle of the arc. */
function toArc(g: any) {
  for (let i = 0; i < 600; i++) {
    if (gap(g) < g.half * 0.3) return;
    assert.equal(g.step(FRAME), null, 'the arc was not missed on the way');
  }
  assert.fail('the marker never reached the arc');
}
/** A repeatable stand-in for Math.random. */
const seeded = (n = 7) => () => (n = (n * 16807) % 2147483647) / 2147483647;

describe('the coin-striking game', () => {
  test('waits for you, then a tap on the arc scores and a tap off it costs a life', () => {
    const g = createGame(seeded());
    assert.equal(g.step(FRAME), null);
    assert.equal(g.tap(), null);
    assert.equal(g.pos, 0, 'nothing moves before a round');
    g.start();
    toArc(g);
    assert.equal(g.tap(), 'perfect');
    assert.equal(g.score, 2);
    assert.equal(g.streak, 1);
    assert.equal(g.tap(), 'miss', 'the next arc is always further on');
    assert.equal(g.lives, LIVES - 1);
    assert.equal(g.streak, 0);
  });

  test('letting the marker run past every arc ends the round, one life each', () => {
    const g = createGame(seeded());
    g.start();
    let misses = 0;
    for (let i = 0; i < 6000 && g.phase === 'play'; i++) if (g.step(FRAME) === 'miss') misses++;
    assert.equal(misses, LIVES);
    assert.equal(g.phase, 'over');
    g.start();
    assert.deepEqual([g.phase, g.lives, g.score], ['play', LIVES, 0], 'and a new round starts afresh');
  });

  test('stays playable however long the round: every arc can be reached and hit, at top speed too', () => {
    for (const seed of [1, 2, 3, 99, 12345]) {
      const g = createGame(seeded(seed));
      g.start();
      for (let i = 0; i < 400; i++) { toArc(g); assert.notEqual(g.tap(), 'miss'); }
      assert.equal(g.lives, LIVES);
      const window = (2 * g.half) / g.speed;
      assert.ok(window > 0.05 && window < 0.1, `hard but possible: ${window.toFixed(3)} s`);
    }
  });

  test('a page that was paused does not lose you a life', () => {
    const g = createGame(seeded());
    g.start();
    assert.equal(g.step(3600), null);
    assert.equal(g.lives, LIVES);
  });

  test('a real share turns only the next arc gold', () => {
    const g = createGame(seeded());
    g.start();
    g.share();
    assert.equal(g.gold, false, 'the arc in play stays as it is');
    toArc(g); g.tap();
    assert.equal(g.gold, true);
    const before = g.score;
    toArc(g); g.tap();
    assert.equal(g.score - before, GOLD_POINTS);
    assert.equal(g.gold, false);
  });

  test('each hit turns the marker round, eight in a row double the points, and just outside the arc is a miss', () => {
    const g = createGame(seeded());
    g.start();
    for (let i = 1; i <= 8; i++) {
      const way = g.dir;
      toArc(g); g.tap();
      assert.equal(g.dir, -way);
      assert.equal(g.multiplier(), i < 8 ? 1 : 2);
    }
    for (const [past, result] of [[-0.002, 'hit'], [0.002, 'miss']] as const) {
      g.pos = (((g.at - g.dir * (g.half + past)) % 1) + 1) % 1;
      assert.equal(g.tap(), result);
    }
  });

  test('no arc can slip by between two frames, on a slow phone or a fast one', () => {
    for (const fps of [20, 60, 120]) {
      const g = createGame(seeded(fps));
      g.start();
      for (let hits = 0; hits < 300; hits++) {
        let i = 0;
        while (gap(g) > g.half) {
          assert.equal(g.step(1 / fps), null, `${fps} fps, arc ${hits}`);
          assert.ok(i++ < 2000);
        }
        g.tap();
      }
    }
  });

  test('on the page: a tap starts a round and strikes, a scroll does neither', () => {
    const ctx: any = new Proxy({}, { get: (_t, k) => (/^create\w+Gradient$/.test(String(k)) ? () => ({ addColorStop() {} }) : () => {}), set: () => true });
    const canvas: any = Object.assign(new EventTarget(), { clientWidth: 300, style: {}, getContext: () => ctx });
    Object.assign(globalThis, { devicePixelRatio: 1, matchMedia: () => ({ matches: true }), ResizeObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: () => 1, cancelAnimationFrame() {} });
    let g: any = null;
    const game = mountGame(canvas, { onChange: (x: any) => { g = x; } });
    const send = (type: string, more = {}) => canvas.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { isPrimary: true, button: 0, ...more }));
    send('pointerdown'); // the start of a scroll: no click follows
    assert.equal(g, null);
    send('pointerdown'); send('click');
    assert.equal(g.phase, 'play');
    assert.equal(canvas.style.touchAction, 'none', 'and during a round the page keeps still');
    send('pointerdown', { button: 2 });
    assert.equal(g.lives, LIVES);
    send('pointerdown', { isPrimary: false });
    assert.equal(g.lives, LIVES - 1, 'two thumbs can play');
    for (let left = LIVES - 2; left >= 0; left--) { send('pointerdown'); send('click'); assert.equal(g.lives, left, 'one tap, one strike'); }
    assert.equal(g.phase, 'over');
    assert.notEqual(canvas.style.touchAction, 'none');
    game.stop();
  });

  test('the strike pad plays the game from below the coin, one tap to one strike', () => {
    const ctx: any = new Proxy({}, { get: (_t, k) => (/^create\w+Gradient$/.test(String(k)) ? () => ({ addColorStop() {} }) : () => {}), set: () => true });
    const canvas: any = Object.assign(new EventTarget(), { clientWidth: 300, style: {}, getContext: () => ctx });
    const pad: any = new EventTarget();
    Object.assign(globalThis, { devicePixelRatio: 1, matchMedia: () => ({ matches: true }), ResizeObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: () => 1, cancelAnimationFrame() {} });
    let g: any = null;
    const taps: string[] = [];
    const game = mountGame(canvas, { pad, onChange: (x: any) => { g = x; }, onTap: (r: string) => { taps.push(r); } });
    const send = (type: string, more = {}) => { const e = Object.assign(new Event(type, { cancelable: true }), { isPrimary: true, button: 0, ...more }); pad.dispatchEvent(e); return e; };
    send('pointerdown'); send('click');
    assert.equal(g.phase, 'play');
    assert.deepEqual(taps, [], 'starting is not a strike');
    for (let left = LIVES - 1; left >= 0; left--) { send('pointerdown'); send('click'); assert.equal(g.lives, left); }
    assert.equal(g.phase, 'over', 'the tap that ends a round does not start the next');
    send('pointerdown'); send('click');
    assert.equal(g.phase, 'over', 'nor does one just after it, meant for the round that ended');
    assert.equal(taps.length, LIVES);
    assert.ok(send('keydown', { key: ' ' }).defaultPrevented && send('keyup', { key: ' ' }).defaultPrevented, 'the space bar is one tap too');
    game.stop();
  });

  test('has no way to the wallet, the miner, storage or the network', () => {
    const src = readFileSync('public/pocket/game.js', 'utf8');
    assert.doesNotMatch(src, /\bimport\b|\bfetch\b|XMLHttpRequest|WebSocket|localStorage|Worker\b/);
  });
});
