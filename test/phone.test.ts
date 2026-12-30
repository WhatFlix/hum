// Proof of work, phone mining, the pocket wallet's keys and API, and the network guards.
import assert from 'node:assert/strict';
import { argon2Sync, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { after, describe, test } from 'node:test';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { meetsTarget, powHashBytes, serializeHeader } from '../src/block.ts';
import { POW } from '../src/config.ts';
import { addressFromPublicKey, derivedKeyPair } from '../src/crypto.ts';
import { BanList, cleanIp, isPublicIp, rangeKey, RateLimiter } from '../src/netguard.ts';
import { PerkIndex } from '../src/perks.ts';
import { Pocket } from '../src/pocket.ts';
import { NameIndex } from '../src/social.ts';
import { checkTx, txPayload, type Tx } from '../src/tx.ts';
import { add, cleanupAll, grow, makeBlock, tempChain, who } from './helpers.ts';

after(cleanupAll);

const nodeHash = (h: Uint8Array) =>
  argon2Sync(POW.algorithm as 'argon2d', { message: h, nonce: Buffer.from(POW.salt), parallelism: 1, tagLength: 32, memory: POW.memoryKiB, passes: POW.passes });

describe('proof of work', () => {
  test('a block without real proof of work is refused when the check is on', () => {
    const c = tempChain();
    const b = makeBlock(c, who().addr);
    // pick a nonce that does not meet the target (nearly all of them)
    while (meetsTarget(powHashBytes(serializeHeader(b.header)).toString('hex'), b.header.bits)) b.header.nonce++;
    assert.match(c.addBlock(structuredClone(b))!, /proof of work/);
  });

  test('a phone mines a real block through its own work pool', { timeout: 180_000 }, () => {
    const c = tempChain();
    const m = who().addr;
    const t = c.createTemplate(m, true);
    assert.ok(!('error' in t));
    const header = Buffer.from(t.header, 'hex');
    let nonce = 0;
    for (;; nonce++) {
      header.writeUInt32BE(nonce, 76);
      if (meetsTarget(nodeHash(header).toString('hex'), t.bits)) break;
    }
    const r = c.submitWork(t.id, header.readUInt32BE(68), nonce);
    assert.ok(!('error' in r), JSON.stringify(r));
    assert.equal(c.height, 1);
    assert.equal(c.accounts.get(m)?.balance, t.reward);
    assert.deepEqual(c.submitWork(t.id, header.readUInt32BE(68), nonce), { error: 'unknown or expired template' });
  });

  test('work for an unknown or malformed template is refused', () => {
    const c = tempChain();
    assert.ok('error' in c.submitWork('nope', 1, 1));
    const t = c.createTemplate(who().addr, true);
    assert.ok(!('error' in t));
    assert.ok('error' in c.submitWork(t.id, -1, 1));
    assert.ok('error' in c.submitWork(t.id, 1, 2 ** 32));
    assert.ok('error' in c.createTemplate('not-an-address'));
  });
});

describe('phone hashing matches the node', () => {
  const g = globalThis as any;
  g.self = g;
  new Function(readFileSync('public/pocket/argon2d.js', 'utf8'))();

  test('plain-JavaScript Argon2d (the slow-mode fallback)', () => {
    for (let i = 0; i < 5; i++) {
      const h = randomBytes(80);
      assert.ok(Buffer.from(g.groatArgon2d(new Uint8Array(h), POW.salt, POW.memoryKiB, POW.passes, 32)).equals(nodeHash(h)));
    }
  });

  test('the WebAssembly engine route used by phones, many guesses in a row', async () => {
    const esm = readFileSync('node_modules/hash-wasm/dist/index.esm.js', 'utf8');
    const wasm = Buffer.from(/var name\$(\w+) = "argon2";\s*var data\$\1 = "([A-Za-z0-9+/=]+)"/.exec(esm)![2], 'base64');
    const saved = { fetch: g.fetch, postMessage: g.postMessage, importScripts: g.importScripts };
    g.fetch = async () => ({ arrayBuffer: async () => wasm });
    g.postMessage = () => {};
    g.importScripts = () => {};
    try {
      const src = readFileSync('public/pocket/miner-worker.js', 'utf8').replace(/^onmessage[\s\S]*$/m, '') + '; globalThis.__makeHasher = makeHasher;';
      new Function(src)();
      const hash = await g.__makeHasher();
      for (let i = 0; i < 60; i++) {
        const h = randomBytes(80);
        assert.ok(Buffer.from(hash(new Uint8Array(h))).equals(nodeHash(h)), `guess ${i}`);
      }
    } finally {
      Object.assign(g, saved);
    }
  });
});

describe('pocket wallet keys', () => {
  // The phone's formula (public/pocket/app.js): seed = HMAC-SHA256(phrase bytes, label), key = ML-DSA-65 keygen(seed)
  const SPKI_PREFIX = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex');
  const phoneKeys = (entropy: Buffer, index: number) => {
    const seed = createHmac('sha256', entropy).update(`Hum ML-DSA-65 key ${index}`).digest();
    const { publicKey, secretKey } = ml_dsa65.keygen(seed);
    return { pub: Buffer.concat([SPKI_PREFIX, publicKey]).toString('base64'), secretKey };
  };

  test('the same 24 words give the same address on a phone and a PC', () => {
    for (let i = 0; i < 3; i++) {
      const entropy = randomBytes(32);
      for (const index of [0, 1]) {
        assert.equal(phoneKeys(entropy, index).pub, derivedKeyPair(entropy, index).publicKey);
      }
    }
  });

  test('a payment signed on a phone is accepted by the node', () => {
    const entropy = randomBytes(32);
    const k = phoneKeys(entropy, 0);
    const tx: Tx = { from: k.pub, to: who().addr, amount: 5, fee: 10_000, nonce: 0, memo: 'from my phone', sig: '' };
    tx.sig = Buffer.from(ml_dsa65.sign(txPayload(tx), k.secretKey)).toString('base64');
    assert.equal(checkTx(tx), null);
    assert.equal(addressFromPublicKey(k.pub), addressFromPublicKey(derivedKeyPair(entropy, 0).publicKey));
  });
});

describe('pocket wallet API', () => {
  function call(pocket: Pocket, method: string, path: string, body = '', ip = '192.168.1.50'): Promise<{ status: number; json: any }> {
    return new Promise((resolve) => {
      const req = Object.assign(Readable.from(body ? [body] : []), { method, url: path, headers: {}, socket: { remoteAddress: ip } }) as any;
      let status = 0;
      const res = {
        writeHead(s: number) { status = s; return res; },
        setHeader() {},
        end(b?: any) { let json: any = null; try { json = JSON.parse(String(b)); } catch {} resolve({ status, json }); },
      } as any;
      assert.equal(pocket.handle(req, res, new URL(path, 'http://x')), true);
    });
  }
  function setup() {
    const c = tempChain();
    grow(c, who().addr, 2);
    const names = new NameIndex(c);
    return { c, pocket: new Pocket(c, names, new PerkIndex(c)) };
  }

  test('phones get mining work for their own address', async () => {
    const { c, pocket } = setup();
    const a = who().addr;
    const r = await call(pocket, 'GET', `/wallet/api/work?a=${a}&rate=40`);
    assert.equal(r.status, 200);
    assert.equal(r.json.height, c.height + 1);
    assert.equal(Buffer.from(r.json.header, 'hex').length, 80);
    assert.equal((await call(pocket, 'GET', `/wallet/api/work?a=${a}`)).json.id, r.json.id, 'same work until the tip changes');
    assert.ok(c.activeMiners().some((m) => m.address === a && m.hashrate === 40));
  });

  test('bad addresses and absurd hash rates are not accepted', async () => {
    const { c, pocket } = setup();
    assert.equal((await call(pocket, 'GET', '/wallet/api/work?a=nope')).status, 400);
    const a = who().addr;
    await call(pocket, 'GET', `/wallet/api/work?a=${a}&rate=1e9`);
    assert.ok(!c.activeMiners().some((m) => m.address === a));
  });

  test('found-block claims: junk, unknown work and wrong nonces are refused', async () => {
    const { c, pocket } = setup();
    assert.equal((await call(pocket, 'POST', '/wallet/api/found', 'not json')).status, 400);
    assert.equal((await call(pocket, 'POST', '/wallet/api/found', '{"id":"x","time":1,"nonce":1}')).status, 400);
    const w = (await call(pocket, 'GET', `/wallet/api/work?a=${who().addr}`)).json;
    const bad = await call(pocket, 'POST', '/wallet/api/found', JSON.stringify({ id: w.id, time: c.tip.header.time + 1, nonce: 0 }));
    assert.equal(bad.status, 400);
    assert.equal(c.height, 2);
  });

  test('one connection cannot churn phones\' work with dozens of fresh wallets', async () => {
    const { pocket } = setup();
    for (let i = 0; i < 16; i++) assert.equal((await call(pocket, 'GET', `/wallet/api/work?a=${who().addr}`)).status, 200, `wallet ${i}`);
    const r = await call(pocket, 'GET', `/wallet/api/work?a=${who().addr}`);
    assert.equal(r.status, 429);
    assert.equal((await call(pocket, 'GET', `/wallet/api/work?a=${who().addr}`, '', '192.168.1.51')).status, 200, 'another phone at another address still works');
  });

  test('the miner list forgets old reports and cannot grow without end', () => {
    const { c } = setup();
    for (let i = 0; i < 2500; i++) c.reportMiner(`m${i}`, { device: 'x', hashrate: 1, address: '' } as any);
    assert.ok((c as any).minerReports.size <= 2000);
    assert.ok(c.activeMiners().some((m) => m.device === 'x'));
  });

  test('only reading is allowed apart from found blocks', async () => {
    const { pocket } = setup();
    assert.equal((await call(pocket, 'POST', '/wallet/api/account', '{}')).status, 405);
  });
});

describe('network guards', () => {
  test('IPv4-mapped IPv6 addresses are treated as the IPv4 address', () => {
    assert.equal(cleanIp('::ffff:192.168.1.5'), '192.168.1.5');
    assert.equal(isPublicIp('::ffff:192.168.1.5'), false);
    assert.equal(isPublicIp('8.8.8.8'), true);
    assert.equal(isPublicIp('127.0.0.1'), false);
    assert.equal(isPublicIp('fe80::1'), false);
    assert.equal(isPublicIp('2002:c0a8:0101::1'), false, '6to4 can hide a home IPv4 address');
    assert.equal(isPublicIp('2001:0:4136:e378:8000:63bf:3fff:fdd2'), false, 'Teredo can hide a home IPv4 address');
    assert.equal(isPublicIp('2001:db8::1'), false);
    assert.equal(isPublicIp('2606:4700:4700::1111'), true);
  });

  test('range keys group addresses that often come from one renter', () => {
    assert.equal(rangeKey('8.8.8.8'), '8.8');
    assert.equal(rangeKey('8.8.4.4'), '8.8');
    assert.equal(rangeKey('2606:4700:4700::1111'), '2606:4700');
  });

  test('rate limiter allows a burst, then refuses', () => {
    const r = new RateLimiter(1, 5);
    for (let i = 0; i < 5; i++) assert.ok(r.take('8.8.8.8'));
    assert.equal(r.take('8.8.8.8'), false);
    assert.ok(r.take('9.9.9.9'), 'other addresses are not affected');
  });

  test('100 misbehaviour points ban an address for a day; your own PC is never banned', () => {
    const b = new BanList();
    assert.equal(b.punish('8.8.8.8', 60, 'x'), false);
    assert.equal(b.punish('8.8.8.8', 60, 'x'), true);
    assert.ok(b.isBanned('8.8.8.8'));
    assert.equal(b.punish('127.0.0.1', 1000, 'x'), false);
    assert.equal(b.isBanned('127.0.0.1'), false);
  });
});
