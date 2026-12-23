// Strike: a small one-thumb game for the pocket wallet's mining screen. Groats were struck by hand: a marker
// circles the coin, and you tap as it crosses the glowing arc. Just for fun: it never touches the wallet, the
// miner or what anyone earns. A share the phone really sent to the pool turns the next arc gold.
//
// The rules (createGame) know nothing about the screen, so the tests can play them. mountGame draws them.

export const LIVES = 3;
const START_SPEED = 0.42; // turns a second
const TOP_SPEED = 1.05;
const START_HALF = 0.062; // half the arc's width, in turns
const LEAST_HALF = 0.03;
export const GOLD_POINTS = 10;

/** `turns` brought into [-0.5, 0.5): how far one point on the ring is from another. */
const wrap = (turns) => ((((turns + 0.5) % 1) + 1) % 1) - 0.5;

export function createGame(rand = Math.random) {
  const g = { phase: 'ready', pos: 0, dir: 1, speed: START_SPEED, at: 0.3, half: START_HALF, gold: false, goldNext: false, score: 0, streak: 0, lives: LIVES };
  const nextArc = () => {
    g.at = (((g.pos + g.dir * (0.24 + rand() * 0.2)) % 1) + 1) % 1; // always ahead, with time to react
    g.gold = g.goldNext;
    g.goldNext = false;
  };
  const miss = () => {
    g.streak = 0;
    g.lives--;
    if (g.lives <= 0) g.phase = 'over';
    else nextArc();
    return 'miss';
  };
  g.start = () => {
    Object.assign(g, { phase: 'play', dir: 1, speed: START_SPEED, half: START_HALF, score: 0, streak: 0, lives: LIVES });
    nextArc();
  };
  /** Moves the marker on by `dt` seconds. Returns 'miss' if it left the arc behind untapped. */
  g.step = (dt) => {
    if (g.phase !== 'play') return null;
    const ahead = wrap((g.at - g.pos) * g.dir) - g.speed * Math.min(Math.max(dt, 0), 0.05); // a paused page never jumps
    g.pos = (((g.at - g.dir * ahead) % 1) + 1) % 1;
    return ahead < -g.half ? miss() : null;
  };
  /** Returns 'perfect', 'hit' or 'miss', or null when no round is on. */
  g.tap = () => {
    if (g.phase !== 'play') return null;
    const off = Math.abs(wrap(g.at - g.pos));
    if (off > g.half) return miss();
    const perfect = off <= g.half * 0.35;
    g.streak++;
    g.score += (g.gold ? GOLD_POINTS : perfect ? 2 : 1) * g.multiplier();
    g.dir = -g.dir;
    g.speed = Math.min(TOP_SPEED, g.speed * 1.025);
    g.half = Math.max(LEAST_HALF, g.half * 0.985);
    nextArc();
    return perfect ? 'perfect' : 'hit';
  };
  g.multiplier = () => Math.min(5, 1 + Math.floor(g.streak / 8));
  /** The phone sent a real share: the next arc is gold. */
  g.share = () => { g.goldNext = true; };
  return g;
}

const TAU = Math.PI * 2;
const C = { track: 'rgba(255,255,255,.07)', ember: '#ff7a45', gold: '#ffd166', ink: '#eeedf3', dark: '#1b1f2a', worn: '#3f4656', bad: '#fb7185' };

const LEGEND = '+ GROAT + PROOF OF WORK ';
/**
 * Draws the silver groat, 62 units in radius around 0,0: a beaded rim, lettering, a long cross with flared ends and
 * three pellets in each quarter, as on the medieval coin. `design` is how strongly it's struck, 0 to 1.
 */
export function drawCoin(ctx, design = 1) {
  const disc = (x, y, r, color) => { ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fillStyle = color; ctx.fill(); };
  const metal = ctx.createLinearGradient(-44, -44, 44, 44);
  for (const [at, c] of [[0, '#f3f5f9'], [0.42, '#b4bbc8'], [0.66, '#d3d8e1'], [1, '#7a8191']]) metal.addColorStop(at, c);
  disc(0, 0, 62, metal);
  if (ctx.createConicGradient) { // the way light fans out across worn silver
    const light = ctx.createConicGradient(0.6, 0, 0);
    for (let i = 0; i <= 8; i++) light.addColorStop(i / 8, i % 2 ? 'rgba(70,78,96,.26)' : 'rgba(255,255,255,.34)');
    disc(0, 0, 62, light);
  }
  const line = (r, color, width) => { ctx.beginPath(); ctx.arc(0, 0, r, 0, TAU); ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke(); };
  line(61.2, 'rgba(255,255,255,.7)', 1);
  line(59.6, 'rgba(40,46,60,.28)', 0.8);
  for (let i = 0; i < 60; i++) disc(Math.cos((i / 60) * TAU) * 56.6, Math.sin((i / 60) * TAU) * 56.6, 1.15, 'rgba(44,50,64,.5)');
  ctx.save();
  ctx.globalAlpha = design;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '700 9.5px Georgia, "Noto Serif", serif';
  for (const [color, shift] of [['rgba(255,255,255,.75)', 0.7], ['#3f4656', 0]]) { // a light edge makes it look raised
    ctx.save();
    ctx.translate(shift, shift);
    ctx.fillStyle = color;
    for (const letter of LEGEND) { ctx.fillText(letter, 0, -48); ctx.rotate(TAU / LEGEND.length); }
    line(40.5, color, 0.8);
    for (let q = 0; q < 4; q++) {
      ctx.beginPath();
      ctx.moveTo(-2.6, 2.6);
      for (const [x, y] of [[-2.6, -25], [-7.5, -37.5], [7.5, -37.5], [2.6, -25], [2.6, 2.6]]) ctx.lineTo(x, y);
      ctx.fill();
      for (const [x, y] of [[11, -11], [20.5, -11.5], [11.5, -20.5]]) disc(x, y, 3.5, color);
      ctx.rotate(TAU / 4);
    }
    ctx.restore();
  }
  ctx.restore();
}

/** Sizes `canvas` to `px` and draws the coin across it. */
export function paintCoin(canvas, px) {
  const dpr = Math.min(3, devicePixelRatio || 1);
  canvas.width = canvas.height = Math.round(px * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(canvas.width / 2 / 63, 0, 0, canvas.width / 2 / 63, canvas.width / 2, canvas.width / 2);
  drawCoin(ctx);
  return canvas;
}

/**
 * Puts the game in `canvas`. You play on `pad`, a button well clear of the coin so your thumbs never cover it (the
 * coin works too). `onTap(result)` runs after each strike, `onChange(game)` runs when the score, streak or lives change, `onOver(game)` when a
 * round ends. Returns { share(), stop() }. It draws at full speed only during a round, to leave the phone's
 * processor to the miner.
 */
export function mountGame(canvas, { pad = null, onTap = () => {}, onChange = () => {}, onOver = () => {} } = {}) {
  const g = createGame();
  const ctx = canvas.getContext('2d');
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let size = 0, frame = 0, last = 0, drawn = 0, flash = 0, flashColor = C.ember, ring = 0, overAt = -500, sparks = [], plates = {};
  const at = (turns, r) => [Math.cos(turns * TAU - TAU / 4) * r, Math.sin(turns * TAU - TAU / 4) * r];

  function fit() {
    const dpr = Math.min(3, devicePixelRatio || 1);
    size = canvas.clientWidth;
    canvas.width = canvas.height = Math.round(size * dpr);
    ctx.setTransform(canvas.width / 2 / 100, 0, 0, canvas.width / 2 / 100, canvas.width / 2, canvas.width / 2); // draw in -100..100
    plates = {};
    draw(performance.now()); // a new size clears the canvas
  }
  function arc(r, from, to, color, width) {
    ctx.beginPath();
    ctx.arc(0, 0, r, from * TAU - TAU / 4, to * TAU - TAU / 4);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  }
  function dot(x, y, r, color) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fillStyle = color;
    ctx.fill();
  }
  // The coin takes many strokes, so it's drawn once for each look and copied from then on.
  function coin() {
    const design = g.phase === 'ready' ? 1 : 0.14;
    const page = canvas.ownerDocument;
    if (!page) return drawCoin(ctx, design);
    if (!plates[design]) {
      const c = plates[design] = page.createElement('canvas');
      c.width = c.height = Math.max(1, Math.round(canvas.width * 0.64));
      const p = c.getContext('2d');
      p.setTransform(c.width / 128, 0, 0, c.width / 128, c.width / 2, c.width / 2);
      drawCoin(p, design);
    }
    ctx.drawImage(plates[design], -64, -64, 128, 128);
  }
  function text(s, y, px, color, weight = 700) {
    ctx.font = `${weight} ${px}px Inter, "Segoe UI", system-ui, sans-serif`;
    ctx.fillStyle = color;
    ctx.fillText(s, 0, y);
  }
  function draw(now) {
    ctx.clearRect(-100, -100, 200, 200);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineCap = 'butt';
    arc(82, 0, 1, C.track, 12);
    coin();
    if (ring > 0) {
      ctx.globalAlpha = ring;
      arc(64 + (1 - ring) * 12, 0, 1, C.gold, 1.6);
      ctx.globalAlpha = 1;
    }
    if (g.phase !== 'over') {
      ctx.lineCap = 'round';
      const cap = 6 / (82 * TAU); // the rounded ends are inside the arc's real width
      const hot = g.phase === 'play' && Math.abs(wrap(g.at - g.pos)) <= g.half; // the moment to strike
      if (hot) arc(82, g.at - g.half + cap, g.at + g.half - cap, g.gold ? 'rgba(255,209,102,.3)' : 'rgba(255,122,69,.35)', 20);
      arc(82, g.at - g.half + cap, g.at + g.half - cap, hot ? (g.gold ? '#fff0c2' : '#ffb38a') : g.gold ? C.gold : C.ember, 12);
      const [x1, y1] = at(g.pos, 72), [x2, y2] = at(g.pos, 92);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.strokeStyle = C.ink;
      ctx.lineWidth = 3.4;
      ctx.stroke();
    }
    if (g.phase === 'play') {
      text(String(g.score), g.multiplier() > 1 ? -5 : 2, 40, C.dark, 800);
      if (g.multiplier() > 1) text(`×${g.multiplier()}`, 24, 15, C.worn);
    } else if (g.phase === 'over') {
      text(String(g.score), -8, 40, C.dark, 800);
      text('points', 21, 11, C.worn, 600);
    }
    if (flash > 0) {
      ctx.globalAlpha = flash * 0.5;
      arc(82, 0, 1, flashColor, 12);
      ctx.globalAlpha = 1;
    }
    for (const s of sparks) {
      ctx.globalAlpha = Math.max(0, s.life);
      dot(s.x, s.y, 1.5, s.color);
    }
    ctx.globalAlpha = 1;
    drawn = now;
  }
  function burst(color, n) {
    if (calm) return;
    const [x, y] = at(g.pos, 82);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * TAU, v = 25 + Math.random() * 60;
      sparks.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 0.9, color });
    }
  }
  function after(result) {
    if (!result) return;
    flash = result === 'miss' ? 1 : 0;
    flashColor = C.bad;
    if (g.phase === 'over') {
      overAt = performance.now();
      canvas.style.touchAction = '';
      onOver(g);
    }
    onChange(g);
  }
  function tick(now) {
    frame = requestAnimationFrame(tick);
    const dt = Math.min(0.05, (now - last) / 1000);
    const busy = g.phase === 'play' || flash > 0 || ring > 0 || sparks.length > 0;
    if (!busy && now - drawn < 500) return; // nothing moves: hardly any work
    last = now;
    after(g.step(dt));
    flash = Math.max(0, flash - dt * 3);
    ring = Math.max(0, ring - dt * 1.2);
    for (const s of sparks) { s.x += s.vx * dt; s.y += s.vy * dt; s.life -= dt * 2; }
    sparks = sparks.filter((s) => s.life > 0);
    draw(now);
  }
  // A strike counts the moment you touch. A round starts only on a whole tap, so scrolling past the coin doesn't
  // start one; during a round the page doesn't scroll from the coin.
  let struck = false; // this touch was a strike, so the click that ends it is not another tap
  function down(e) {
    if (e.button !== 0) return;
    struck = g.phase === 'play';
    if (struck) press();
  }
  function click() {
    if (!struck) press();
    struck = false;
  }
  function key(e) {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    e.preventDefault();
    if (!e.repeat) press();
  }
  function press() {
    if (g.phase !== 'play') {
      if (performance.now() - overAt < 500) return; // a late tap from the last round doesn't start a new one
      g.start();
      canvas.style.touchAction = 'none';
      last = performance.now();
      onChange(g);
      return;
    }
    const gold = g.gold;
    const result = g.tap();
    if (result !== 'miss') burst(gold ? C.gold : C.ember, result === 'perfect' || gold ? 14 : 6);
    navigator.vibrate?.(result === 'miss' ? 60 : 12);
    after(result);
    onTap(result);
  }
  for (const el of pad ? [canvas, pad] : [canvas]) {
    el.addEventListener('pointerdown', down);
    el.addEventListener('click', click);
    el.addEventListener('keydown', key);
    el.addEventListener('keyup', (e) => { if (e.key === ' ') e.preventDefault(); }); // or a button counts it as a click too
  }
  const watch = new ResizeObserver(fit);
  fit();
  watch.observe(canvas);
  frame = requestAnimationFrame((now) => { last = now; tick(now); });
  return {
    share() { g.share(); ring = calm ? 0 : 1; },
    stop() { cancelAnimationFrame(frame); watch.disconnect(); },
  };
}
