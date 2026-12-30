// One mining thread of the pocket wallet. Hashes block headers with Argon2d (2 MiB, 1 pass, 32-byte tag,
// salt 'hum-pow-argon2d!'), exactly like the node's proof of work (src/block.ts), and reports any nonce
// whose hash is at or under the target.
// The page sends { type: 'job', id, header, target, start, step } or { type: 'stop' }.
//
// The memory-filling core runs in hash-wasm's WebAssembly engine, created ONCE per thread and reused for
// every guess (creating one per guess runs the browser out of memory). The BLAKE2b steps around it come
// from argon2d.js, which also has a plain-JavaScript Argon2d for browsers without WebAssembly.
const PART = 'argon2d.js'; // next to this file, wherever the wallet is served from
const scripts = self.trustedTypes?.createPolicy('groat', { createScriptURL: (u) => { if (u !== PART) throw new TypeError('not our script'); return u; } });
importScripts(scripts ? scripts.createScriptURL(PART) : PART);

const M = 2048; // KiB
const TAG = 32;
const SALT = new TextEncoder().encode('hum-pow-argon2d!');
const { blake2b, hPrime, concat, le32 } = self.groatArgon2Parts;

let hash = null; // (header bytes) => 32-byte hash
let job = null;
let running = false;

async function makeHasher() {
  try {
    const bytes = await (await fetch('lib/argon2.wasm')).arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const x = instance.exports;
    x.Hash_GetBuffer(); // sets up the engine's own buffer first, as hash-wasm does
    x.Hash_SetMemorySize(M * 1024 + 1024);
    const start = x.Hash_GetBuffer();
    const viewOf = () => new Uint8Array(x.memory.buffer, start, M * 1024 + 1024);
    let view = viewOf();
    // The engine keeps ~1 KB of working state in its static memory between runs (hash-wasm never notices,
    // since it makes a new engine every time). Save its fresh state and put it back before each guess.
    const fresh = new Uint8Array(x.memory.buffer, 0, start).slice();
    // Argon2 parameters: lanes, tag length, memory, passes, version 0x13, type 0 (Argon2d)
    const iv = new Uint8Array(24);
    const dv = new DataView(iv.buffer);
    [1, TAG, M, 1, 0x13, 0].forEach((v, i) => dv.setInt32(4 * i, v, true));
    const tail = concat([le32(SALT.length), SALT, le32(0), le32(0)]);
    return (pwd) => {
      if (view.byteLength === 0) view = viewOf(); // memory grew: old view detached
      const h0 = blake2b(concat([iv, le32(pwd.length), pwd, tail]), 64);
      view.fill(0); // a fresh engine starts with zeroed memory, and its results depend on it
      view.set(iv, M * 1024);
      view.set(hPrime(concat([h0, le32(0), le32(0)]), 1024), 0);
      view.set(hPrime(concat([h0, le32(1), le32(0)]), 1024), 1024);
      new Uint8Array(x.memory.buffer, 0, start).set(fresh);
      x.Hash_Calculate(0, M);
      return hPrime(view.slice(0, 1024), TAG);
    };
  } catch (e) {
    postMessage({ type: 'slow', why: String(e?.message ?? e).slice(0, 160) });
    return (pwd) => self.groatArgon2d(pwd, SALT, M, 1, TAG);
  }
}

const hexToBytes = (hex) => Uint8Array.from(hex.match(/../g), (b) => parseInt(b, 16));
const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

onmessage = (e) => {
  const m = e.data;
  job = m.type === 'job' ? m : null;
  if (job && !running) loop();
};

async function loop() {
  running = true;
  if (!hash) hash = await makeHasher();
  while (job) {
    const j = job;
    const header = hexToBytes(j.header);
    const view = new DataView(header.buffer);
    const target = BigInt('0x' + j.target);
    let nonce = j.start >>> 0;
    let count = 0;
    let last = performance.now();
    while (job === j) {
      view.setUint32(76, nonce);
      const h = hash(header);
      count++;
      if (BigInt('0x' + toHex(h)) <= target) {
        postMessage({ type: 'found', id: j.id, time: view.getUint32(68), nonce });
        if (!j.keep) job = null; // a block: wait for fresh work (pool shares: keep going)
      }
      nonce = (nonce + j.step) >>> 0;
      const now = performance.now();
      if (now - last > 250) {
        postMessage({ type: 'hashes', n: count });
        count = 0;
        last = now;
        await new Promise((r) => setTimeout(r, 0)); // let new work or a stop message in
      }
    }
    if (count) postMessage({ type: 'hashes', n: count });
  }
  running = false;
}
