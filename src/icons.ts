// Draws the app icons (the Groat mark: a diamond cut into a G) as PNG files in public/icons/ and public/pocket/.
// No image libraries: each pixel is computed directly, 4×4 supersampled for smooth edges.
//   npm run icons
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');

type RGBA = [number, number, number, number];
const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const NIGHT = hex('#12141d'), EMBER = hex('#ff7a45');

/** The mark's corners, 42 units from the centre to each point. The SVG in the page headers is the same shape. */
const MARK = [[42, 0], [0, 42], [-42, 0], [0, -42], [20, -22], [11.16, -13.16], [0, -24.3], [-24.3, 0], [0, 24.3], [12.3, 12], [3, 12], [3, 0]];

/** Whether (x, y) is inside the mark: a line from it crosses the outline an odd number of times. */
function inMark(x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = MARK.length - 1; i < MARK.length; j = i++) {
    const [ax, ay] = MARK[i], [bx, by] = MARK[j];
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

/** Colour at point (x, y) in [-0.5, 0.5]². `reach` is how far the mark's points are from the centre. */
const shade = (x: number, y: number, reach: number) => (inMark((x / reach) * 42, (y / reach) * 42) ? EMBER : NIGHT);

function render(size: number, opts: { rounded: boolean; reach: number }): Buffer {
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
        const c = alpha ? shade(x, y, opts.reach) : [0, 0, 0];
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
const files: [string, number, { rounded: boolean; reach: number }][] = [
  ['icons/icon-192.png', 192, { rounded: true, reach: 0.37 }],
  ['icons/icon-512.png', 512, { rounded: true, reach: 0.37 }],
  ['icons/icon-maskable-512.png', 512, { rounded: false, reach: 0.32 }], // Android crops these to a circle/squircle
  ['icons/apple-touch-icon.png', 180, { rounded: false, reach: 0.35 }], // iOS rounds the corners itself
  ['icons/favicon-32.png', 32, { rounded: true, reach: 0.44 }],
  ['pocket/icon-192.png', 192, { rounded: true, reach: 0.37 }],
  ['pocket/icon-512.png', 512, { rounded: true, reach: 0.37 }],
];
for (const [name, size, opts] of files) {
  writeFileSync(join(out, '..', name), render(size, opts));
  console.log(`public/${name}`);
}
