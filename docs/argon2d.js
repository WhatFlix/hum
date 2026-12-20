// Argon2d (RFC 9106, version 0x13, one lane) and BLAKE2b (RFC 7693) in plain JavaScript, for phone mining.
//
// The miner normally runs the memory-filling core in hash-wasm's WebAssembly engine and uses this file for
// the quick BLAKE2b steps around it. The full Argon2d here is the fallback for browsers without WebAssembly
// (about 15x slower). 64-bit words are kept as pairs of 32-bit numbers (low, high) in Uint32Arrays.
// Checked against Node's own argon2 (crypto.argon2Sync) on random inputs: see the Groat README.
// Classic script: defines self.groatArgon2d(password, salt, memoryKiB, passes, tagLength) -> Uint8Array.
(function () {
  'use strict';

  // ---- BLAKE2b -----------------------------------------------------------------------------------------
  const IV = new Uint32Array([
    0xf3bcc908, 0x6a09e667, 0x84caa73b, 0xbb67ae85, 0xfe94f82b, 0x3c6ef372, 0x5f1d36f1, 0xa54ff53a,
    0xade682d1, 0x510e527f, 0x2b3e6c1f, 0x9b05688c, 0xfb41bd6b, 0x1f83d9ab, 0x137e2179, 0x5be0cd19,
  ]);
  const SIGMA = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
    11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4,
    7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8,
    9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13,
    2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9,
    12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11,
    13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10,
    6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5,
    10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0,
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
  ];
  const bv = new Uint32Array(32); // working vector: 16 words
  const bm = new Uint32Array(32); // message block: 16 words

  // v[a] += v[b] + m[x] (64-bit, indices are word numbers)
  function add3(a, b, mx) {
    let lo = bv[2 * a] + bv[2 * b];
    let hi = bv[2 * a + 1] + bv[2 * b + 1] + (lo > 0xffffffff ? 1 : 0);
    lo >>>= 0;
    const lo2 = lo + bm[2 * mx];
    hi = hi + bm[2 * mx + 1] + (lo2 > 0xffffffff ? 1 : 0);
    bv[2 * a] = lo2;
    bv[2 * a + 1] = hi;
  }
  function add2(a, b) {
    const lo = bv[2 * a] + bv[2 * b];
    bv[2 * a + 1] = bv[2 * a + 1] + bv[2 * b + 1] + (lo > 0xffffffff ? 1 : 0);
    bv[2 * a] = lo;
  }
  // v[d] = rotr64(v[d] ^ v[a], n)
  function xorRot(d, a, n) {
    const lo = bv[2 * d] ^ bv[2 * a], hi = bv[2 * d + 1] ^ bv[2 * a + 1];
    if (n === 32) { bv[2 * d] = hi; bv[2 * d + 1] = lo; }
    else if (n < 32) { bv[2 * d] = (lo >>> n) | (hi << (32 - n)); bv[2 * d + 1] = (hi >>> n) | (lo << (32 - n)); }
    else { const k = n - 32; bv[2 * d] = (hi >>> k) | (lo << (32 - k)); bv[2 * d + 1] = (lo >>> k) | (hi << (32 - k)); }
  }
  function bG(a, b, c, d, x, y) {
    add3(a, b, x); xorRot(d, a, 32); add2(c, d); xorRot(b, c, 24);
    add3(a, b, y); xorRot(d, a, 16); add2(c, d); xorRot(b, c, 63);
  }
  function compress(h, block, off, tLo, tHi, last) {
    for (let i = 0; i < 16; i++) { bv[i] = h[i]; bv[i + 16] = IV[i]; }
    bv[24] ^= tLo; bv[25] ^= tHi; // t is at most 2^53 here
    if (last) { bv[28] = ~bv[28]; bv[29] = ~bv[29]; }
    for (let i = 0; i < 32; i++) bm[i] = block[off + 4 * i] | (block[off + 4 * i + 1] << 8) | (block[off + 4 * i + 2] << 16) | (block[off + 4 * i + 3] << 24);
    for (let r = 0; r < 12; r++) {
      const s = r * 16;
      bG(0, 4, 8, 12, SIGMA[s], SIGMA[s + 1]);
      bG(1, 5, 9, 13, SIGMA[s + 2], SIGMA[s + 3]);
      bG(2, 6, 10, 14, SIGMA[s + 4], SIGMA[s + 5]);
      bG(3, 7, 11, 15, SIGMA[s + 6], SIGMA[s + 7]);
      bG(0, 5, 10, 15, SIGMA[s + 8], SIGMA[s + 9]);
      bG(1, 6, 11, 12, SIGMA[s + 10], SIGMA[s + 11]);
      bG(2, 7, 8, 13, SIGMA[s + 12], SIGMA[s + 13]);
      bG(3, 4, 9, 14, SIGMA[s + 14], SIGMA[s + 15]);
    }
    for (let i = 0; i < 16; i++) h[i] ^= bv[i] ^ bv[i + 16];
  }
  const bh = new Uint32Array(16);
  const pad = new Uint8Array(128);
  /** BLAKE2b with an `outLen`-byte result (1-64), no key. */
  function blake2b(input, outLen) {
    bh.set(IV);
    bh[0] ^= 0x01010000 ^ outLen;
    const n = input.length;
    let off = 0;
    while (n - off > 128) {
      compress(bh, input, off, off + 128, 0, false);
      off += 128;
    }
    pad.fill(0);
    pad.set(input.subarray(off));
    compress(bh, pad, 0, n >>> 0, Math.floor(n / 4294967296), true);
    const out = new Uint8Array(outLen);
    for (let i = 0; i < outLen; i++) out[i] = bh[i >> 2] >>> (8 * (i & 3));
    return out;
  }

  // ---- Argon2d ---------------------------------------------------------------------------------------------
  const le32 = (n) => new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]);
  function concat(parts) {
    const out = new Uint8Array(parts.reduce((t, p) => t + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
  /** H' (RFC 9106 section 3.3): a hash of any length from BLAKE2b. */
  function hPrime(x, T) {
    const input = concat([le32(T), x]);
    if (T <= 64) return blake2b(input, T);
    const out = new Uint8Array(T);
    let v = blake2b(input, 64);
    out.set(v.subarray(0, 32), 0);
    const r = Math.ceil(T / 32) - 2;
    let o = 32;
    for (let i = 2; i <= r; i++) { v = blake2b(v, 64); out.set(v.subarray(0, 32), o); o += 32; }
    out.set(blake2b(v, T - 32 * r), o);
    return out;
  }

  // The permutation P works on 16 64-bit words (32 uint32s) picked from the block by an index list.
  const R = new Uint32Array(256); // R = X ^ Y, then permuted
  const Z = new Uint32Array(256); // copy of R before the permutation
  // fBlaMka: x + y + 2 * lo32(x) * lo32(y), all 64-bit; writes R[i], R[i+1] (i is a uint32 index)
  function mixAdd(i, j) {
    const xl = R[i], yl = R[j];
    const a0 = xl & 0xffff, a1 = xl >>> 16, b0 = yl & 0xffff, b1 = yl >>> 16;
    const mid = a0 * b1 + a1 * b0;
    const lowFull = a0 * b0 + (mid % 65536) * 65536;
    let pl = lowFull >>> 0;
    let ph = a1 * b1 + Math.floor(mid / 65536) + Math.floor(lowFull / 4294967296);
    ph = ((ph << 1) | (pl >>> 31)) >>> 0; // times two
    pl = (pl << 1) >>> 0;
    let lo = xl + yl;
    let hi = R[i + 1] + R[j + 1] + (lo > 0xffffffff ? 1 : 0);
    lo >>>= 0;
    const lo2 = lo + pl;
    R[i] = lo2;
    R[i + 1] = hi + ph + (lo2 > 0xffffffff ? 1 : 0);
  }
  function rot(d, a, n) { // R[d] = rotr64(R[d] ^ R[a], n), uint32 indices
    const lo = R[d] ^ R[a], hi = R[d + 1] ^ R[a + 1];
    if (n === 32) { R[d] = hi; R[d + 1] = lo; }
    else if (n === 63) { R[d] = (lo << 1) | (hi >>> 31); R[d + 1] = (hi << 1) | (lo >>> 31); }
    else { R[d] = (lo >>> n) | (hi << (32 - n)); R[d + 1] = (hi >>> n) | (lo << (32 - n)); }
  }
  function gB(a, b, c, d) {
    mixAdd(a, b); rot(d, a, 32); mixAdd(c, d); rot(b, c, 24);
    mixAdd(a, b); rot(d, a, 16); mixAdd(c, d); rot(b, c, 63);
  }
  function roundP(w) { // w: 16 uint32 indices of the 64-bit words, in order v0..v15
    gB(w[0], w[4], w[8], w[12]); gB(w[1], w[5], w[9], w[13]); gB(w[2], w[6], w[10], w[14]); gB(w[3], w[7], w[11], w[15]);
    gB(w[0], w[5], w[10], w[15]); gB(w[1], w[6], w[11], w[12]); gB(w[2], w[7], w[8], w[13]); gB(w[3], w[4], w[9], w[14]);
  }
  const ROWS = [], COLS = [];
  for (let i = 0; i < 8; i++) {
    ROWS.push(Array.from({ length: 16 }, (_, k) => 2 * (16 * i + k)));
    COLS.push(Array.from({ length: 16 }, (_, k) => 2 * (2 * i + (k & 1) + 16 * (k >> 1))));
  }
  /** mem[dst] = G(mem[prev], mem[ref]) for the first pass (block offsets in uint32s). */
  function fill(mem, prev, ref, dst) {
    for (let i = 0; i < 256; i++) { R[i] = mem[prev + i] ^ mem[ref + i]; }
    Z.set(R);
    for (let i = 0; i < 8; i++) roundP(ROWS[i]);
    for (let i = 0; i < 8; i++) roundP(COLS[i]);
    for (let i = 0; i < 256; i++) mem[dst + i] = Z[i] ^ R[i];
  }

  let memory = null;
  function argon2d(password, salt, memoryKiB, passes, tagLength) {
    if (passes !== 1) throw new Error('only 1 pass is supported');
    const enc = new TextEncoder();
    const pwd = typeof password === 'string' ? enc.encode(password) : password;
    const slt = typeof salt === 'string' ? enc.encode(salt) : salt;
    const blocks = Math.max(8, 4 * Math.floor(memoryKiB / 4));
    const segment = blocks / 4;
    if (!memory || memory.length !== blocks * 256) memory = new Uint32Array(blocks * 256);
    const mem = memory;
    const h0 = blake2b(concat([le32(1), le32(tagLength), le32(memoryKiB), le32(passes), le32(0x13), le32(0),
      le32(pwd.length), pwd, le32(slt.length), slt, le32(0), le32(0)]), 64);
    for (let j = 0; j < 2; j++) {
      const b = hPrime(concat([h0, le32(j), le32(0)]), 1024);
      for (let i = 0; i < 256; i++) mem[j * 256 + i] = b[4 * i] | (b[4 * i + 1] << 8) | (b[4 * i + 2] << 16) | (b[4 * i + 3] << 24);
    }
    for (let j = 2; j < blocks; j++) {
      const prev = (j - 1) * 256;
      const J1 = mem[prev];
      // Reference: blocks 0..j-2 (all but the previous one), chosen from J1 (RFC 9106 section 3.4.1.1).
      const W = j - 1;
      const a = J1 >>> 16, b = J1 & 0xffff;
      const x = a * a + Math.floor((2 * a * b * 65536 + b * b) / 4294967296);
      const y = Math.floor((W * x) / 4294967296);
      const ref = W - 1 - y;
      fill(mem, prev, ref * 256, j * 256);
    }
    void segment;
    const last = new Uint8Array(1024);
    const base = (blocks - 1) * 256;
    for (let i = 0; i < 256; i++) {
      const w = mem[base + i];
      last[4 * i] = w; last[4 * i + 1] = w >>> 8; last[4 * i + 2] = w >>> 16; last[4 * i + 3] = w >>> 24;
    }
    return hPrime(last, tagLength);
  }

  self.groatArgon2d = argon2d;
  self.groatBlake2b = blake2b;
  self.groatArgon2Parts = { blake2b, hPrime, concat, le32 };
})();
