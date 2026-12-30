// Draws QR codes on the phone itself (ISO 18004, byte mode, error correction level M). A code that asks people to
// pay you says who gets the money, so the picture must never come from the node.

// Per version 1 to 40, at level M: correction bytes in each block, and how many blocks.
const EC = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28];
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = EXP[i + 255] = x; LOG[x] = i; x = x << 1 ^ (x & 128 ? 0x11d : 0); }
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

/** The squares left for data once the fixed patterns are drawn, in bits. */
function room(v) {
  let n = (16 * v + 128) * v + 64;
  if (v >= 2) { const a = Math.floor(v / 7) + 2; n -= (25 * a - 10) * a - 55; if (v >= 7) n -= 36; }
  return n;
}
function correction(data, len) {
  let gen = [1];
  for (let i = 0; i < len; i++) {
    const next = [...gen, 0];
    for (let j = 0; j < gen.length; j++) next[j + 1] ^= mul(gen[j], EXP[i]);
    gen = next;
  }
  const rem = new Uint8Array(len);
  for (const b of data) {
    const f = b ^ rem[0];
    rem.copyWithin(0, 1);
    rem[len - 1] = 0;
    for (let i = 0; i < len; i++) rem[i] ^= mul(gen[i + 1], f);
  }
  return rem;
}
function codewords(bytes) {
  let v = 1, cap = 0;
  for (; ; v++) {
    if (v > 40) throw new Error('too long for a QR code');
    cap = (room(v) >> 3) - EC[v - 1] * BLOCKS[v - 1];
    if (4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= cap * 8) break;
  }
  const bits = [];
  const put = (n, len) => { for (let i = len - 1; i >= 0; i--) bits.push(n >> i & 1); };
  put(4, 4);
  put(bytes.length, v < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, cap * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; data.length < cap; pad ^= 0xec ^ 0x11) data.push(pad);
  const n = BLOCKS[v - 1], small = Math.floor(cap / n), long = cap % n, blocks = [];
  for (let i = 0, at = 0; i < n; i++) { const len = small + (i >= n - long ? 1 : 0); blocks.push(data.slice(at, at += len)); }
  const ec = blocks.map((b) => correction(b, EC[v - 1])), out = [];
  for (let i = 0; i <= small; i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < EC[v - 1]; i++) for (const e of ec) out.push(e[i]);
  return { v, out };
}
const MASKS = [(x, y) => (x + y) % 2, (_x, y) => y % 2, (x) => x % 3, (x, y) => (x + y) % 3, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
  (x, y) => x * y % 2 + x * y % 3, (x, y) => (x * y % 2 + x * y % 3) % 2, (x, y) => ((x + y) % 2 + x * y % 3) % 2];

/** The code as rows of true (dark) and false. `mask` 0 to 7 picks a pattern; left out, the easiest one to scan is used. */
export function qrRows(text, mask) {
  const { v, out } = codewords(new TextEncoder().encode(text));
  const n = v * 4 + 17;
  const base = Array.from({ length: n }, () => Array(n).fill(false)), fixed = Array.from({ length: n }, () => Array(n).fill(false));
  const set = (g, x, y, on) => { if (x < 0 || y < 0 || x >= n || y >= n) return; g[y][x] = !!on; fixed[y][x] = true; };
  for (let i = 0; i < n; i++) { set(base, 6, i, i % 2 === 0); set(base, i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]]) for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) { const d = Math.max(Math.abs(dx), Math.abs(dy)); set(base, cx + dx, cy + dy, d !== 2 && d !== 4); }
  if (v > 1) {
    const count = Math.floor(v / 7) + 2, gap = v === 32 ? 26 : Math.ceil((v * 4 + 4) / (count * 2 - 2)) * 2;
    const at = [6];
    for (let p = n - 7; at.length < count; p -= gap) at.splice(1, 0, p);
    at.forEach((cy, i) => at.forEach((cx, j) => {
      if ((!i && !j) || (!i && j === count - 1) || (i === count - 1 && !j)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(base, cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }));
  }
  if (v >= 7) {
    let r = v;
    for (let i = 0; i < 12; i++) r = r << 1 ^ (r >> 11) * 0x1f25;
    const bits = v << 12 | r;
    for (let i = 0; i < 18; i++) { const a = n - 11 + i % 3, b = Math.floor(i / 3); set(base, a, b, bits >> i & 1); set(base, b, a, bits >> i & 1); }
  }
  const format = (g, m) => { // level M is 0
    let r = m;
    for (let i = 0; i < 10; i++) r = r << 1 ^ (r >> 9) * 0x537;
    const bits = (m << 10 | r) ^ 0x5412, bit = (i) => bits >> i & 1;
    for (let i = 0; i < 6; i++) set(g, 8, i, bit(i));
    set(g, 8, 7, bit(6)); set(g, 8, 8, bit(7)); set(g, 7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(g, 14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(g, n - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(g, 8, n - 15 + i, bit(i));
    set(g, 8, n - 8, true);
  };
  format(base, 0); // keeps its squares free of data
  let i = 0;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let k = 0; k < n; k++) for (let j = 0; j < 2; j++) {
      const x = right - j, y = (right + 1) & 2 ? k : n - 1 - k;
      if (!fixed[y][x] && i < out.length * 8) { base[y][x] = !!(out[i >> 3] >> (7 - (i & 7)) & 1); i++; }
    }
  }
  const data = fixed.map((r) => r.map((f) => !f));
  const drawn = (m) => { const g = base.map((r, y) => r.map((on, x) => (data[y][x] && !MASKS[m](x, y) ? !on : on))); format(g, m); return g; };
  if (mask !== undefined) return drawn(mask);
  let best = null, least = Infinity;
  for (let m = 0; m < 8; m++) { const g = drawn(m), p = penalty(g); if (p < least) { least = p; best = g; } }
  return best;
}
function penalty(g) {
  const n = g.length;
  let p = 0, dark = 0;
  for (const rows of [g, g.map((_r, x) => g.map((r) => r[x]))]) for (const r of rows) {
    const s = r.map((on) => (on ? '1' : '0')).join('');
    for (const run of s.match(/1{5,}|0{5,}/g) ?? []) p += run.length - 2;
    p += 40 * ((s.match(/(?=10111010000)/g)?.length ?? 0) + (s.match(/(?=00001011101)/g)?.length ?? 0));
  }
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    dark += g[y][x];
    if (x && y && g[y][x] === g[y][x - 1] && g[y][x] === g[y - 1][x] && g[y][x] === g[y - 1][x - 1]) p += 3;
  }
  return p + 10 * Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n));
}
/** The code as a picture, with the clear edge scanners need. */
export function qrSvg(text) {
  const g = qrRows(text), n = g.length + 8;
  const path = g.flatMap((r, y) => r.map((on, x) => (on ? `M${x + 4} ${y + 4}h1v1h-1z` : ''))).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}
