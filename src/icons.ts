// Draws the app icons (a glowing gem with two "quantum" orbits) as PNG files in public/icons/.
// No image libraries: each pixel is computed directly, 4×4 supersampled for smooth edges.
//   npm run icons
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');

type RGBA = [number, number, number, number];
const mix = (a: number[], b: number[], t: number) => a.map((x, i) => x + (b[i] - x) * t);
const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const ORANGE = hex('#ff7a45'), PEACH = hex('#ffb38a'), VIOLET = hex('#8f7dff'), CYAN = hex('#3ee6d4');

/** Colour at point (x, y) in [-0.5, 0.5]², before masking. `k` scales the artwork (maskable icons need margin). */
function shade(x: number, y: number, k: number): number[] {
  const d = Math.hypot(x, y);
  // background: deep night with a warm glow behind the gem
  let c = mix(hex('#161320'), hex('#06070b'), Math.min(1, d / 0.7));
  c = mix(c, ORANGE, Math.max(0, 0.32 - d / k) * 0.9);
  const gx = x / k, gy = y / k;
  const r = 0.29;
  const dia = Math.abs(gx) + Math.abs(gy);
  // soft halo around the gem
  if (dia > r) c = mix(c, ORANGE, Math.max(0, 0.18 - (dia - r)) * 1.4);
  if (dia <= r && dia >= r * 0.42) {
    // conic gradient around the centre: orange → peach → violet → orange
    const t = (Math.atan2(gy, gx) / (2 * Math.PI) + 0.5 + 0.125) % 1;
    const g = t < 1 / 3 ? mix(ORANGE, PEACH, t * 3) : t < 2 / 3 ? mix(PEACH, VIOLET, (t - 1 / 3) * 3) : mix(VIOLET, ORANGE, (t - 2 / 3) * 3);
    c = mix(g, [255, 255, 255], Math.max(0, 0.25 - Math.abs(dia - r * 0.71)) * 0.8); // bevel highlight
  }
  // two tilted orbits (ellipses) for "quantum"
  for (const ang of [Math.PI / 6, -Math.PI / 6]) {
    const ca = Math.cos(ang), sa = Math.sin(ang);
    const u = gx * ca + gy * sa, v = -gx * sa + gy * ca;
    const e = Math.hypot(u / 0.42, v / 0.13);
    const w = Math.abs(e - 1) * 0.13;
    if (w < 0.012) c = mix(c, CYAN, 0.9 * (1 - w / 0.012));
  }
  // electron dots on the orbits
  for (const [ex, ey] of [[0.36, -0.21], [-0.36, -0.21]]) {
    const dd = Math.hypot(gx - ex, gy - ey);
    if (dd < 0.035) c = mix(c, [220, 255, 250], 1 - dd / 0.035);
  }
  return c;
}

function render(size: number, opts: { rounded: boolean; scale: number }): Buffer {
  const S = 4; // supersampling
  const px = Buffer.alloc(size * size * 4);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      let acc = [0, 0, 0, 0];
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
        const x = (i + (sx + 0.5) / S) / size - 0.5, y = (j + (sy + 0.5) / S) / size - 0.5;
        let alpha = 1;
        if (opts.rounded) {
          // rounded square, corner radius 22 %
          const rr = 0.22, qx = Math.max(Math.abs(x) - (0.5 - rr), 0), qy = Math.max(Math.abs(y) - (0.5 - rr), 0);
          alpha = Math.hypot(qx, qy) <= rr ? 1 : 0;
        }
        const c = alpha ? shade(x, y, opts.scale) : [0, 0, 0];
        acc = [acc[0] + c[0] * alpha, acc[1] + c[1] * alpha, acc[2] + c[2] * alpha, acc[3] + alpha];
      }
      const a = acc[3];
      const o = (j * size + i) * 4;
      const p: RGBA = a ? [acc[0] / a, acc[1] / a, acc[2] / a, (a / (S * S)) * 255] : [0, 0, 0, 0];
      for (let q = 0; q < 4; q++) px[o + q] = Math.round(Math.max(0, Math.min(255, p[q])));
    }
  }
  return png(size, px);
}

function png(size: number, rgba: Buffer): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4); // filter byte 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(out, { recursive: true });
const files: [string, number, { rounded: boolean; scale: number }][] = [
  ['icon-192.png', 192, { rounded: true, scale: 1 }],
  ['icon-512.png', 512, { rounded: true, scale: 1 }],
  ['icon-maskable-512.png', 512, { rounded: false, scale: 0.8 }], // Android crops these to a circle/squircle
  ['apple-touch-icon.png', 180, { rounded: false, scale: 0.9 }], // iOS rounds the corners itself
  ['favicon-32.png', 32, { rounded: true, scale: 1 }],
];
for (const [name, size, opts] of files) {
  writeFileSync(join(out, name), render(size, opts));
  console.log(`public/icons/${name}`);
}
