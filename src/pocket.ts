// The pocket wallet: a wallet for phones whose keys are made and kept on the phone itself.
//
// Any Groat node serves it on its network port (7778), next to the public chain data it already shares:
//   http://<node address>:7778/wallet
// The page signs payments in the phone's browser (ML-DSA-65, the same keys and recovery phrase as the PC
// wallet) and sends them to the node like any other payment. The node never sees a key or a phrase, so
// this needs no password: everything it answers here is public chain data anyone could download anyway.
//
// Routes (GET only; payments go through the existing POST /p2p/tx):
//   /wallet                      the app (public/pocket/)
//   /wallet/lib/...              the crypto libraries it runs on, from node_modules
//   /wallet/api/info             coin name, chain id, height, fee rules
//   /wallet/api/account?a=...    balance, next nonce, recent payments of one address (&ids=: these too, if they are in the chain)
//   /wallet/api/name?n=...       the address behind an @name
//   /wallet/api/qr?d=...         a QR code (SVG) for a payment request (the wallet now draws its own; kept for older copies)
//   /wallet/api/perks?shop=&a=   a shop's running perks, and how many stamps one customer has

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { meetsTarget, powHashAsync } from './block.ts';
import type { Chain, MiningTemplate } from './chain.ts';
import { ADDRESS_PREFIX, CHAIN_ID, COIN, COINBASE_MATURITY, COIN_NAME, MAX_MEMO_LENGTH, MIN_RELAY_FEE, TARGET_BLOCK_TIME, TICKER } from './config.ts';
import { addressFromPublicKey, isValidAddress } from './crypto.ts';
import { senderKey, callerIp } from './netguard.ts';
import type { NameIndex } from './social.ts';
import { waitTable, type Perk, type PerkIndex } from './perks.ts';
import type { Pool } from './pool.ts';
import { COINBASE, txId, type Tx } from './tx.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const appDir = join(root, 'public', 'pocket');
const modules = join(root, 'node_modules');

/** The library entry points the app imports; everything they import is found by following the imports. */
const LIB_ENTRIES = [
  '@noble/post-quantum/ml-dsa.js',
  '@noble/hashes/hmac.js',
  '@noble/hashes/sha2.js',
  '@noble/hashes/scrypt.js',
  '@noble/ciphers/aes.js',
  '@scure/bip39/index.js',
  '@scure/bip39/wordlists/english.js',
];

/**
 * Loads the libraries once, rewriting their package imports ("@noble/hashes/sha3.js") to paths relative to
 * each file, so the browser needs no import map (an inline script the security policy would block) and the
 * same files work from a node (/wallet/lib/) and from the wallet's permanent home.
 */
function loadLibs(): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const IMPORT = /((?:^|[;\n}])\s*(?:import|export)\s[^'";]*?from\s*|(?:^|\n)\s*import\s*)(['"])([^'"]+)\2/g;
  const visit = (rel: string) => {
    if (out.has(rel)) return;
    if (!/^[@\w][\w@./-]*\.js$/.test(rel) || rel.includes('..')) throw new Error(`unexpected library path ${rel}`);
    out.set(rel, Buffer.alloc(0)); // mark before recursing (cycles)
    const src = readFileSync(join(modules, rel), 'utf8').replace(IMPORT, (_m, head: string, q: string, spec: string) => {
      const target = spec.startsWith('.') ? posix.join(posix.dirname(rel), spec) : spec;
      visit(target);
      const relative = posix.relative(posix.dirname(rel), target);
      return `${head}${q}${relative.startsWith('.') ? relative : './' + relative}${q}`;
    });
    out.set(rel, Buffer.from(src.replace(/\n\/\/# sourceMappingURL=\S+\s*$/, '\n')));
  };
  for (const e of LIB_ENTRIES) visit(e);
  out.set('jsqr/dist/jsQR.js', readFileSync(join(modules, 'jsqr', 'dist', 'jsQR.js'))); // classic script: sets window.jsQR
  // hash-wasm's 7 KB Argon2 engine (MIT) for phone mining. Its JavaScript wrapper builds a new engine for every
  // hash, which runs browsers out of memory within minutes, so the miner loads the engine itself and keeps it.
  const esm = readFileSync(join(modules, 'hash-wasm', 'dist', 'index.esm.js'), 'utf8');
  const engine = /var name\$(\w+) = "argon2";\s*var data\$\1 = "([A-Za-z0-9+/=]+)"/.exec(esm);
  if (!engine) throw new Error('Argon2 engine not found in hash-wasm');
  out.set('argon2.wasm', Buffer.from(engine[2], 'base64'));
  return out;
}

/** Each bundled package's licence file, and a NOTICE listing them, for copies of the wallet served elsewhere. */
function libLicences(rels: Iterable<string>): Map<string, Buffer> {
  const pkgs = new Set<string>();
  for (const rel of rels) {
    const parts = rel.split('/');
    pkgs.add(rel === 'argon2.wasm' ? 'hash-wasm' : parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]);
  }
  const out = new Map<string, Buffer>();
  const lines = ['Libraries in this folder, unchanged apart from import paths and source-map comments, with their licences:', ''];
  for (const pkg of [...pkgs].sort()) {
    const dir = join(modules, ...pkg.split('/'));
    const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const file = readdirSync(dir).find((n) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(n));
    if (!file) throw new Error(`no licence file in ${pkg}`);
    out.set(`${pkg}/LICENSE.txt`, readFileSync(join(dir, file)));
    lines.push(`${pkg} ${meta.version} (${meta.license}): ${pkg}/LICENSE.txt${pkg === 'hash-wasm' ? ' (argon2.wasm is its Argon2 engine)' : ''}`);
  }
  out.set('NOTICE.txt', Buffer.from(lines.join('\n') + '\n'));
  return out;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

/**
 * Strict policy: only this node's own scripts and styles run, and the page only talks back to this node.
 * Memos and @names come from strangers; even if one slipped past escaping, it couldn't run or phone home. The last two
 * rules (Trusted Types) make the browser refuse to turn text into page code or start a script, apart from the miner's own.
 */
const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types groat",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), hid=(), display-capture=()', // scanning uses a photo, not the live camera
};

/**
 * The policy for the wallet's permanent home (a static copy on a web host, which can't send headers, so it goes
 * in a <meta> tag). Same as a node's, except the page talks to whichever node it's connected to, over https.
 */
const HOSTED_POLICY = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self' https: http://localhost:* http://127.0.0.1:*; manifest-src 'self'; base-uri 'none'; form-action 'none'; require-trusted-types-for 'script'; trusted-types groat";

/**
 * The phone wallet as a static website: every file of the wallet's permanent home, by its path.
 * Its keys are saved with that site's address, so they survive any node's link changing.
 */
export function pocketSite(): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const name of readdirSync(appDir)) {
    if (!/^[a-z0-9-]+\.(html|js|css|webmanifest|png)$/.test(name)) continue;
    let data = readFileSync(join(appDir, name));
    if (name === 'index.html') {
      const html = data.toString('utf8');
      const marked = html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="${HOSTED_POLICY}">\n<meta name="groat-hosted" content="${CHAIN_ID}">\n<meta name="referrer" content="no-referrer">`);
      if (marked === html) throw new Error('index.html has no <meta charset="utf-8"> to anchor the hosted tags');
      data = Buffer.from(marked);
    }
    files.set(name, data);
  }
  const libs = loadLibs();
  for (const [rel, data] of [...libs, ...libLicences(libs.keys())]) files.set(`lib/${rel}`, data);
  return files;
}
/** Writes that website into `outDir` (emptied first). */
export function buildPocketSite(outDir: string): { files: number; bytes: number } {
  // Only ever empty a folder this function made (it leaves a marker), so a wrong path can't wipe anything else.
  const marker = join(outDir, '.groat-pocket-site');
  let existing: string[] = [];
  try { existing = readdirSync(outDir); } catch { /* doesn't exist yet */ }
  if (existing.length && !existing.includes('.groat-pocket-site')) throw new Error(`${outDir} has other files in it; give an empty or new folder`);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  let files = 0, bytes = 0;
  const put = (rel: string, data: Buffer | string) => {
    const path = join(outDir, ...rel.split('/'));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
    files++;
    bytes += Buffer.byteLength(data);
  };
  for (const [rel, data] of pocketSite()) put(rel, data);
  put('.nojekyll', ''); // serve every file as it is (GitHub Pages would otherwise run Jekyll over it)
  writeFileSync(marker, 'Built by Groat (npm run pocket-site). Rebuilding replaces everything in this folder.\n');
  return { files, bytes };
}

export class Pocket {
  private libs: Map<string, Buffer> | null = null;
  private readonly chain: Chain;
  private readonly names: NameIndex;

  private readonly perks: PerkIndex;
  /** Set by the server: the height this node must reach before anyone mines on it, or 0. */
  joiningUntil: () => number = () => 0;
  /** Set by the server: the deepest fork of the last day, and whether so much was just replaced that payments are stopped. */
  replaced: () => { deepest: number; alarm: boolean } = () => ({ deepest: 0, alarm: false });
  /** Set by the server: tells peers about a block a phone found. */
  onBlockFound: () => void = () => {};
  /** The current work per phone address, reused until the tip changes. */
  private work = new Map<string, { tip: string; created: number; t: MiningTemplate; pool: boolean; target: string }>();
  /** Pool jobs handed out: template id -> the phone it was for and the share target it was given. */
  private shareJobs = new Map<string, { address: string; target: string }>();
  /** Set by the server when this node runs a phone pool (see pool.ts). */
  pool: Pool | null = null;
  /** When we last logged that a phone is mining without the fast engine (once per 10 min per address). */
  private slowLogged = new Map<string, number>();
  /** The last thread report logged per phone address. */
  private threadsLogged = new Map<string, string>();
  /** Wallets mining from each connection lately (address -> last seen), so one sender can't churn everyone's work. */
  private walletsByIp = new Map<string, Map<string, number>>();

  constructor(chain: Chain, names: NameIndex, perks: PerkIndex) {
    this.perks = perks;
    this.chain = chain;
    this.names = names;
  }

  /** Handles /wallet requests. Returns false for anything else. */
/** `punish` adds points against the caller (see BanList): fake proof of work gets a sender banned. */
  handle(req: IncomingMessage, res: ServerResponse, url: URL, ctx?: { punish(points: number, reason: string): void }): boolean {
    const p = url.pathname;
    if (p !== '/wallet' && !p.startsWith('/wallet/')) return false;
    if (req.method === 'POST' && p === '/wallet/api/found') return this.found(req, res, ctx?.punish ?? (() => {})), true;
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'GET only' }), true;
    try {
      if (p === '/wallet') return redirect(res, '/wallet/'), true;
      if (p.startsWith('/wallet/api/')) return send(res, 200, this.api(p.slice('/wallet/api/'.length), url, callerIp(req))), true;
      if (p.startsWith('/wallet/lib/')) {
        this.libs ??= loadLibs();
        const file = this.libs.get(p.slice('/wallet/lib/'.length));
        if (!file) return send(res, 404, { error: 'not found' }), true;
        return sendFile(res, file, p.endsWith('.wasm') ? 'application/wasm' : TYPES['.js'], 'public, max-age=3600'), true;
      }
      const name = p === '/wallet/' ? 'index.html' : p.slice('/wallet/'.length);
      if (!/^[a-z0-9-]+\.(html|js|css|webmanifest|png)$/.test(name)) return send(res, 404, { error: 'not found' }), true;
      let body: Buffer;
      try { body = readFileSync(join(appDir, name)); } catch { return send(res, 404, { error: 'not found' }), true; }
      return sendFile(res, body, TYPES[name.slice(name.lastIndexOf('.'))], 'no-cache'), true;
    } catch (e: any) {
      if (e instanceof ApiError) return send(res, e.status, { error: e.message }), true;
      throw e;
    }
  }

  /**
   * A household shares one internet address, so a few phones mining from one connection is normal. Dozens of
   * fresh wallets from one connection is someone trying to push real phones' work out of memory.
   */
  private limitWallets(ip: string, address: string) {
    const key = senderKey(ip);
    const now = Date.now();
    let seen = this.walletsByIp.get(key);
    if (!seen) {
      if (this.walletsByIp.size >= 10_000) this.walletsByIp.delete(this.walletsByIp.keys().next().value!);
      this.walletsByIp.set(key, (seen = new Map()));
    }
    for (const [a, t] of seen) if (now - t > 10 * 60_000) seen.delete(a);
    if (!seen.has(address) && seen.size >= MAX_WALLETS_PER_IP) throw new ApiError(429, 'too many different wallets mining from this connection; try again in a few minutes');
    seen.set(address, now);
  }

  /** How long to wait for a payment now, and whether a big piece of the chain was just replaced. */
  private waiting() {
    const { deepest, alarm } = this.replaced();
    return { waits: waitTable(deepest), replaced: alarm };
  }

  private api(route: string, url: URL, ip: string): unknown {
    const chain = this.chain;
    switch (route) {
      case 'info':
        return {
          coin: COIN_NAME, ticker: TICKER, unit: COIN, chainId: CHAIN_ID, addressPrefix: ADDRESS_PREFIX,
          height: chain.height, tipTime: chain.tip.header.time, blockTime: TARGET_BLOCK_TIME,
          minFee: MIN_RELAY_FEE, maxMemo: MAX_MEMO_LENGTH, maturity: COINBASE_MATURITY, ...this.waiting(),
        };
      case 'account': {
        const a = url.searchParams.get('a') ?? '';
        if (!isValidAddress(a)) throw new ApiError(400, 'not a valid address');
        const acct = chain.accounts.get(a) ?? { balance: 0, nonce: 0 };
        const locs = chain.addressIndex.get(a) ?? [];
        const history = [];
        for (let i = locs.length - 1; i >= 0 && history.length < 50; i--) {
          const { height, index } = locs.at(i)!;
          history.push(this.view(chain.txAt(height, index)!, height));
        }
        // Payments the wallet signed itself and asks about by id, also when 50 newer ones have come since.
        for (const id of (url.searchParams.get('ids') ?? '').split(',').slice(0, 10)) {
          const l = /^[0-9a-f]{64}$/.test(id) && !history.some((t) => t.txid === id) ? chain.txIndex.get(id) : undefined;
          const row = l && this.view(chain.txAt(l.height, l.index)!, l.height);
          if (row && (row.from === a || row.to === a)) history.push(row);
        }
        const pending = [...chain.mempool.values()]
          .filter((tx) => tx.to === a || addressFromPublicKey(tx.from) === a)
          .map((tx) => this.view(tx));
        const cards = this.perks.cardsFor(a).map(({ perk, have }) => this.perkView(perk, have));
        return {
          ...this.waiting(), address: a, name: this.names.nameOf(a)?.name ?? null, balance: acct.balance, maturing: Math.min(acct.balance, chain.maturing(a)), nonce: chain.pendingNonce(a), height: chain.height, pending, history, cards };
      }
      case 'perks': {
        const shop = url.searchParams.get('shop') ?? '';
        const a = url.searchParams.get('a') ?? '';
        if (!isValidAddress(shop) || (a && !isValidAddress(a))) throw new ApiError(400, 'not a valid address');
        return { shop, shopName: this.names.nameOf(shop)?.name ?? null, perks: this.perks.forShop(shop, true).map((p) => this.perkView(p, a ? this.perks.stampsOf(p.id, a) : 0)) };
      }
      case 'work': {
        // Mining work for a phone. Also its hash rate, so the network's miner list counts it.
        const a = url.searchParams.get('a') ?? '';
        if (!isValidAddress(a)) throw new ApiError(400, 'not a valid address');
        this.limitWallets(ip, a);
        const rate = Number(url.searchParams.get('rate') ?? 0);
        if (Number.isFinite(rate) && rate > 0 && rate < 50_000) { // no phone comes near 50k; caps fake reports
          this.chain.reportMiner(`phone-${a.slice(-12)}`, { device: 'Phone · pocket wallet', hashrate: rate, address: a });
        }
        const slow = (url.searchParams.get('slow') ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, 160);
        if (slow && Date.now() - (this.slowLogged.get(a) ?? 0) > 10 * 60_000) {
          this.slowLogged.set(a, Date.now());
          if (this.slowLogged.size > 200) this.slowLogged.delete(this.slowLogged.keys().next().value!);
          console.log(`Phone ...${a.slice(-6)} is mining in slow mode (no fast engine): ${slow}`);
        }
        // Thread report (cores the browser claims, threads running, Full-mode tuning results): logged on change.
        const threads = `${url.searchParams.get('threads') ?? '?'} threads, browser says ${url.searchParams.get('cores') ?? '?'} cores${
          url.searchParams.get('tune') ? `, tuning ${url.searchParams.get('tune')}` : ''}`.replace(/[^\w ,.:?]/g, '').slice(0, 200);
        if (rate > 0 && this.threadsLogged.get(a) !== threads) {
          this.threadsLogged.set(a, threads);
          if (this.threadsLogged.size > 200) this.threadsLogged.delete(this.threadsLogged.keys().next().value!);
          console.log(`Phone ...${a.slice(-6)} mining: ${threads} (${Math.round(rate)} H/s)`);
        }
        if (this.joiningUntil()) throw new ApiError(409, 'this node is still downloading the Groat chain');
        const tip = chain.tip.hash;
        const pool = this.pool?.enabled ? this.pool : null;
        let w = this.work.get(a);
        if (!w || w.tip !== tip || Date.now() - w.created > 60_000 || w.pool !== !!pool) {
          // In the pool, blocks pay the pool and the phone is given an easier "share" target of its own.
          const t = chain.createTemplate(pool ? this.poolAddress() : a, true, pool ? this.motto() : '');
          if ('error' in t) throw new ApiError(400, t.error);
          const target = pool ? pool.shareTarget(a, rate, t.bits) : t.target;
          w = { tip, created: Date.now(), t, pool: !!pool, target };
          if (pool) {
            this.shareJobs.set(t.id, { address: a, target });
            if (this.shareJobs.size > 2000) this.shareJobs.delete(this.shareJobs.keys().next().value!);
          }
          this.work.set(a, w);
          if (this.work.size > 1000) this.work.delete(this.work.keys().next().value!);
        }
        const name = this.names.nameOf(a)?.name ?? null;
        const miners = chain.activeMiners();
        const total = miners.reduce((s, m) => s + m.hashrate, 0);
        return { id: w.t.id, height: w.t.height, header: w.t.header, target: w.target, blockTarget: w.t.target, reward: w.t.reward, tip, name, networkRate: total, miners: miners.length,
          pool: pool && w.pool ? pool.member(a) : null };
      }
      case 'name': {
        const n = (url.searchParams.get('n') ?? '').replace(/^@/, '').toLowerCase();
        const e = this.names.lookup(n);
        if (!e) throw new ApiError(404, `nobody has claimed @${n.slice(0, 15)}`);
        return { name: e.name, address: e.address, avatar: e.avatar };
      }
      case 'qr': {
        const d = url.searchParams.get('d') ?? '';
        // Only things this app shows: an address, or a payment request for one.
        if (d.length > 200 + 9 * MAX_MEMO_LENGTH || !new RegExp(`^(groat:)?${ADDRESS_PREFIX}[0-9a-f]{72}(\\?[\\w=&%.~+*-]*)?$`).test(d)) throw new ApiError(400, 'not a payment request');
        return { svg: qrSvg(d) };
      }
      default:
        throw new ApiError(404, 'not found');
    }
  }

  /** A phone found a block: { id, time, nonce } for work it was given. */
  private found(req: IncomingMessage, res: ServerResponse, punish: (points: number, reason: string) => void) {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => { body += c; if (body.length > 500) req.destroy(); });
    req.on('end', () => void this.foundBody(body, res, punish).catch((e) => send(res, 500, { error: String(e?.message ?? e) })));
  }

  private async foundBody(body: string, res: ServerResponse, punish: (points: number, reason: string) => void) {
    let j: any;
    try { j = JSON.parse(body); } catch { return send(res, 400, { error: 'bad request' }); }
    const job = typeof j?.id === 'string' ? this.shareJobs.get(j.id) : undefined;
    if (job) {
      // Pool work, but the pool has been switched off since: the phone just fetches new work.
      if (!this.pool?.enabled) return send(res, 200, { share: false, stale: true });
      return this.poolShare(job, j, res, punish);
    }
    // A whole block. Its proof of work is checked off the main thread first, so a flood of junk can't stall the
    // node, and a sender of fake work is soon banned. (Honest phones check their own hashes before sending.)
    const header = this.chain.workHeader(j?.id, j?.time, j?.nonce);
    if (!header) return send(res, 400, { error: 'unknown or expired template' });
    if (!meetsTarget((await powHashAsync(header)).toString('hex'), header.bits)) {
      punish(10, 'sent a phone block without valid proof of work');
      return send(res, 400, { error: 'block does not meet its target' });
    }
    const r = this.chain.submitWork(j.id, j.time, j.nonce);
    if ('error' in r) return send(res, 400, { error: r.error });
    console.log(`Block #${r.height} accepted from a phone  ${r.hash.slice(0, 24)}...`);
    this.onBlockFound();
    send(res, 200, r);
  }

  /** A pool share from a phone: checked and credited; if it's also a whole block, the block is added. */
  private async poolShare(job: { address: string; target: string }, j: any, res: ServerResponse, punish: (points: number, reason: string) => void) {
    const header = this.chain.workHeader(j.id, j.time, j.nonce);
    // Work from a few blocks back (or expired): not counted, and not the phone's fault. It fetches new work.
    if (!header) return send(res, 200, { share: false, stale: true });
    const r = await this.pool!.share(job.address, header, job.target);
    if (typeof r === 'object' && 'stale' in r) return send(res, 200, { share: false, stale: true });
    if (typeof r === 'object') {
      if (/does not meet/.test(r.error)) punish(10, 'sent a pool share without valid proof of work');
      else if (/already counted/.test(r.error)) punish(5, 'sent the same pool share twice');
      return send(res, 400, r);
    }
    if (r === 'share') return send(res, 200, { share: true });
    const b = this.chain.submitWork(j.id, j.time, j.nonce);
    if ('error' in b) return send(res, 200, { share: true, blockError: b.error });
    console.log(`Block #${b.height} accepted from a phone (pool)  ${b.hash.slice(0, 24)}...`);
    this.onBlockFound();
    send(res, 200, { share: true, ...b });
  }

  /** Set by the server: the address pool blocks pay. */
  poolAddress: () => string = () => '';
  /** Set by the server: the motto struck into pool blocks. */
  motto: () => string = () => '';

  private perkView(p: Perk, have: number) {
    const shop = this.names.nameOf(p.shop);
    return { id: p.id, shop: p.shop, shopName: shop?.name ?? null, shopAvatar: shop?.avatar ?? null, stamps: p.stamps, min: p.min, reward: p.reward, have };
  }

  private view(tx: Tx, height?: number) {
    const from = tx.from === COINBASE ? COINBASE : addressFromPublicKey(tx.from);
    const block = height === undefined ? undefined : this.chain.blocks[height];
    return {
      txid: txId(tx), height: height ?? null, time: block?.header.time ?? null,
      from, fromName: from === COINBASE ? null : this.names.nameOf(from)?.name ?? null,
      to: tx.to, toName: this.names.nameOf(tx.to)?.name ?? null,
      amount: tx.amount, fee: tx.fee, memo: tx.memo,
    };
  }
}

class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MAX_WALLETS_PER_IP = 16;
const qrCache = new Map<string, string>();
function qrSvg(text: string): string {
  let svg = qrCache.get(text);
  if (!svg) {
    const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
    const n = qr.modules.size;
    let path = '';
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.modules.get(y, x)) path += `M${x + 4} ${y + 4}h1v1h-1z`;
    svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 8} ${n + 8}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
    if (qrCache.size > 200) qrCache.clear();
    qrCache.set(text, svg);
  }
  return svg;
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

function sendFile(res: ServerResponse, body: Buffer, type: string, cache: string) {
  res.writeHead(200, { 'content-type': type, 'cache-control': cache, ...SECURITY_HEADERS });
  res.end(body);
}

function redirect(res: ServerResponse, to: string) {
  res.writeHead(301, { location: to, ...SECURITY_HEADERS });
  res.end();
}
