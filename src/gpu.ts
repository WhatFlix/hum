// Groat's proof of work (Argon2d, 2 MiB, 1 pass, 1 lane) on the graphics card, through WebGPU.
//
// One workgroup of 32 threads computes one guess. The 2 MiB of Argon2 memory for each guess lives in
// one big GPU buffer; the 1 KiB block being mixed lives in fast workgroup memory. Each thread owns the
// same 4 of the 128 64-bit words in every block, so reads from the big buffer are coalesced and a thread
// only ever reads back words it wrote itself. Blake2b (the start and the end of Argon2) runs on 1-2 threads.
//
// The miner always re-checks a GPU result with the node's own CPU code before submitting it, and
// `npm run selftest -- --gpu` compares GPU and CPU hashes directly.
import { execFileSync } from 'node:child_process';
import { powHashBytes } from './block.ts';
import { POW } from './config.ts';

const WORDS_PER_BLOCK = 128; // 64-bit words in a 1 KiB Argon2 block

const SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];

/** Blake2b's 12 rounds, unrolled with constant indices so the 16 working words stay in registers. */
function blake2bRounds(): string {
  const lines: string[] = [];
  const quads = [[0, 4, 8, 12], [1, 5, 9, 13], [2, 6, 10, 14], [3, 7, 11, 15], [0, 5, 10, 15], [1, 6, 11, 12], [2, 7, 8, 13], [3, 4, 9, 14]];
  for (let r = 0; r < 12; r++) {
    const s = SIGMA[r % 10];
    quads.forEach(([a, b, c, d], g) => {
      lines.push(`  { let q = gb(v[${a}], v[${b}], v[${c}], v[${d}], m[${s[2 * g]}], m[${s[2 * g + 1]}]); v[${a}] = q[0]; v[${b}] = q[1]; v[${c}] = q[2]; v[${d}] = q[3]; }`);
    });
  }
  return lines.join('\n');
}

/** The mining program for a given memory size (Groat uses POW.memoryKiB; other sizes are for experiments). */
function shader(BLOCKS: number): string { return /* wgsl */ `
struct Params {
  hdr: array<vec4<u32>, 5>,   // the 80-byte block header as little-endian u32 words (nonce filled in per guess)
  tgt: array<vec4<u32>, 2>,   // target as 8 big-endian u32 words
  salt: vec4<u32>,
  base: vec4<u32>,            // x = first nonce of this batch
};

@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read_write> mem: array<vec2<u32>>;
@group(0) @binding(2) var<storage, read_write> hits: array<atomic<u32>>;   // [0] = count, then nonces
@group(0) @binding(3) var<storage, read_write> tags: array<u32>;           // 8 words per guess (self-test)

var<workgroup> st: array<vec2<u32>, 128>;
var<workgroup> jw: u32;

const IV = array<vec2<u32>, 8>(
  vec2<u32>(0xf3bcc908u, 0x6a09e667u), vec2<u32>(0x84caa73bu, 0xbb67ae85u),
  vec2<u32>(0xfe94f82bu, 0x3c6ef372u), vec2<u32>(0x5f1d36f1u, 0xa54ff53au),
  vec2<u32>(0xade682d1u, 0x510e527fu), vec2<u32>(0x2b3e6c1fu, 0x9b05688cu),
  vec2<u32>(0xfb41bd6bu, 0x1f83d9abu), vec2<u32>(0x137e2179u, 0x5be0cd19u));

fn add(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
  let lo = a.x + b.x;
  return vec2<u32>(lo, a.y + b.y + select(0u, 1u, lo < a.x));
}
fn rotr32(a: vec2<u32>) -> vec2<u32> { return a.yx; }
fn rotr24(a: vec2<u32>) -> vec2<u32> { return vec2<u32>((a.x >> 24u) | (a.y << 8u), (a.y >> 24u) | (a.x << 8u)); }
fn rotr16(a: vec2<u32>) -> vec2<u32> { return vec2<u32>((a.x >> 16u) | (a.y << 16u), (a.y >> 16u) | (a.x << 16u)); }
fn rotr63(a: vec2<u32>) -> vec2<u32> { return vec2<u32>((a.x << 1u) | (a.y >> 31u), (a.y << 1u) | (a.x >> 31u)); }

/** Full 64-bit product of two 32-bit numbers, as (lo, hi). */
fn mul32(a: u32, b: u32) -> vec2<u32> {
  let a0 = a & 0xffffu; let a1 = a >> 16u; let b0 = b & 0xffffu; let b1 = b >> 16u;
  let p00 = a0 * b0; let p01 = a0 * b1; let p10 = a1 * b0; let p11 = a1 * b1;
  let mid = p01 + p10;
  let midc = select(0u, 0x10000u, mid < p01);
  let lo = p00 + (mid << 16u);
  return vec2<u32>(lo, p11 + (mid >> 16u) + midc + select(0u, 1u, lo < p00));
}
fn mulhi(a: u32, b: u32) -> u32 { return mul32(a, b).y; }

/** Argon2's BlaMka: x + y + 2 * lo32(x) * lo32(y). */
fn bla(x: vec2<u32>, y: vec2<u32>) -> vec2<u32> {
  let m = mul32(x.x, y.x);
  return add(add(x, y), vec2<u32>(m.x << 1u, (m.y << 1u) | (m.x >> 31u)));
}

/** Blake2b's G. */
fn gb(a0: vec2<u32>, b0: vec2<u32>, c0: vec2<u32>, d0: vec2<u32>, x: vec2<u32>, y: vec2<u32>) -> array<vec2<u32>, 4> {
  var a = add(add(a0, b0), x); var d = rotr32(d0 ^ a); var c = add(c0, d); var b = rotr24(b0 ^ c);
  a = add(add(a, b), y); d = rotr16(d ^ a); c = add(c, d); b = rotr63(b ^ c);
  return array<vec2<u32>, 4>(a, b, c, d);
}

fn compress(h: ptr<function, array<vec2<u32>, 8>>, m: ptr<function, array<vec2<u32>, 16>>, t: u32, last: bool) {
  var v: array<vec2<u32>, 16>;
  for (var i = 0u; i < 8u; i++) { v[i] = (*h)[i]; v[i + 8u] = IV[i]; }
  v[12] = v[12] ^ vec2<u32>(t, 0u);
  if (last) { v[14] = ~v[14]; }
${blake2bRounds().replaceAll('m[', '(*m)[')}
  for (var i = 0u; i < 8u; i++) { (*h)[i] = (*h)[i] ^ v[i] ^ v[i + 8u]; }
}

fn initH(outlen: u32) -> array<vec2<u32>, 8> {
  var h = IV;
  h[0] = h[0] ^ vec2<u32>(0x01010000u | outlen, 0u);
  return h;
}

fn hdrWord(i: u32, nonce: u32) -> u32 {
  if (i == 19u) { // header bytes 76..79 hold the nonce, big-endian
    return ((nonce & 0xffu) << 24u) | ((nonce & 0xff00u) << 8u) | ((nonce >> 8u) & 0xff00u) | (nonce >> 24u);
  }
  return P.hdr[i / 4u][i % 4u];
}

/** Argon2 H0 = Blake2b-512(p, T, m, t, v, y, |P|, P, |S|, S, |K|, |X|): 34 u32 words in two blocks. */
fn h0(nonce: u32) -> array<vec2<u32>, 8> {
  var w: array<u32, 34>;
  w[0] = 1u; w[1] = 32u; w[2] = ${BLOCKS}u; w[3] = ${POW.passes}u; w[4] = 0x13u; w[5] = 0u; w[6] = 80u;
  for (var i = 0u; i < 20u; i++) { w[7u + i] = hdrWord(i, nonce); }
  w[27] = 16u;
  w[28] = P.salt.x; w[29] = P.salt.y; w[30] = P.salt.z; w[31] = P.salt.w;
  w[32] = 0u; w[33] = 0u;
  var h = initH(64u);
  var m: array<vec2<u32>, 16>;
  for (var i = 0u; i < 16u; i++) { m[i] = vec2<u32>(w[2u * i], w[2u * i + 1u]); }
  compress(&h, &m, 128u, false);
  for (var i = 0u; i < 16u; i++) { m[i] = vec2<u32>(0u); }
  m[0] = vec2<u32>(w[32], w[33]);
  compress(&h, &m, 136u, true);
  return h;
}

/** Argon2's first blocks: B[lane 0][i] = H'_1024(H0 || LE32(i) || LE32(0)), written to this guess's memory. */
fn firstBlock(base: u32, i: u32, hz: array<vec2<u32>, 8>) {
  var h = initH(64u);
  var m: array<vec2<u32>, 16>;
  // LE32(1024) || H0 || LE32(i) || LE32(0): 76 bytes
  m[0] = vec2<u32>(1024u, hz[0].x);
  for (var k = 1u; k < 8u; k++) { m[k] = vec2<u32>(hz[k - 1u].y, hz[k].x); }
  m[8] = vec2<u32>(hz[7].y, i);
  m[9] = vec2<u32>(0u, 0u);
  compress(&h, &m, 76u, true);
  let out = base + i * ${WORDS_PER_BLOCK}u;
  for (var r = 0u; r < 30u; r++) {
    for (var k = 0u; k < 4u; k++) { mem[out + r * 4u + k] = h[k]; }
    for (var k = 0u; k < 8u; k++) { m[k] = h[k]; m[k + 8u] = vec2<u32>(0u); }
    h = initH(64u);
    compress(&h, &m, 64u, true);
  }
  for (var k = 0u; k < 8u; k++) { mem[out + 120u + k] = h[k]; }
}

/** u32 word n of LE32(32) || final block (in st). */
fn tagWord(n: u32) -> u32 {
  if (n == 0u) { return 32u; }
  let q = n - 1u;
  if (q >= 256u) { return 0u; }
  let w = st[q / 2u];
  return select(w.y, w.x, (q & 1u) == 0u);
}

fn bswap(x: u32) -> u32 {
  return ((x & 0xffu) << 24u) | ((x & 0xff00u) << 8u) | ((x >> 8u) & 0xff00u) | (x >> 24u);
}

fn gIdx(row: bool, g: u32, k: u32) -> u32 {
  if (row) { return 16u * g + k; }
  return 2u * g + (k & 1u) + 16u * (k >> 1u);
}

fn gStep(row: bool, g: u32, k0: u32, k1: u32, k2: u32, k3: u32) {
  let ia = gIdx(row, g, k0); let ib = gIdx(row, g, k1); let ic = gIdx(row, g, k2); let id = gIdx(row, g, k3);
  var a = st[ia]; var b = st[ib]; var c = st[ic]; var d = st[id];
  a = bla(a, b); d = rotr32(d ^ a); c = bla(c, d); b = rotr24(b ^ c);
  a = bla(a, b); d = rotr16(d ^ a); c = bla(c, d); b = rotr63(b ^ c);
  st[ia] = a; st[ib] = b; st[ic] = c; st[id] = d;
}

@compute @workgroup_size(32)
fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) t: u32) {
  let guess = wid.x;
  let nonce = P.base.x + guess;
  let base = guess * ${BLOCKS * WORDS_PER_BLOCK}u;

  if (t < 2u) { firstBlock(base, t, h0(nonce)); }
  storageBarrier();
  workgroupBarrier();

  var prev: array<vec2<u32>, 4>;
  var r: array<vec2<u32>, 4>;
  for (var k = 0u; k < 4u; k++) { prev[k] = mem[base + ${WORDS_PER_BLOCK}u + t + 32u * k]; }
  if (t == 0u) { jw = prev[0].x; }
  workgroupBarrier();

  let g = t / 4u;
  let j = t % 4u;
  for (var i = 2u; i < ${BLOCKS}u; i++) {
    // Argon2d, pass 0, one lane: the reference block is picked from blocks 0..i-2 by the previous block's first word.
    let j1 = jw;
    let area = i - 1u;
    let refi = area - 1u - mulhi(area, mulhi(j1, j1));
    let rb = base + refi * ${WORDS_PER_BLOCK}u;
    for (var k = 0u; k < 4u; k++) {
      let x = mem[rb + t + 32u * k] ^ prev[k];
      r[k] = x;
      st[t + 32u * k] = x;
    }
    workgroupBarrier();
    gStep(true, g, j, j + 4u, j + 8u, j + 12u);
    workgroupBarrier();
    gStep(true, g, j, 4u + ((j + 1u) % 4u), 8u + ((j + 2u) % 4u), 12u + ((j + 3u) % 4u));
    workgroupBarrier();
    gStep(false, g, j, j + 4u, j + 8u, j + 12u);
    workgroupBarrier();
    gStep(false, g, j, 4u + ((j + 1u) % 4u), 8u + ((j + 2u) % 4u), 12u + ((j + 3u) % 4u));
    workgroupBarrier();
    let ob = base + i * ${WORDS_PER_BLOCK}u;
    for (var k = 0u; k < 4u; k++) {
      let x = st[t + 32u * k] ^ r[k];
      prev[k] = x;
      mem[ob + t + 32u * k] = x;
    }
    if (t == 0u) { jw = prev[0].x; }
    workgroupBarrier();
  }

  // The last block goes back into st for the final hash.
  for (var k = 0u; k < 4u; k++) { st[t + 32u * k] = prev[k]; }
  workgroupBarrier();
  if (t == 0u) {
    // Tag = Blake2b-256(LE32(32) || last block): 1028 bytes, 9 Blake2b blocks.
    var h = initH(32u);
    var m: array<vec2<u32>, 16>;
    for (var b = 0u; b < 9u; b++) {
      for (var k = 0u; k < 16u; k++) { m[k] = vec2<u32>(tagWord(b * 32u + 2u * k), tagWord(b * 32u + 2u * k + 1u)); }
      compress(&h, &m, select((b + 1u) * 128u, 1028u, b == 8u), b == 8u);
    }
    var tag: array<u32, 8>;
    for (var k = 0u; k < 4u; k++) { tag[2u * k] = h[k].x; tag[2u * k + 1u] = h[k].y; }
    for (var k = 0u; k < 8u; k++) { tags[guess * 8u + k] = tag[k]; }
    // Hash <= target, both read as big-endian 256-bit numbers.
    var le = true;
    for (var k = 0u; k < 8u; k++) {
      let hv = bswap(tag[k]);
      let tv = P.tgt[k / 4u][k % 4u];
      if (hv < tv) { break; }
      if (hv > tv) { le = false; break; }
    }
    if (le) {
      let slot = atomicAdd(&hits[0], 1u);
      if (slot < 15u) { atomicStore(&hits[1u + slot], nonce); }
    }
  }
}
`; }

export interface GpuBatch { nonces: number[]; tags: Buffer | null; ms: number }

/** Runs batches of Argon2d guesses on the graphics card. */
export class GpuMiner {
  name = 'GPU';
  lanes = 0;
  // The WebGPU instance and adapter must stay referenced: if they are garbage-collected, the device dies under us.
  private instance: any;
  private adapter: any;
  private device: any;
  private pipeline: any;
  private params: any;
  private hitBuf: any;
  private tagBuf: any;
  private hitRead: any;
  private tagRead: any;
  private bind: any;

  /** Opens the most powerful graphics card, or returns null (with the reason) if there is none usable. */
  static async open(maxLanes = 1024, memoryKiB: number = POW.memoryKiB): Promise<{ gpu: GpuMiner | null; error?: string }> {
    const BYTES_PER_GUESS = memoryKiB * 1024;
    let mod: any;
    try {
      mod = await import('webgpu');
    } catch {
      return { gpu: null, error: 'the WebGPU package is not installed (run: npm install)' };
    }
    try {
      Object.assign(globalThis, mod.globals);
      const navigatorGpu = mod.create([]);
      const adapter = await navigatorGpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) return { gpu: null, error: 'no graphics card with WebGPU support was found' };
      const L = adapter.limits;
      const lanes = Math.max(1, Math.min(maxLanes, Math.floor(Math.min(L.maxStorageBufferBindingSize, L.maxBufferSize) / BYTES_PER_GUESS)));
      const device = await adapter.requestDevice({
        requiredLimits: { maxStorageBufferBindingSize: lanes * BYTES_PER_GUESS, maxBufferSize: lanes * BYTES_PER_GUESS },
      });
      const m = new GpuMiner();
      const info = adapter.info ?? {};
      m.name = gpuName(info.description, info.vendor);
      m.lanes = lanes;
      m.instance = navigatorGpu;
      m.adapter = adapter;
      m.device = device;
      const module = device.createShaderModule({ code: shader(memoryKiB) });
      const msgs = (await module.getCompilationInfo?.())?.messages?.filter((x: any) => x.type === 'error') ?? [];
      if (msgs.length) throw new Error(msgs.map((x: any) => `${x.lineNum}:${x.linePos} ${x.message}`).join('; '));
      m.pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
      const U = (globalThis as any).GPUBufferUsage;
      // A failed allocation (e.g. not enough graphics memory) doesn't throw in WebGPU: it hands back an invalid
      // buffer and every later batch silently does nothing. Catch it here instead.
      device.pushErrorScope('out-of-memory');
      device.pushErrorScope('validation');
      m.params = device.createBuffer({ size: 160, usage: U.UNIFORM | U.COPY_DST });
      const memBuf = device.createBuffer({ size: lanes * BYTES_PER_GUESS, usage: U.STORAGE });
      m.hitBuf = device.createBuffer({ size: 64, usage: U.STORAGE | U.COPY_SRC | U.COPY_DST });
      m.tagBuf = device.createBuffer({ size: lanes * 32, usage: U.STORAGE | U.COPY_SRC });
      m.hitRead = device.createBuffer({ size: 64, usage: U.MAP_READ | U.COPY_DST });
      m.tagRead = device.createBuffer({ size: lanes * 32, usage: U.MAP_READ | U.COPY_DST });
      m.bind = device.createBindGroup({
        layout: m.pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: m.params } },
          { binding: 1, resource: { buffer: memBuf } },
          { binding: 2, resource: { buffer: m.hitBuf } },
          { binding: 3, resource: { buffer: m.tagBuf } },
        ],
      });
      const invalid = await device.popErrorScope();
      const oom = await device.popErrorScope();
      if (oom || invalid) { device.destroy?.(); throw new Error(oom ? 'not enough graphics memory' : invalid.message); }
      // Prove the card computes the same hashes as the processor before trusting it with real work.
      const probe = Buffer.alloc(80, 0x5a);
      const r = await m.run(probe, 0, 2, Buffer.alloc(32), true);
      for (let i = 0; i < 2; i++) {
        probe.writeUInt32BE(i, 76);
        if (!r.tags || !powHashBytes(probe).equals(r.tags.subarray(i * 32, i * 32 + 32))) {
          device.destroy?.();
          throw new Error('its results did not match the processor\'s');
        }
      }
      return { gpu: m };
    } catch (e: any) {
      return { gpu: null, error: e?.message ?? String(e) };
    }
  }

  /**
   * Tries nonces base .. base+count-1 (count <= lanes) for this 80-byte header. Returns the nonces whose
   * hash is <= target (the caller must re-check them on the CPU), and every hash when `withTags` is set.
   */
  /** Frees the card and its memory. */
  close(): void {
    try { this.device?.destroy?.(); } catch { /* already gone */ }
  }

  async run(header: Buffer, base: number, count: number, target: Buffer, withTags = false): Promise<GpuBatch> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('the card stopped answering (30 s)')), 30_000); });
    try {
      return await Promise.race([this.batch(header, base, count, target, withTags), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async batch(header: Buffer, base: number, count: number, target: Buffer, withTags: boolean): Promise<GpuBatch> {
    const t0 = performance.now();
    const n = Math.max(1, Math.min(this.lanes, count));
    const p = Buffer.alloc(160);
    for (let i = 0; i < 20; i++) p.writeUInt32LE(header.readUInt32LE(i * 4), i * 4);
    for (let i = 0; i < 8; i++) p.writeUInt32LE(target.readUInt32BE(i * 4), 80 + i * 4);
    Buffer.from(POW.salt).copy(p, 112);
    p.writeUInt32LE(base >>> 0, 128);
    const q = this.device.queue;
    q.writeBuffer(this.params, 0, p);
    q.writeBuffer(this.hitBuf, 0, new Uint32Array(16));
    const enc = this.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bind);
    pass.dispatchWorkgroups(n);
    pass.end();
    enc.copyBufferToBuffer(this.hitBuf, 0, this.hitRead, 0, 64);
    if (withTags) enc.copyBufferToBuffer(this.tagBuf, 0, this.tagRead, 0, n * 32);
    q.submit([enc.finish()]);
    const MAP_READ = (globalThis as any).GPUMapMode.READ;
    await this.hitRead.mapAsync(MAP_READ);
    const hits = new Uint32Array(this.hitRead.getMappedRange().slice(0));
    this.hitRead.unmap();
    let tags: Buffer | null = null;
    if (withTags) {
      await this.tagRead.mapAsync(MAP_READ, 0, n * 32);
      tags = Buffer.from(this.tagRead.getMappedRange(0, n * 32).slice(0));
      this.tagRead.unmap();
    }
    const nonces = Array.from(hits.subarray(1, 1 + Math.min(15, hits[0])));
    return { nonces, tags, ms: performance.now() - t0 };
  }
}

/** A readable card name. On Windows WebGPU only reports the driver version, so ask Windows for the card's name. */
function gpuName(description = '', vendor = ''): string {
  let name = description;
  if (!name || /driver/i.test(name)) {
    name = '';
    if (process.platform === 'win32') {
      try {
        const names = execFileSync('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController).Name'], { encoding: 'utf8', timeout: 15_000, windowsHide: true })
          .split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
        const want = { amd: /amd|radeon/i, nvidia: /nvidia|geforce|rtx|gtx/i, intel: /intel|arc/i }[vendor.toLowerCase()];
        name = names.find((n) => want?.test(n)) ?? names[0] ?? '';
      } catch { /* keep the fallback */ }
    }
  }
  name = name.replace(/\(R\)|\(TM\)/gi, '').replace(/\s*\(.*$/, '').replace(/\s+/g, ' ').trim();
  return name || (vendor ? `${vendor.toUpperCase()} graphics card` : 'Graphics card');
}
