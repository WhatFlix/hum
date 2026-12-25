// Works out a file's fingerprint in the browser, so the file never leaves the device. Written out here because browsers
// only offer their own SHA-256 on https pages and on the PC itself, and a phone or a public node uses plain http.
(() => {
  'use strict';
  const K = new Uint32Array(64), H0 = new Uint32Array(8);
  for (let n = 2, i = 0; i < 64; n++) { // the constants: fractions of the roots of the first 64 primes
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
    if (!prime) continue;
    if (i < 8) H0[i] = (Math.sqrt(n) % 1) * 2 ** 32;
    K[i++] = (Math.cbrt(n) % 1) * 2 ** 32;
  }
  class Sha256 {
    h = H0.slice(); w = new Uint32Array(64); rest = new Uint8Array(64); n = 0; total = 0;
    block(d, p) {
      const { w, h } = this;
      for (let i = 0; i < 16; i++, p += 4) w[i] = (d[p] << 24) | (d[p + 1] << 16) | (d[p + 2] << 8) | d[p + 3];
      for (let i = 16; i < 64; i++) {
        const a = w[i - 15], b = w[i - 2];
        w[i] = (((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)) + w[i - 7] + (((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10)) + w[i - 16];
      }
      let [a, b, c, d2, e, f, g, x] = h;
      for (let i = 0; i < 64; i++) {
        const t = (x + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
        const u = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        x = g; g = f; f = e; e = (d2 + t) | 0; d2 = c; c = b; b = a; a = (t + u) | 0;
      }
      h[0] += a; h[1] += b; h[2] += c; h[3] += d2; h[4] += e; h[5] += f; h[6] += g; h[7] += x;
    }
    add(d) {
      this.total += d.length;
      let p = 0;
      if (this.n) {
        const take = Math.min(64 - this.n, d.length);
        this.rest.set(d.subarray(0, take), this.n);
        this.n += take; p = take;
        if (this.n < 64) return this;
        this.block(this.rest, 0); this.n = 0;
      }
      for (; p + 64 <= d.length; p += 64) this.block(d, p);
      this.rest.set(d.subarray(p)); this.n = d.length - p;
      return this;
    }
    hex() {
      const bits = this.total * 8, pad = new Uint8Array((this.n < 56 ? 64 : 128) - this.n);
      pad[0] = 0x80;
      const v = new DataView(pad.buffer);
      v.setUint32(pad.length - 8, Math.floor(bits / 2 ** 32)); v.setUint32(pad.length - 4, bits >>> 0);
      this.add(pad);
      return [...this.h].map((x) => x.toString(16).padStart(8, '0')).join('');
    }
  }
  const ofText = (s) => new Sha256().add(new TextEncoder().encode(s)).hex();
  const clean = (s) => s.replace(/\r\n?/g, '\n').trim().normalize('NFC');
  window.Seal = {
    Sha256,
    /** Fingerprint of a file, read a piece at a time so that a film doesn't have to fit in memory. */
    async ofFile(file, progress = () => {}) {
      const h = new Sha256(), step = 4 << 20;
      for (let at = 0; at < file.size; at += step) {
        h.add(new Uint8Array(await file.slice(at, at + step).arrayBuffer()));
        progress(Math.min(1, (at + step) / file.size));
      }
      return h.hex();
    },
    ofText: (s) => ofText(clean(s)),
    clean,
    mark: (sha256, secret) => ofText(`groat-seal-1:${secret}:${sha256}`),
    parse(raw) {
      const m = /(?:^|[^0-9a-f])([0-9a-f]{64})\.([0-9a-f]{32})(?![0-9a-f])/i.exec(raw);
      return m && { txid: m[1].toLowerCase(), secret: m[2].toLowerCase() };
    },
  };
})();
