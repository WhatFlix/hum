import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { copyDurable, readJsonSafe, writeFileAtomic } from './safefile.ts';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ADDRESS_PREFIX, STEPS, TEST_CHAIN, COIN, COINBASE_MATURITY, POW, COIN_NAME, POCKET_HOME, DEFAULT_P2P_PORT, DEFAULT_PORT, HALVING_INTERVAL, MAX_MEMO_LENGTH, MAX_PENDING_PER_SENDER, TARGET_BLOCK_TIME, TICKER } from './config.ts';
import { blockReward, Chain } from './chain.ts';
import { normalizePeer, P2P } from './p2p.ts';
import { difficultyForBits, targetHex, type Block } from './block.ts';
import { addressFromPublicKey, BURN_ADDRESS, isValidAddress, SIGNATURE_BYTES, SIGNATURE_SCHEME } from './crypto.ts';
import { COINBASE, formatCoins, parseCoins, signTx, txId, type Tx } from './tx.ts';
import { LockedError, Wallet } from './wallet.ts';
import QRCode from 'qrcode';
import { claimMemo, cleanMotto, isAvatar, MOTTO_MAX, NAME_PRICE, NAME_RE, NameIndex, profile } from './social.ts';
import { cleanIp, isLoopback } from './netguard.ts';
import { PortMapper } from './upnp.ts';
import { makeSharePackage } from './share.ts';
import { execFile } from 'node:child_process';
import { DEFAULT_DATA_DIR, findOldHumData, prepareDataDir } from './paths.ts';
import { Pocket } from './pocket.ts';
import { Pool } from './pool.ts';
import { cleanSealText, findSeal, parseSealCode, sealCode, SealBook, sealedAt, sealMark, sealName, SEAL_SETTLE, SEAL_TEXT_MAX, textFingerprint } from './seal.ts';
import { Watch } from './watch.ts';
import { counterSign, inviteSheet } from './kit.ts';
import { checkOffer, confirmationsFor, endMemo, offerMemo, PerkIndex } from './perks.ts';
import { isSale, recentSales } from './sales.ts';
import { waitLeft } from './clock.ts';
import { betTerms, dealTerms, groupTerms, parseStep, tooLate, wayBlocked, type Pot, type Step } from './pots.ts';
import { checkRules, DEFAULT_RULES, leaving, OVER_LIMIT, roomLeft, rulesOf, settles as endsAsked, STOP_FEE, type Asked } from './safe.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({
  options: {
    port: { type: 'string', default: String(DEFAULT_PORT) },
    data: { type: 'string', default: DEFAULT_DATA_DIR },
    'p2p-port': { type: 'string', default: String(DEFAULT_P2P_PORT) }, // 0 = no networking
    'p2p-host': { type: 'string', default: '::' }, // all addresses, IPv4 and IPv6
    peers: { type: 'string', default: '' }, // comma-separated host:port list to connect to
    solo: { type: 'boolean', default: false }, // mine even before joining the real chain: only for throwaway test chains
    'phone-port': { type: 'string', default: String(DEFAULT_PORT + 2) }, // password-protected dashboard for phones on your Wi-Fi; 0 = off
  },
});
const port = Number(args.port);

prepareDataDir(args.data!);
const backupDir = join(args.data!, 'backups');
const COPY_NAMES = ['blocks-copy-1.jsonl', 'blocks-copy-2.jsonl'];
restoreChainIfMissing();
console.log(`Loading ${COIN_NAME} chain from ${args.data} ...`);
const chain = loadChain();
const wallet = new Wallet(join(args.data!, 'wallet.json'));
const seen = (address: string) => chain.accounts.has(address);
/** Looks for coins on more of the phrase's addresses. A wallet that can't be saved now must never stop the node. */
function findCoins() {
  try {
    if (wallet.rescan(seen)) console.log('Found coins on more of your recovery-phrase addresses');
  } catch (e) {
    console.error(`Found coins on more of your recovery-phrase addresses, but the wallet could not be saved: ${(e as Error).message}. Trying again in 10 minutes.`);
  }
}
findCoins();
setInterval(findCoins, 10 * 60_000).unref();
/** Whether this wallet's own 24 words can rebuild a key: not one made at random, or from other words restored beside them. */
const covered = (k: { phrase?: number }) => k.phrase === 0;
/** What the dashboard says about the wallet's files. */
const walletWarnings = () => [...wallet.notices, ...(wallet.twinStuck ? ["The wallet's second copy (wallet.json.bak) couldn't be updated, so it's out of date. Another program may have it open, or the disk may be full. Groat tries again each time the wallet is saved."] : [])];

// ---- automatic chain copies ------------------------------------------------------------
// If nobody else runs a node, this PC's blocks.jsonl is the only copy of everyone's balances. Two copies
// are kept in backups/, refreshed in turn every 3 hours, and used if blocks.jsonl ever goes missing.


function chainCopies(): string[] {
  return COPY_NAMES.map((f) => join(backupDir, f)).filter((f) => existsSync(f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

function restoreChainIfMissing() {
  const live = join(args.data!, 'blocks.jsonl');
  if (existsSync(live) && statSync(live).size > 0) return;
  const copy = chainCopies()[0];
  if (!copy) return;
  copyDurable(copy, live);
  console.log(`blocks.jsonl was missing: restored the chain from ${copy}`);
}

/** Loads the chain. If its file was damaged and one of our own copies holds more of the chain, that copy is used instead. */
function loadChain(): Chain {
  const c = new Chain(args.data!);
  if (!c.damaged) return c;
  const live = join(args.data!, 'blocks.jsonl');
  const trial = join(args.data!, 'chain-check');
  let best = c;
  try {
    for (const copy of chainCopies()) {
      if (existsSync(live) && statSync(copy).size <= statSync(live).size) continue;
      rmSync(trial, { recursive: true, force: true });
      mkdirSync(trial, { recursive: true });
      copyDurable(copy, join(trial, 'blocks.jsonl'));
      if (new Chain(trial).totalWork <= best.totalWork) continue; // every block in it is checked again here
      copyDurable(join(trial, 'blocks.jsonl'), live);
      best = new Chain(args.data!);
      console.log(`Used the copy of the chain in ${copy} instead: it goes up to #${best.height}`);
    }
  } catch (e) {
    console.error(`Could not use the copies of the chain in ${backupDir}: ${(e as Error).message}`);
    best = new Chain(args.data!);
  }
  try { rmSync(trial, { recursive: true, force: true }); } catch { /* tidied up next time */ }
  return best;
}

function copyChain() {
  try {
    const live = join(args.data!, 'blocks.jsonl');
    if (!existsSync(live)) return;
    const copies = COPY_NAMES.map((f) => join(backupDir, f));
    const age = (f: string) => (existsSync(f) ? statSync(f).mtimeMs : 0);
    if (Date.now() - Math.max(age(copies[0]), age(copies[1])) < 3 * 3600_000) return;
    // A copy that holds more than the chain in use is kept: the chain may have lost blocks to damage.
    const size = statSync(live).size;
    const target = copies.filter((f) => !existsSync(f) || statSync(f).size <= size).sort((a, b) => age(a) - age(b))[0];
    if (target) copyDurable(live, target);
  } catch (e) {
    console.error(`Could not copy the chain to backups: ${(e as Error).message}`);
  }
}
setTimeout(copyChain, 60_000).unref();
setInterval(copyChain, 15 * 60_000).unref();
const names = new NameIndex(chain);
let profileCache: { key: string; value: unknown } | null = null;

/** "@name" or an address -> address. */
function resolveRecipient(to: unknown): string {
  const t = String(to ?? '').trim();
  if (t.startsWith('@')) {
    const n = names.lookup(t);
    if (!n) throw new HttpError(400, `nobody has claimed ${t.toLowerCase()} yet`);
    return n.address;
  }
  if (!isValidAddress(t)) throw new HttpError(400, 'recipient address is invalid (check for typos)');
  return t;
}

const MIN_FEE = 10_000; // 0.0001

const qrSvg = (text: string, dark = '#06070b') => QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark, light: '#ffffff' } });

/** Where phones open the pocket wallet. The internet (IPv6) address works at home and away. */
/** The Cloudflare tunnel's public https address, when the background runner has one open (daemon.ts). */
function tunnelUrl(): string | null {
  try {
    const t = JSON.parse(readFileSync(join(args.data!, 'tunnel.json'), 'utf8'));
    return typeof t?.url === 'string' && /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(t.url) ? t.url : null;
  } catch { return null; }
}

async function pocketLinks() {
  await p2p.v6Ready;
  if (!p2p.enabled) return { enabled: false, url: null, internet: null, home: null, tunnel: false, openToInternet: settings.openToInternet, svg: '' };
  const tunnel = settings.openToInternet ? tunnelUrl() : null;
  // Through a tunnel (https), phones use the wallet's permanent home, connected to this node: the tunnel's link
  // changes when the PC restarts, but the home's doesn't, so wallets made there never need restoring.
  // Without one there is no link for away from home: a wallet page sent across the internet over plain http
  // could be changed on the way by anyone in between, and that page holds the keys.
  const internet = tunnel ? `${POCKET_HOME}#node=${encodeURIComponent(tunnel)}` : null;
  const home = p2p.publicAddresses().map((a) => `http://${a}/wallet/`)[0] ?? null;
  const url = internet ?? home;
  return {
    enabled: true, url, internet, home, tunnel: !!tunnel, openToInternet: settings.openToInternet,
    svg: url ? await qrSvg(url) : '', homeSvg: home && home !== url ? await qrSvg(home) : '',
  };
}

/** Printable starter kits (kit.ts), made on the PC only. */
async function kitPage(path: string, url: URL): Promise<string | null> {
  const shop = wallet.main.address;
  const name = names.nameOf(shop)?.name ?? null;
  if (path === '/kit/counter') {
    const title = (url.searchParams.get('title') ?? '').trim().slice(0, 40) || (name ? `@${name}` : 'Our shop');
    return counterSign({ title, address: shop, name, payQr: await qrSvg(`groat:${shop}`, '#15131c'), perks: perks.forShop(shop, true) });
  }
  if (path === '/kit/invite') {
    const p = await pocketLinks();
    let nodeAddress: string | null = null;
    if (p2p.enabled) {
      if (settings.openToInternet) {
        const ip = mapper.status.state === 'open' && !mapper.status.cgnat ? mapper.status.externalIp : p2p.publicIp;
        nodeAddress = ip && !ip.includes(':') ? `${ip}:${p2p.port}` : (p2p.ipv6Addresses()[0] ?? null);
      } else nodeAddress = p2p.publicAddresses()[0] ?? null;
    }
    return inviteSheet({ from: name, pocketUrl: p.url, pocketQr: p.url ? await qrSvg(p.url, '#15131c') : '', internet: !!p.internet, nodeAddress });
  }
  return null;
}

/** Saved payments that don't fit the chain yet (see retryEarly). */
let early: unknown[] = [];
/** For each till request, the sales made before it; and for payments matched by amount alone, the request each one settles. */
const earlierSales = new Map<string, { before: Set<string>; height: number; time: number }>();
const settles = new Map<string, string>();

function shopView(tx: Tx, height?: number) {
  const from = addressFromPublicKey(tx.from);
  return { txid: txId(tx), height: height ?? null, time: height === undefined ? null : chain.blocks[height].header.time, from, fromName: names.nameOf(from)?.name ?? null, amount: tx.amount, memo: tx.memo };
}

function sendFrom(key: (typeof wallet.keys)[number], to: string, amount: number, fee: number, memo: string, byOwner = true, keep: (txid: string) => void = () => {}, step?: Step) {
  if (wallet.locked) throw new LockedError();
  const tx = signTx({ from: key.publicKey, to, amount, fee, nonce: step && endsAsked(step) ? 0 : chain.pendingNonce(key.address), memo, ...(step ? { step: JSON.stringify(step) } : {}) }, key);
  keep(txId(tx)); // before it's sent: see SealBook.make
  const r = chain.submitTx(tx);
  if ('error' in r) throw new HttpError(400, r.error);
  // The owner may have paid again what one of these would pay.
  if (byOwner) early = early.filter((t: any) => t?.from !== key.publicKey);
  p2p.broadcastTx(tx);
  return r.txid;
}
console.log(`Chain height ${chain.height}, tip ${chain.tip.hash.slice(0, 16)}...`);

// Seed nodes: well-known nodes a new node dials first (seeds.json next to package.json).
// Anyone who runs a node that stays online can be a seed: add "their.ip.or.name:7778" there.
function loadSeeds(): string[] {
  try {
    const list = JSON.parse(readFileSync(join(root, 'seeds.json'), 'utf8'));
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && normalizePeer(x)) : [];
  } catch {
    return [];
  }
}
/** Browsers share cookies between ports, so signing in to one chain would sign a phone out of the other. */
const SESSION_COOKIE = TEST_CHAIN ? 'clc_session_test' : 'clc_session';

// ---- protected accounts and pots (test chain only: safe.ts, pots.ts) ----
const STEP_COST = STOP_FEE; // 0.0001
function ownKey(address: unknown) {
  const k = wallet.get(String(address ?? ''));
  if (!k) throw new HttpError(400, 'choose one of your own addresses');
  return k;
}
const PEOPLE: Record<string, string> = { other: 'the other person', referee: 'the referee', guard: 'the guard', refuge: 'the safe place', heir: 'the heir', of: 'the account', to: 'where the coins go' };
function someone(v: unknown, what: string): string {
  const s = String(v ?? '').trim();
  // Only with the @: a plain "Bob" must never quietly become a stranger who has claimed that name.
  const a = isValidAddress(s) ? s : s.startsWith('@') ? names.lookup(s)?.address : undefined;
  if (!a) throw new HttpError(400, `${PEOPLE[what]}: choose somebody, or paste a full address or an @name`);
  return a;
}
function wholeSeconds(v: unknown): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(400, 'choose how long to wait');
  return n;
}
function sendStep(from: ReturnType<typeof ownKey>, step: Step, amount = 0, memo = '', keep?: (txid: string) => void) {
  try { return sendFrom(from, from.address, amount, STEP_COST, memo, true, keep, step); } catch (e: any) {
    if (e?.message !== OVER_LIMIT) throw e;
    const a = chain.accounts.get(from.address), { limit, wait } = rulesOf(a);
    const minutes = Math.ceil((a?.safe ? waitLeft(a.safe.from, chain.nextMoment(), wait) : 0) / 60);
    throw new HttpError(400, `this account may only send ${formatCoins(limit)} ${TICKER} at once, and has ${formatCoins(canGo(from.address))} left for now.${minutes ? ` The rest comes back in about ${minutes} minute${minutes === 1 ? '' : 's'}.` : ''} To put more in, raise its limit first`);
  }
}
/** What can go right now, its fee taken off and what already waits for a block too. */
function canGo(address: string): number {
  const a = chain.accounts.get(address), key = wallet.get(address);
  let out = 0;
  for (const t of chain.mempool.values()) if (t.from === key?.publicKey) out += t.amount + t.fee;
  return Math.max(0, Math.min(roomLeft(a, chain.nextMoment()), (a?.balance ?? 0) - maturingOf(address)) - out - STEP_COST);
}

/** What this computer asked for itself. Anything else waiting to leave one of its accounts was asked for by somebody else. */
const askedFile = join(args.data!, 'asked.json');
let askedHere = new Set<string>(STEPS ? readJsonSafe<string[]>(askedFile, []).value : []);
function ours(id: string) {
  askedHere = new Set([...askedHere].slice(-500)).add(id);
  writeFileAtomic(askedFile, JSON.stringify([...askedHere]));
}
/** Noted before it's sent: what isn't noted would raise an alarm, and not leave by itself. */
const askFrom = (key: ReturnType<typeof ownKey>, step: Step, o: { strange?: boolean; memo?: string } = {}) => sendStep(key, step, 0, o.memo, o.strange ? undefined : ours);
/** What was asked for here and has waited long enough goes out by itself. */
function finishAsked() {
  if (wallet.locked) return;
  const now = chain.nextMoment();
  for (const k of wallet.keys) for (const a of chain.accounts.get(k.address)?.safe?.asked ?? []) {
    if (!askedHere.has(a.id) || waitLeft(a.at, now, a.wait)) continue;
    try { sendStep(k, { do: 'finish', of: k.address, id: a.id }); } catch { /* already on its way */ }
  }
}
if (STEPS) setInterval(finishAsked, 5_000).unref();

const askedView = (a: Asked, own: boolean) => ({ id: a.id, to: a.to ?? null, amount: a.amount ?? null, rules: a.rules ?? null, left: waitLeft(a.at, chain.nextMoment(), a.wait), strange: own && !askedHere.has(a.id) });
function safeView(address: string) {
  const a = chain.accounts.get(address), now = chain.nextMoment(), rules = rulesOf(a);
  return { rules, isDefault: !a?.safe?.rules, unused: !a?.nonce && !chain.pendingNonce(address), canGo: canGo(address), leaving: leaving(a), asked: (a?.safe?.asked ?? []).map((x) => askedView(x, true)),
    heirIn: rules.heir ? waitLeft(a!.safe!.seen!, now, rules.heirAfter) : null };
}
/** Other people's accounts that one of ours is a guard or the heir of. */
function lookingAfter() {
  const now = chain.nextMoment(), out = [];
  for (const [address, a] of chain.accounts) {
    const r = a.safe?.rules;
    if (!r) continue;
    const guard = r.guards.find((g) => wallet.get(g)), heir = wallet.get(r.heir)?.address;
    if (guard || heir) out.push({ address, guard: guard ?? null, heir: heir ?? null, refuge: r.refuge, balance: a.balance + leaving(a), asked: a.safe!.asked.map((x) => askedView(x, false)), heirIn: heir ? waitLeft(a.safe!.seen!, now, r.heirAfter) : null });
  }
  return out;
}
/** Every open pot one of our addresses has a part in, then the newest others. */
function potsToShow(): [string, Pot][] {
  const mine = wallet.keys.map((k) => k.address);
  const ours: [string, Pot][] = [], rest: [string, Pot][] = [];
  for (const e of [...chain.pots].reverse()) {
    const [, { terms: t, closed, given }] = e;
    const named = mine.some((a) => given.some(([g]) => g === a) || (t.from !== 'anyone' && t.from.includes(a)) || t.ways.some((w) => w.to === a || (w.by !== 'anyone' && w.by.includes(a))));
    if (named && !closed) ours.push(e);
    else if (rest.length < 100) rest.push(e);
  }
  return [...ours, ...rest];
}
function potView(id: string, p: Pot) {
  const now = chain.nextMoment();
  const mine = wallet.keys.map((k) => k.address);
  const t = p.terms, late = tooLate(p, now);
  return {
    id, kind: t.kind, note: t.note, balance: p.balance, least: t.least, even: !!t.even, goal: t.goal ?? null, given: p.given,
    closed: p.closed ? { way: p.closed.way } : null, late, joinLeft: t.until === undefined || late ? null : waitLeft(p.opened, now, t.until),
    canPut: p.closed || late || (t.even && p.given.length === t.from.length) ? [] : mine.filter((a) => (t.from === 'anyone' || t.from.includes(a)) && !(t.even && p.given.some(([g]) => g === a))),
    ways: t.ways.map((w, i) => ({ ...w, left: w.wait === undefined ? 0 : waitLeft(p.opened, now, w.wait), canTake: mine.filter((a) => !wayBlocked(p, i, a, now)) })),
  };
}
const perks = new PerkIndex(chain);
const seals = new SealBook(join(args.data!, 'seals.json'), { locked: () => wallet.locked, key: () => wallet.secretsKey() });
const watch = new Watch(chain);
watch.onNotable = (n) => {
  console.log(`Chain watch: ${n.depth} block(s) after #${n.fork} were replaced by a branch with more work; ${n.reversed.length} payment(s) did not survive`);
  for (const p of n.reversed) if (wallet.get(p.to)) console.log(`Chain watch: a payment of ${formatCoins(p.amount)} ${TICKER} to you (${p.txid.slice(0, 16)}...) was taken back`);
};
/** Mining waits until this node has the real chain (see Chain.joiningUntil). */
const joiningUntil = () => (args.solo ? 0 : chain.joiningUntil);
const pocket = new Pocket(chain, names, perks);
pocket.joiningUntil = joiningUntil;
pocket.onBlockFound = () => p2p.broadcastBlock(chain.tip);

// The phone pool (pool.ts): off until the owner switches it on, because it pays phones from the mining address.
const pool = new Pool({
  chain,
  file: join(args.data!, 'pool.json'),
  address: () => wallet.main.address,
  pay: (to, amount, fee, memo) => sendFrom(wallet.main, to, amount, fee, memo, false),
  ready: () => !wallet.locked,
  log: (m) => console.log(m),
});
pocket.pool = pool;
pocket.poolAddress = () => wallet.main.address;
setInterval(() => {
  try {
    pool.tick(chain.activeMiners().filter((m) => !m.device.startsWith('Phone')));
  } catch (e: any) {
    console.log(`Pool: ${e?.message ?? e}`);
  }
}, 2000).unref();
const p2p = new P2P(chain, {
  pages: pocket,
  host: args['p2p-host']!,
  port: Number(args['p2p-port']),
  dataDir: args.data!,
  seeds: [...loadSeeds(), ...args.peers!.split(',').filter(Boolean)],
});
// Payments still waiting to confirm survive a restart (sent on to other nodes again once they connect).
const waitingFile = join(args.data!, 'waiting.json');
/** Payments that don't fit the chain yet, because it's still getting back blocks a power cut lost. Tried again for an hour. */
const retryEarly = () => {
  early = early.filter((tx) => {
    try {
      const r = chain.submitTx(tx);
      if ('txid' in r) p2p.broadcastTx(chain.mempool.get(r.txid)!);
      if ('txid' in r) return false;
      // What it stops or finishes isn't back yet either, or its wait isn't over again (test chain).
      if (STEPS && /not waiting|wait is not over/.test(r.error)) return process.uptime() < 3600;
      if (!/nonce|funds/i.test(r.error)) return false;
      const { from, nonce } = tx as Tx;
      return nonce >= chain.pendingNonce(addressFromPublicKey(from)) && process.uptime() < 3600; // a used nonce never fits again
    } catch { return false; } // damaged
  });
};
{
  const { value } = readJsonSafe<unknown>(waitingFile, []);
  if (Array.isArray(value)) early = value;
  retryEarly();
  if (STEPS) retryEarly(); // a stop may have been saved ahead of what it stops
}
let savedWaiting: string | null = null, retriedAt = chain.tip.hash;
const saveWaiting = () => {
  if (early.length && chain.tip.hash !== retriedAt) { retriedAt = chain.tip.hash; retryEarly(); }
  // At most 500, this wallet's own first: a flood of strangers' payments mustn't keep the disk busy.
  const own: Tx[] = [], others: Tx[] = [];
  for (const tx of chain.mempool.values()) (wallet.get(addressFromPublicKey(tx.from)) ? own : others).push(tx);
  const keep = [...early, ...own, ...others].slice(0, 500);
  const text = JSON.stringify(keep);
  if (text === savedWaiting) return;
  try { writeFileAtomic(waitingFile, text); savedWaiting = text; } catch { /* disk full: next time */ }
};
setInterval(saveWaiting, 10_000).unref();
p2p.start();

// Settings changed from the dashboard (kept in data/settings.json).
const settingsFile = join(args.data!, 'settings.json');
const settings = {
  miningPower: TEST_CHAIN ? 25 : 100, // % of the time the miner works: 0 = paused
  miningDevice: (TEST_CHAIN ? 'cpu' : 'gpu') as 'cpu' | 'gpu' | 'both', // what mines: the processor, the graphics card (if there is one), or both. The test chain stays out of the real one's way
  openToInternet: false, // ask the router (UPnP) to forward the P2P port so internet peers can connect
  motto: '', // struck into every block this node's miners find
  upnpPermanent: false, // the router made a forward that never expires: remove it if we start up closed
};
{
  const { value, restored } = readJsonSafe<Partial<typeof settings>>(settingsFile, {});
  Object.assign(settings, value);
  if (restored) console.log(`Settings file was damaged (probably a power cut); restored from ${restored}`);
}
settings.motto = cleanMotto(settings.motto);
pocket.motto = () => settings.motto;
const saveSettings = () => writeFileAtomic(settingsFile, JSON.stringify(settings, null, 2), { backup: true });

// Router port forwarding: only ever the P2P port, only while switched on.
const mapper = new PortMapper(Number(args['p2p-port']));
p2p.allowInternet = settings.openToInternet;
const rememberPermanent = () => { if (mapper.permanent !== !!settings.upnpPermanent) { settings.upnpPermanent = mapper.permanent; saveSettings(); } };
if (settings.openToInternet && p2p.enabled) void mapper.open().then(rememberPermanent);
// The PC lost power while a permanent forward was open: it's still on the router, so take it off.
else if (settings.upnpPermanent) void mapper.removeLeftover().then((gone) => { if (!gone) return; settings.upnpPermanent = false; saveSettings(); });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) {
  process.on(sig, () => {
    try { pool.flush(); } catch { /* best effort */ }
    saveWaiting();
    const done = () => process.exit(0);
    if (mapper.mapped) void mapper.close().finally(done);
    else done();
    setTimeout(done, 3000).unref();
  });
}

// Hashrate samples for the dashboard charts: one every 5 s, last hour kept.
const history: { t: number; miner: number; network: number; height: number }[] = [];
setInterval(() => {
  history.push({
    t: Date.now(),
    miner: chain.activeMiners().reduce((s, m) => s + m.hashrate, 0),
    network: chain.networkHashrate(),
    height: chain.height,
  });
  if (history.length > 720) history.shift();
}, 5_000);

// ---- view helpers --------------------------------------------------------------

/** What a step did: to whose account, whose balance changed by how much, and for `stop` and `finish`, what had been asked for. */
function stepView(tx: Tx, id: string) {
  const step = parseStep(tx.step!) as any;
  const at = step.id ? chain.txIndex.get(step.id) : undefined;
  const asked = step.do === 'ask' ? step : at ? parseStep(chain.txAt(at.height, at.index)!.step!) as any : null;
  return { step: step.do, of: step.of ?? null, sum: asked?.amount ?? null, whom: asked?.to ?? null, moves: chain.moves.get(id) ?? null };
}
function txView(tx: Tx, location?: { height: number; index: number }) {
  return {
    txid: txId(tx),
    from: tx.from === COINBASE ? COINBASE : addressFromPublicKey(tx.from),
    to: tx.to,
    amount: tx.amount,
    fee: tx.fee,
    nonce: tx.nonce,
    memo: tx.memo,
    ...(tx.step === undefined ? {} : stepView(tx, txId(tx))),
    signature: tx.from === COINBASE ? null : { scheme: SIGNATURE_SCHEME, bytes: SIGNATURE_BYTES },
    height: location?.height ?? null,
    confirmations: location ? chain.height - location.height + 1 : 0,
    time: location ? chain.blocks[location.height].header.time : null,
  };
}

function blockSummary(b: Block) {
  return {
    height: b.height,
    hash: b.hash,
    time: b.header.time,
    txCount: chain.txCountAt(b.height),
    miner: chain.coinbaseAt(b.height).to,
    reward: chain.coinbaseAt(b.height).amount,
    motto: b.height ? cleanMotto(chain.coinbaseAt(b.height).memo) : '',
    difficulty: difficultyForBits(b.header.bits),
  };
}

function blockDetail(b: Block) {
  return {
    ...blockSummary(b),
    header: { ...b.header, target: targetHex(b.header.bits) },
    confirmations: chain.height - b.height + 1,
    txs: b.txs.map((tx, index) => txView(tx, { height: b.height, index })),
  };
}

/** Latest 100 txs for an address. With skipRewards, block rewards are left out (they arrive every few seconds). */
function addressView(address: string, skipRewards = false) {
  const acct = chain.accounts.get(address) ?? { balance: 0, nonce: 0 };
  const locs = chain.addressIndex.get(address) ?? [];
  const history = [];
  for (let i = locs.length - 1; i >= 0 && history.length < 100; i--) {
    const loc = locs.at(i)!;
    if (skipRewards && loc.index === 0 && loc.height > 0) continue;
    const tx = chain.txAt(loc.height, loc.index)!;
    history.push(txView(tx, loc));
  }
  const pending = [...chain.mempool.values()]
    .filter((tx) => tx.to === address || addressFromPublicKey(tx.from) === address)
    .map((tx) => txView(tx));
  return { address, balance: acct.balance, maturing: maturingOf(address), nonce: acct.nonce, mine: !!wallet.get(address), pending, history };
}

/** The part of an address's balance that was mined too recently to spend. */
const maturingOf = (address: string) => Math.min(chain.accounts.get(address)?.balance ?? 0, chain.maturing(address));

function findBlock(id: string): Block | undefined {
  if (/^\d+$/.test(id)) return chain.blocks[Number(id)];
  const h = chain.heightOf.get(id);
  return h === undefined ? undefined : chain.blocks[h];
}

// ---- routes --------------------------------------------------------------------

type Handler = (body: any, url: URL) => unknown;
const routes: Record<string, Handler> = {
  'GET /api/info': () => {
    const miners = chain.activeMiners();
    return {
      pid: process.pid, // so Stop knows this is the node it started (see daemon.ts)
      coin: COIN_NAME,
      ticker: TICKER,
      unit: COIN,
      height: chain.height,
      tipHash: chain.tip.hash,
      tipTime: chain.tip.header.time,
      difficulty: difficultyForBits(chain.expectedBits(chain.height + 1)),
      nextReward: blockReward(chain.height + 1),
      halvingInterval: HALVING_INTERVAL,
      supply: chain.supply,
      mempool: chain.mempool.size,
      targetBlockTime: TARGET_BLOCK_TIME,
      averageBlockTime: chain.averageBlockTime(),
      networkHashrate: chain.networkHashrate(),
      miners,
      maxMemo: MAX_MEMO_LENGTH,
      maxMotto: MOTTO_MAX,
      maturity: COINBASE_MATURITY,
      signatureScheme: SIGNATURE_SCHEME,
      proofOfWork: `${POW.algorithm} · ${POW.memoryKiB / 1024} MiB per guess`,
      addressPrefix: ADDRESS_PREFIX,
      steps: STEPS,
      miningPower: settings.miningPower,
      joiningUntil: joiningUntil(),
      clockAhead: p2p.clockAhead(),
      rewardAddress: wallet.main.address,
      miningDevice: settings.miningDevice,
      peers: p2p.list().filter((p) => p.connected).length,
      p2pEnabled: p2p.enabled,
      p2pAddresses: p2p.publicAddresses(),
    };
  },
  'GET /api/history': () => history,
  /** The chain watch (watch.ts): forks, payments taken back, who mines, and the next upgrade. */
  'GET /api/watch': () => {
    const r = watch.report(new Set(wallet.keys.map((k) => k.address)), p2p.list());
    return { ...r, miners: r.miners.map((m) => ({ ...m, name: names.nameOf(m.address)?.name ?? null })) };
  },
  /** Mottoes struck lately, newest first, one line per miner and motto. */
  'GET /api/mottoes': () => {
    const out = new Map<string, { motto: string; miner: string; name: string | null; height: number; time: number; blocks: number }>();
    for (let h = chain.height; h > 0 && h > chain.height - 17_280; h--) {
      const cb = chain.coinbaseAt(h);
      const motto = cb.memo ? cleanMotto(cb.memo) : '';
      if (!motto) continue;
      const key = `${cb.to} ${motto}`;
      const seen = out.get(key);
      if (seen) seen.blocks++;
      else if (out.size < 30) out.set(key, { motto, miner: cb.to, name: names.nameOf(cb.to)?.name ?? null, height: h, time: chain.blocks[h].header.time, blocks: 1 });
    }
    return [...out.values()];
  },
  'GET /api/settings': () => settings,
  'POST /api/settings': (body) => {
    if (body?.miningPower !== undefined) {
      const p = Number(body.miningPower);
      if (![0, 25, 50, 75, 100].includes(p)) throw new HttpError(400, 'mining power must be 0, 25, 50, 75 or 100');
      settings.miningPower = p;
      console.log(p ? `Mining power set to ${p}%` : 'Mining paused');
    }
    if (body?.miningDevice !== undefined) {
      if (!['cpu', 'gpu', 'both'].includes(body.miningDevice)) throw new HttpError(400, 'mining device must be cpu, gpu or both');
      settings.miningDevice = body.miningDevice;
      console.log(`Mining with: ${{ cpu: 'processor', gpu: 'graphics card', both: 'processor + graphics card' }[settings.miningDevice]}`);
    }
    if (body?.motto !== undefined) {
      settings.motto = cleanMotto(body.motto);
      console.log(settings.motto ? `Striking "${settings.motto}" into the blocks you mine` : 'No motto on the blocks you mine');
    }
    saveSettings();
    return settings;
  },
  'GET /api/network': () => ({
    p2pEnabled: p2p.enabled,
    port: p2p.port,
    homeAddresses: p2p.publicAddresses(),
    ipv6: p2p.ipv6Addresses(),
    openToInternet: settings.openToInternet,
    router: mapper.status,
    publicIp: mapper.status.externalIp && !mapper.status.cgnat ? mapper.status.externalIp : p2p.publicIp,
    reach: p2p.reach,
    tunnel: settings.openToInternet ? tunnelUrl() : null,
    bans: p2p.bans.list().length,
    publicNode: p2p.publicNode(),
  }),
  // The pocket wallet (pocket.ts) runs on the network port. The phone should always open it from the same
  // address, because a browser keeps the wallet per address: the internet (IPv6) one works at home and away.
  'GET /api/pocket': () => pocketLinks(),
  'POST /api/network/internet': async (body) => {
    if (!p2p.enabled) throw new HttpError(400, 'networking is off (node started with --p2p-port 0)');
    settings.openToInternet = body?.on === true;
    p2p.allowInternet = settings.openToInternet;
    saveSettings();
    console.log(settings.openToInternet ? 'Opening to the internet (router port forward)...' : 'Closing to the internet');
    const router = settings.openToInternet ? await mapper.open() : await mapper.close();
    rememberPermanent();
    if (settings.openToInternet) setTimeout(() => void p2p.checkReach(), 3000);
    return { openToInternet: settings.openToInternet, router };
  },
  'POST /api/network/check': async () => ({ reach: await p2p.checkReach(), publicIp: p2p.publicIp }),
  'GET /api/peers': () => p2p.list(),
  'POST /api/peers': (body) => {
    const address = normalizePeer(body?.address);
    if (!address) throw new HttpError(400, 'enter a peer as host:port, e.g. 192.168.1.20:7778');
    if (!p2p.enabled) throw new HttpError(400, 'networking is off (node started with --p2p-port 0)');
    if (!p2p.addPeer(address, { source: 'manual' })) throw new HttpError(400, "can't add that address (peer list full, or it isn't a usable address)");
    return { address };
  },
  'POST /api/peers/remove': (body) => {
    p2p.removePeer(String(body?.address ?? ''));
    return { ok: true };
  },
  'GET /api/blocks': (_b, url) => {
    const limit = Math.min(100, Number(url.searchParams.get('limit') ?? 20));
    const from = Math.min(chain.height, Number(url.searchParams.get('from') ?? chain.height));
    const out = [];
    for (let h = from; h >= 0 && out.length < limit; h--) out.push(blockSummary(chain.blocks[h]));
    return out;
  },
  'GET /api/mempool': () => [...chain.mempool.values()].map((tx) => txView(tx)),
  'POST /api/tx': (body) => {
    const r = chain.submitTx(body);
    if ('error' in r) throw new HttpError(400, r.error);
    p2p.broadcastTx(chain.mempool.get(r.txid)!);
    return r;
  },

  // Built-in wallet
  'GET /api/wallet': () =>
    wallet.keys.map((k) => ({ label: k.label, address: k.address, balance: chain.accounts.get(k.address)?.balance ?? 0, maturing: maturingOf(k.address), ...(STEPS ? { leaving: leaving(chain.accounts.get(k.address)), strange: safeView(k.address).asked.filter((a) => a.strange).length } : {}), otherWords: (k.phrase ?? 0) > 0, recoverable: covered(k), main: k === wallet.main })),

  // Backup status is safe for phones too; the phrase and backup files are PC-only (see handle()).
  'GET /api/backup': () => {
    const walletCopies = existsSync(backupDir) ? readdirSync(backupDir).filter((f) => /^wallet-.*\.json$/.test(f)).sort() : [];
    const copies = chainCopies();
    return {
      phraseConfirmed: wallet.phraseConfirmed ?? null,
      password: wallet.hasPassword,
      locked: wallet.locked,
      oldKeys: wallet.keys.filter((k) => !covered(k)).map((k) => ({ label: k.label, address: k.address, balance: (chain.accounts.get(k.address)?.balance ?? 0) - maturingOf(k.address) })),
      mainAddress: wallet.main.address,
      warnings: walletWarnings(),
      dataDir: args.data,
      walletCopies: walletCopies.length,
      lastChainCopy: copies[0] ? new Date(statSync(copies[0]).mtimeMs).toISOString() : null,
      peers: p2p.list().filter((p: any) => p.connected).length,
    };
  },
  'GET /api/wallet/stats': () => {
    const day = chain.minedSince(new Set(wallet.keys.map((k) => k.address)), Math.floor(Date.now() / 1000) - 86_400);
    return { mined24h: day.blocks, earned24h: day.earned };
  },
  'POST /api/wallet/new': (body) => {
    const k = wallet.create(String(body?.label ?? ''));
    return { label: k.label, address: k.address };
  },
  'POST /api/wallet/send': (body) => {
    const key = wallet.get(body?.from);
    if (!key) throw new HttpError(400, 'that sending address is not in this wallet');
    const to = resolveRecipient(body?.to);
    const amount = parseCoins(body?.amount);
    const fee = parseCoins(body?.fee ?? '0.0001');
    if (amount === null || amount <= 0) throw new HttpError(400, 'enter an amount like 1.5');
    if (fee === null) throw new HttpError(400, 'enter a fee like 0.0001');
    let txid;
    try { txid = sendFrom(key, to, amount, fee, String(body?.memo ?? '')); } catch (e: any) {
      // More than the account may send at once: it's asked for instead, and leaves by itself after the wait.
      if (!STEPS || e?.message !== OVER_LIMIT) throw e;
      // It costs the fee now, and the same again when it leaves or is stopped. "Everything" has to leave room for both.
      const spendable = (chain.accounts.get(key.address)?.balance ?? 0) - maturingOf(key.address);
      const most = spendable - STEP_COST - STOP_FEE;
      const sum = amount + fee <= spendable && amount > most && most > 0 ? most : amount;
      txid = askFrom(key, { do: 'ask', to, amount: sum }, { memo: String(body?.memo ?? '') });
      return { txid, amount: formatCoins(sum), fee: formatCoins(STEP_COST + STOP_FEE), to, wait: rulesOf(chain.accounts.get(key.address)).wait };
    }
    return { txid, amount: formatCoins(amount), fee: formatCoins(fee), to };
  },

  // ---- shop: payment requests at the till, and perks (see perks.ts) ----
  'GET /api/shop': () => {
    const shop = wallet.main.address;
    const since = Date.now() / 1000 - 86400;
    const recent = recentSales(chain, shop, since);
    const pendingUses = [...chain.mempool.values()].filter((tx) => tx.to === shop)
      .map((tx) => ({ tx, v: perks.pendingUse(tx) })).filter((x) => x.v)
      .map(({ tx, v }) => ({ ...shopView(tx), perk: v!.perk.id, reward: v!.perk.reward, ok: v!.ok, reason: v!.reason ?? null }));
    const uses = perks.usesAt(shop, 15).map((u) => ({ ...u, customerName: names.nameOf(u.customer)?.name ?? null, time: chain.blocks[u.height].header.time }));
    return { address: shop, name: names.nameOf(shop)?.name ?? null, balance: chain.accounts.get(shop)?.balance ?? 0, todayTotal: recent.total, todayCount: recent.count, sales: recent.newest.map((x) => shopView(x.tx, x.height)), perks: perks.forShop(shop), uses, pendingUses };
  },
  /** A payment request for the till: amount, note and a short reference, as a QR code the pocket wallet can scan. */
  'POST /api/shop/request': async (body) => {
    // Customers' payments from just before this request belong to earlier sales, not this one.
    const amount = parseCoins(body?.amount);
    if (amount === null || amount <= 0) throw new HttpError(400, 'enter an amount like 2.5');
    const ref = Array.from(randomBytes(4), (b) => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[b % 31]).join('');
    const note = String(body?.note ?? '').trim().slice(0, MAX_MEMO_LENGTH - 6);
    const memo = note ? `${note} #${ref}` : `#${ref}`;
    const uri = `groat:${wallet.main.address}?amount=${formatCoins(amount)}&memo=${encodeURIComponent(memo)}`;
    const svg = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#06070b', light: '#ffffff' } });
    const before = new Set<string>();
    for (const t of chain.mempool.values()) if (isSale(t, wallet.main.address)) before.add(txId(t));
    for (let h = chain.height; h > 0 && h > chain.height - 60; h--) {
      if (chain.txCountAt(h) > 1) for (const t of chain.blocks[h].txs) if (isSale(t, wallet.main.address)) before.add(txId(t));
    }
    earlierSales.set(ref, { before, height: chain.height, time: Date.now() / 1000 });
    if (earlierSales.size > 200) earlierSales.delete(earlierSales.keys().next().value!);
    return { ref, amount, memo, uri, svg, since: Math.floor(Date.now() / 1000) };
  },
  /** Has the till's request been paid? Matches the reference in the note, or failing that the exact amount. */
  'GET /api/shop/watch': (_b, url) => {
    const shop = wallet.main.address;
    const ref = String(url.searchParams.get('ref') ?? '');
    const amount = Number(url.searchParams.get('amount'));
    const since = Number(url.searchParams.get('since') ?? 0) - 60;
    if (!/^[A-Z0-9]{4}$/.test(ref) || !Number.isSafeInteger(amount)) throw new HttpError(400, 'bad request');
    // By height, not by the clock: this PC's may run ahead of the miners'. (A request from before a restart goes by time.)
    const asked = earlierSales.get(ref);
    const fits = (h: number) => (asked ? h > asked.height - 10 : chain.blocks[h].header.time >= since);
    const byRef = (tx: Tx, _h?: number) => tx.memo.endsWith(`#${ref}`);
    // Without the reference, only a payment that came after the request and hasn't settled another one counts.
    const byAmount = (tx: Tx, h?: number) => {
      if (tx.amount !== amount || /#[A-Z0-9]{4}$/.test(tx.memo)) return false;
      const id = txId(tx);
      if (asked?.before.has(id) || (settles.get(id) ?? ref) !== ref) return false;
      // While this PC catches up, blocks from before the request arrive after it: an old payment of the same amount
      // mustn't count, unless it was seen waiting since the request. (Allowing for clocks a little apart.)
      if (asked && h !== undefined && !settles.has(id) && chain.blocks[h].header.time < asked.time - p2p.clockAhead() - 120) return false;
      settles.set(id, ref);
      if (settles.size > 1000) settles.delete(settles.keys().next().value!);
      return true;
    };
    for (const match of [byRef, byAmount]) {
      for (let h = chain.height; h > 0 && fits(h); h--) {
        const tx = chain.txCountAt(h) < 2 ? undefined : chain.blocks[h].txs.find((t) => isSale(t, shop) && match(t, h));
        if (!tx) continue;
        if (tx.amount < amount) return { status: 'short', payment: shopView(tx, h) };
        // Bigger payments wait a few blocks, so a payer can't take one back by mining a competing branch.
        const confirmations = chain.height - h + 1;
        const needed = confirmationsFor(amount, watch.deepest());
        return { status: confirmations >= needed ? 'paid' : 'confirming', confirmations, needed, payment: shopView(tx, h) };
      }
      const tx = [...chain.mempool.values()].find((t) => isSale(t, shop) && match(t));
      if (tx) return { status: 'arriving', payment: shopView(tx) };
    }
    return { status: 'waiting' };
  },
  'POST /api/shop/perk': (body) => {
    const stamps = Number(body?.stamps);
    const min = parseCoins(String(body?.min ?? '0') || '0');
    const reward = String(body?.reward ?? '').trim();
    const err = checkOffer(stamps, min ?? -1, reward);
    if (err) throw new HttpError(400, err);
    if (perks.forShop(wallet.main.address, true).length >= 5) throw new HttpError(400, 'a shop can run 5 perks at once: end one first');
    return { txid: sendFrom(wallet.main, wallet.main.address, 1, MIN_FEE, offerMemo(stamps, min!, reward)) };
  },
  'POST /api/shop/perk/end': (body) => {
    const p = perks.get(String(body?.id ?? ''));
    if (!p || p.shop !== wallet.main.address || p.ended !== null) throw new HttpError(400, 'no running perk with that id');
    return { txid: sendFrom(wallet.main, wallet.main.address, 1, MIN_FEE, endMemo(p.id)) };
  },

  // @names, levels and achievements (see social.ts)
  'GET /api/names': () => names.all().map(({ name, address, avatar }) => ({ name, address, avatar })),
  'GET /api/profile': () => {
    const addrs = wallet.keys.map((k) => k.address);
    const balance = addrs.reduce((t, a) => t + (chain.accounts.get(a)?.balance ?? 0), 0);
    const key = `${chain.tip.hash}|${chain.mempool.size}|${balance}`;
    if (profileCache?.key !== key) profileCache = { key, value: profile(chain, names, addrs, balance) };
    return profileCache.value;
  },
  'POST /api/names/claim': (body) => {
    const name = String(body?.name ?? '').replace(/^@/, '').toLowerCase();
    const avatar = String(body?.avatar ?? '🙂');
    if (!NAME_RE.test(name)) throw new HttpError(400, 'names are 3-15 letters, numbers or _');
    if (!isAvatar(avatar)) throw new HttpError(400, 'pick one emoji as your avatar');
    const key = wallet.keys[0];
    const owned = wallet.keys.map((k) => names.nameOf(k.address)).find(Boolean);
    const taken = names.lookup(name);
    if (taken && !wallet.get(taken.address)) throw new HttpError(400, `@${name} is taken, try another`);
    // Claim from the address that already holds a name (to change avatar or name), else the main one.
    const from = owned ? wallet.get(owned.address)! : key;
    const txid = sendFrom(from, BURN_ADDRESS, NAME_PRICE, parseCoins('0.0001')!, claimMemo(name, avatar));
    return { txid, name, avatar };
  },

  // Seals (seal.ts): the page sends a file's fingerprint, never the file.
  // Copy and Save proof need the codes, including on a signed-in phone. A password keeps them hidden until unlock.
  'GET /api/seals': () => {
    if (wallet.locked) return { seals: [], checkAt: p2p.publicNode()?.address ?? null, problem: 'unlock the wallet to see your seals', settle: SEAL_SETTLE };
    return {
      seals: seals.seals.map(({ secret, ...s }) => ({
        ...s, code: sealCode(s.txid, secret), ...(sealedAt(chain, s.txid) ?? { height: null, time: null, settled: false }), waiting: chain.mempool.has(s.txid),
      })).reverse(),
      checkAt: p2p.publicNode()?.address ?? null,
      problem: seals.problem,
      settle: SEAL_SETTLE,
    };
  },
  'POST /api/seals': (body) => {
    const text = body?.text === undefined ? undefined : cleanSealText(String(body.text));
    if (text !== undefined && (!text || text.length > SEAL_TEXT_MAX)) throw new HttpError(400, text ? `that's over ${SEAL_TEXT_MAX.toLocaleString('en-GB')} characters: save it as a file and seal that` : 'write something to seal first');
    const sha256 = text === undefined ? String(body?.sha256 ?? '') : textFingerprint(text);
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new HttpError(400, 'choose a file, or write something to seal');
    const fee = parseCoins('0.0001')!;
    /** Can this address pay for it, after what it already has waiting? */
    const canPay = (k: { address: string; publicKey: string }) => {
      const waiting = [...chain.mempool.values()].filter((t) => t.from === k.publicKey);
      return waiting.length < MAX_PENDING_PER_SENDER
        && (chain.accounts.get(k.address)?.balance ?? 0) - maturingOf(k.address) - waiting.reduce((sum, t) => sum + t.amount + t.fee, 0) >= fee + 1;
    };
    const from = [wallet.main, ...wallet.keys].find(canPay) ?? wallet.main;
    const name = text === undefined ? sealName(body?.name) : 'Message';
    let s;
    try {
      s = seals.make({ sha256, name, ...(text === undefined ? {} : { text }) }, (memo, keep) => { sendFrom(from, from.address, 1, fee, memo, true, keep); });
    } catch (e: any) {
      if (e instanceof HttpError || e instanceof LockedError) throw e;
      throw new HttpError(500, `not sealed: ${e?.message ?? e}`);
    }
    saveWaiting(); // now, not in a few seconds: a proof may be saved from this at once
    return { txid: s.txid, code: sealCode(s.txid, s.secret) };
  },
  'POST /api/seals/remove': (body) => {
    const txid = String(body?.txid ?? '');
    if (chain.txIndex.has(txid) || chain.mempool.has(txid)) throw new HttpError(400, 'this seal is in the chain, so its code is kept');
    seals.remove(txid);
    return { ok: true };
  },
  'POST /api/seals/check': (body) => {
    const code = parseSealCode(body?.code);
    if (!code) throw new HttpError(400, "that isn't a seal code: it's 97 characters long, with one dot. Check that all of it was copied");
    const sha256 = String(body?.sha256 ?? '');
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new HttpError(400, 'add the file or the message too: the code alone only says that something was sealed');
    const found = findSeal(chain, code.txid);
    if (!found) throw new HttpError(404, 'your node does not have that seal. It may be too new, or the code is wrong');
    return { ...found, matches: sealMark(sha256, code.secret) === found.mark, name: names.nameOf(found.by)?.name ?? null, mine: !!wallet.get(found.by) };
  },

  // Protected accounts (safe.ts) and pots (pots.ts): test chain only
  ...(STEPS ? {
    'GET /api/steps': () => ({
      me: wallet.keys.map((k) => ({ label: k.label, address: k.address, balance: chain.accounts.get(k.address)?.balance ?? 0, maturing: maturingOf(k.address), safe: safeView(k.address) })),
      height: chain.height, locked: wallet.locked,
      waiting: [...chain.mempool.values()].filter((t) => t.step !== undefined && wallet.keys.some((k) => k.publicKey === t.from)).map((t) => { const s: any = parseStep(t.step); return { do: s.do, id: s.id, on: s.pot ?? s.of ?? addressFromPublicKey(t.from) }; }), lookingAfter: lookingAfter(), pots: potsToShow().map(([id, p]) => potView(id, p)),
    }),
    'POST /api/safe/rules': (body: any) => {
      const from = ownKey(body?.from);
      const maybe = (k: string) => (String(body?.[k] ?? '').trim() ? someone(body[k], k) : '');
      const limit = parseCoins(body?.limit), guard = maybe('guard'), refuge = maybe('refuge'), heir = maybe('heir');
      if (!limit) throw new HttpError(400, 'enter how much may be spent without waiting');
      if (!guard !== !refuge) throw new HttpError(400, 'a guard and a safe place go together: fill in both, or neither');
      const rules = { limit, wait: wholeSeconds(body?.wait), guards: guard ? [guard] : [], refuge, heir, heirAfter: heir ? wholeSeconds(body?.heirAfter) : 0 };
      const bad = checkRules(rules, from.address);
      if (bad) throw new HttpError(400, bad);
      return { txid: askFrom(from, { do: 'rules', rules }), now: !chain.accounts.get(from.address)?.nonce && chain.pendingNonce(from.address) === 1 };
    },
    // `strange`: asks the way a thief on another computer would, to see what happens then.
    'POST /api/safe/ask': (body: any) => {
      const from = ownKey(body?.from), amount = parseCoins(body?.amount);
      if (!amount) throw new HttpError(400, 'enter how many coins');
      return { txid: askFrom(from, { do: 'ask', to: someone(body?.to, 'to'), amount }, { strange: body?.strange === true }) };
    },
    'POST /api/safe/act': (body: any) => {
      const from = ownKey(body?.from), act = body?.do;
      if (act === 'here') return { txid: sendStep(from, { do: 'here' }) };
      const of = someone(body?.of, 'of');
      if (act === 'rescue' || act === 'inherit') return { txid: sendStep(from, { do: act, of }) };
      if (act !== 'stop') throw new HttpError(400, 'unknown step');
      // Everything that waits there, or only the one named.
      const asked = (chain.accounts.get(of)?.safe?.asked ?? []).filter((a) => !body?.id || a.id === body.id);
      if (!asked.length) throw new HttpError(400, 'nothing is waiting there any more');
      const on = new Set([...chain.mempool.values()].filter((t) => t.step !== undefined).map((t) => parseStep(t.step) as any).filter((s) => s.do === 'stop').map((s) => s.id));
      if (asked.every((a) => on.has(a.id))) return { already: true };
      let txid, problem;
      for (const a of asked) try { txid = sendStep(from, { do: 'stop', of, id: a.id }); } catch (e) { problem = e; }
      if (!txid) throw problem;
      return { txid };
    },
    /** "Yes, this was me": after asked.json was lost, or with the same wallet on another computer. */
    'POST /api/safe/mine': (body: any) => {
      const id = String(body?.id ?? '');
      if (!wallet.keys.some((k) => chain.accounts.get(k.address)?.safe?.asked.some((a) => a.id === id))) throw new HttpError(400, 'that is not waiting any more');
      ours(id);
      return { ok: true };
    },
    'POST /api/pots/open': (body: any) => {
      const from = ownKey(body?.from), note = String(body?.note ?? '').trim().slice(0, 80);
      const who = (k: string) => someone(body?.[k], k);
      const amount = parseCoins(body?.amount);
      if (!amount) throw new HttpError(400, 'enter how many coins');
      const different = (...a: string[]) => {
        if (new Set(a).size !== a.length) throw new HttpError(400, 'these need to be different people');
      };
      const end = wholeSeconds(body?.end);
      let terms;
      if (body.kind === 'bet') {
        const b = who('other'), referee = who('referee'), join = wholeSeconds(body?.join);
        different(from.address, b, referee);
        if (join >= end) throw new HttpError(400, 'the time to join must be shorter than the time to decide');
        terms = betTerms({ a: from.address, b, referee, stake: amount, join, end, note });
      } else if (body.kind === 'deal') {
        const seller = who('other'), referee = String(body?.referee ?? '').trim() ? who('referee') : undefined;
        different(from.address, seller, ...(referee ? [referee] : []));
        terms = dealTerms({ buyer: from.address, seller, referee, end, note });
      } else if (body.kind === 'group') {
        const goal = parseCoins(body?.goal);
        if (!goal) throw new HttpError(400, 'enter the goal');
        terms = groupTerms({ to: who('other'), goal, end, note });
        if (amount < terms.least) throw new HttpError(400, `your own share must be at least ${formatCoins(terms.least)}`);
      } else throw new HttpError(400, 'choose what kind of pot');
      return { txid: sendStep(from, { do: 'open', terms }, amount) };
    },
    'POST /api/pots/step': (body: any) => {
      const from = ownKey(body?.from), pot = String(body?.pot ?? '');
      if (body?.do === 'take') return { txid: sendStep(from, { do: 'take', pot, way: Number(body?.way) }) };
      const amount = parseCoins(body?.amount);
      if (body?.do !== 'put' || !amount) throw new HttpError(400, 'enter how many coins');
      return { txid: sendStep(from, { do: 'put', pot }, amount) };
    },
  } : {}),

  // The phone pool
  'GET /api/pool': () => {
    const sum = pool.summary();
    return { ...sum, members: sum.members.map((m) => ({ ...m, name: names.nameOf(m.address)?.name ?? null })) };
  },
  'POST /api/pool': (body) => {
    try {
      pool.setEnabled(body?.on === true);
    } catch (e: any) {
      throw new HttpError(400, e.message);
    }
    console.log(pool.enabled ? 'Phone pool switched on' : 'Phone pool switched off');
    return { enabled: pool.state.enabled };
  },

  // Mining
  'GET /api/mining/template': (_b, url) => {
    if (joiningUntil()) throw new HttpError(409, 'mining starts once this node has downloaded the Groat chain from another one');
    const r = chain.createTemplate(url.searchParams.get('address') ?? '', false, settings.motto);
    if ('error' in r) throw new HttpError(400, r.error);
    return r;
  },
  'POST /api/mining/submit': (body) => {
    const r = chain.submitWork(body?.id, body?.time, body?.nonce);
    if ('error' in r) throw new HttpError(400, r.error);
    console.log(`Block #${r.height} accepted  ${r.hash.slice(0, 24)}...`);
    p2p.broadcastBlock(chain.tip);
    return r;
  },
  'POST /api/mining/report': (body) => {
    const id = String(body?.id ?? '').slice(0, 64);
    const hashrate = Number(body?.hashrate);
    if (!id || !Number.isFinite(hashrate)) throw new HttpError(400, 'bad report');
    chain.reportMiner(id, { device: String(body?.device ?? '').slice(0, 80), hashrate, address: String(body?.address ?? ''), ...(body?.gpu ? { gpu: String(body.gpu).slice(0, 80) } : {}) });
    return { ok: true };
  },
};

// Lookups with a path parameter
function dynamicRoute(method: string, path: string, url: URL): unknown {
  if (method !== 'GET') return undefined;
  let m: RegExpExecArray | null;
  if ((m = /^\/api\/block\/([0-9a-f]{64}|\d+)$/.exec(path))) {
    const b = findBlock(m[1]);
    if (!b) throw new HttpError(404, 'block not found');
    return blockDetail(b);
  }
  if ((m = /^\/api\/tx\/([0-9a-f]{64})$/.exec(path))) {
    const loc = chain.txIndex.get(m[1]);
    if (loc) return txView(chain.blocks[loc.height].txs[loc.index], loc);
    const pending = chain.mempool.get(m[1]);
    if (pending) return txView(pending);
    throw new HttpError(404, 'transaction not found');
  }
  if ((m = /^\/api\/address\/(\w+)$/.exec(path))) {
    if (!isValidAddress(m[1])) throw new HttpError(400, 'invalid address');
    return addressView(m[1], url.searchParams.get('skipRewards') === '1');
  }
  return undefined;
}

async function backupRoute(method: string, path: string, body: any): Promise<unknown> {
  if (method !== 'POST') return undefined;
  const fail = (e: unknown): never => { throw new HttpError(400, (e as Error).message); };
  switch (path) {
    case '/api/backup/phrase':
      return { words: wallet.phraseWords(), confirmed: !!wallet.phraseConfirmed };
    case '/api/backup/confirm':
      if (!wallet.confirmPhrase(body?.answers)) throw new HttpError(400, "those words don't match: check them against what you wrote down");
      return { confirmed: wallet.phraseConfirmed };
    case '/api/backup/file':
      return wallet.exportBackup(typeof body?.password === 'string' ? body.password : '');
    case '/api/backup/restore': {
      let r: { added: number; replaced?: boolean } | undefined;
      const had = new Set(wallet.keys.map((k) => k.address));
      try {
        r = body?.phrase !== undefined ? wallet.restorePhrase(body.phrase, seen) : wallet.importBackup(body?.file, String(body?.password ?? ''), seen);
      } catch (e) { fail(e); }
      console.log(`Wallet restored: ${r!.added} address(es) added`);
      return { ...r, uncovered: wallet.keys.filter((k) => !covered(k) && !had.has(k.address)).length, password: wallet.hasPassword, mainAddress: wallet.main.address };
    }
    // The wallet's password (see wallet.ts). Typed on the PC only: the phone dashboard's connection isn't encrypted.
    case '/api/backup/password': {
      const next = String(body?.next ?? '');
      const old = wallet.keys.filter((k) => !covered(k) && (chain.accounts.get(k.address)?.balance ?? 0) > MIN_FEE);
      if (next && old.length) throw new HttpError(400, "move the coins in your OLD KEY and OTHER WORDS addresses to your Main address first: if you forgot the password, this wallet's 24 words couldn't bring those back");
      // Their coins may just not be here yet: the chain can still be downloading.
      const accepted = new Set(Array.isArray(body?.uncovered) ? body.uncovered.map(String) : []);
      const others = wallet.keys.filter((k) => !covered(k));
      if (next && others.some((k) => !accepted.has(k.address))) throw new HttpError(409, `if you forget the password, this wallet's 24 words won't bring back ${others.length === 1 ? 'the address' : 'the addresses'} ending ${others.map((k) => k.address.slice(-6)).join(', ')}: keep the words or backup file ${others.length === 1 ? 'it' : 'they'} came from, and tick the box to go on`);
      let r: { unprotected: string[] } | undefined;
      try { r = wallet.setPassword(next, String(body?.current ?? '')); } catch (e) { fail(e); }
      seals.sync();
      console.log(next ? 'The wallet has a new password' : 'The wallet no longer has a password');
      return { ...r, otherFolders: next ? findOldHumData().filter((d) => d !== args.data) : [] };
    }
    case '/api/backup/unlock': {
      let r: { unprotected: string[] } | undefined;
      try { r = wallet.unlock(String(body?.password ?? '')); } catch (e) { fail(e); }
      seals.sync();
      findCoins();
      console.log('Wallet unlocked');
      return { locked: false, ...r, warnings: walletWarnings() };
    }
    case '/api/backup/lock':
      try { wallet.lockNow(); } catch (e) { fail(e); }
      seals.sync();
      console.log('Wallet locked');
      return { locked: true };
    case '/api/backup/forgot': {
      let r: { lost: string[] } | undefined;
      try { r = wallet.resetWithPhrase(String(body?.phrase ?? '')); } catch (e) { fail(e); }
      seals.sync();
      findCoins();
      console.log('Wallet rebuilt from its recovery phrase, without a password');
      return r;
    }
    case '/api/backup/folder':
      execFile(process.platform === 'win32' ? 'explorer.exe' : 'open', [args.data!], () => {});
      return { ok: true };
  }
  return undefined;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// ---- friend package ---------------------------------------------------------------

let lastShare = '';
async function shareForFriend() {
  await p2p.v6Ready;
  // Friends join through an always-on public node if you're connected to one: your home address then stays private.
  const via = p2p.publicNode()?.address;
  let invite: string[] = via ? [via] : [];
  if (!via && settings.openToInternet) {
    const ip = mapper.status.state === 'open' && !mapper.status.cgnat ? mapper.status.externalIp : p2p.publicIp;
    const v4 = ip && !ip.includes(':') ? `${ip}:${p2p.port}` : '';
    invite = v4 ? [v4] : p2p.ipv6Addresses().slice(0, 1);
  }
  const r = await makeSharePackage(invite);
  lastShare = r.path;
  console.log(`Friend package written to ${r.path}`);
  return { ...r, via };
}

// ---- server --------------------------------------------------------------------

const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
const indexHtml = () => readFileSync(join(root, 'public', 'index.html'));

// ---- installable app (PWA) ---------------------------------------------------------
// The manifest, icons and service worker are public (no wallet data), so a phone can add the
// app to its home screen even from the sign-in page.

const manifest = () => ({
  id: '/',
  name: COIN_NAME,
  short_name: COIN_NAME,
  description: `${COIN_NAME} (${TICKER}) wallet, miner and explorer`,
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#06070b',
  theme_color: '#06070b',
  icons: [
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
});

/** Serves the app's public files. Returns false if `path` isn't one of them. */
function serveStatic(path: string, res: ServerResponse): boolean {
  if (STEPS && (path === '/pots' || path === '/pots.js')) {
    res.writeHead(200, { 'content-type': path === '/pots' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(readFileSync(join(root, 'public', path === '/pots' ? 'pots.html' : 'pots.js')));
    return true;
  }
  if (path === '/manifest.webmanifest') {
    res.writeHead(200, { 'content-type': 'application/manifest+json', 'cache-control': 'no-cache' });
    res.end(JSON.stringify(manifest()));
    return true;
  }
  if (path === '/seal.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(readFileSync(join(root, 'public', 'seal.js')));
    return true;
  }
  if (path === '/sw.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(readFileSync(join(root, 'public', 'sw.js')));
    return true;
  }
  const icon = path === '/favicon.ico' ? 'favicon-32.png' : /^\/icons\/([a-z0-9-]+\.png)$/.exec(path)?.[1];
  const file = icon && join(root, 'public', 'icons', icon);
  if (file && existsSync(file)) {
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=86400' });
    res.end(readFileSync(file));
    return true;
  }
  return false;
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 1_000_000): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'body too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

// ---- phone access ---------------------------------------------------------------
// A second listener on the home network serves the same dashboard to phones, behind a
// password, because the wallet can spend coins. The password lives in data/phone-password.txt;
// delete that file and restart to get a new one (this also signs out every phone).

const phonePort = Number(args['phone-port']);
const passwordFile = join(args.data!, 'phone-password.txt');

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
function loadPhonePassword(): string {
  if (existsSync(passwordFile)) {
    const saved = readFileSync(passwordFile, 'utf8').replace(/\u0000+/g, '').trim();
    // Only letters a-z and digits count when signing in, so one made of anything else would let everybody in.
    if (squash(saved).length >= 8) return saved;
    console.log(`The phone password in ${passwordFile} needs at least 8 letters (a-z) or digits: made a new one`);
  }
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alikes such as 1/l or 0/o
  let p = '';
  for (let i = 0; i < 12; i++) p += (i && i % 4 === 0 ? '-' : '') + alphabet[randomInt(alphabet.length)];
  writeFileAtomic(passwordFile, p + '\n', { mode: 0o600 });
  return p;
}

const phonePassword = phonePort ? loadPhonePassword() : '';
// Each phone that signs in gets its own random session, saved (as a hash) so it survives restarts and
// power cuts. Sessions expire after 30 days and "Sign out all phones" on the PC ends them at once.
const SESSION_TTL = 30 * 24 * 60 * 60_000;
const sessionsFile = join(args.data!, 'phone-sessions.json');
const sessionHash = (token: string) => createHash('sha256').update(token).digest('hex');
const sessions = new Map<string, number>(Object.entries(readJsonSafe<Record<string, number>>(sessionsFile, {}).value ?? {}));
const saveSessions = () => {
  for (const [h, exp] of sessions) if (exp < Date.now()) sessions.delete(h);
  writeFileAtomic(sessionsFile, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 });
};
function newSession(): string {
  const token = randomBytes(32).toString('hex');
  sessions.set(sessionHash(token), Date.now() + SESSION_TTL);
  saveSessions();
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL / 1000}`;
}
const phoneHost = new RegExp(`^(\\d{1,3}(\\.\\d{1,3}){3}|localhost):${phonePort}$`);
const failures = new Map<string, { count: number; until: number }>();

function signedIn(req: IncomingMessage): boolean {
  const m = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([0-9a-f]{64})`).exec(req.headers.cookie ?? '');
  // The map is keyed by a hash of the token, so the lookup doesn't reveal anything through timing.
  const exp = m ? sessions.get(sessionHash(m[1])) : undefined;
  return !!exp && exp > Date.now();
}

function login(req: IncomingMessage, res: ServerResponse, body: any) {
  const ip = req.socket.remoteAddress ?? '?';
  const f = failures.get(ip) ?? { count: 0, until: 0 };
  if (f.until > Date.now()) throw new HttpError(429, 'too many wrong passwords, try again in a few minutes');
  const given = Buffer.from(squash(String(body?.password ?? '')));
  const want = Buffer.from(squash(phonePassword));
  if (!want.length || given.length !== want.length || !timingSafeEqual(given, want)) {
    f.count++;
    if (f.count >= 5) Object.assign(f, { count: 0, until: Date.now() + 5 * 60_000 });
    failures.set(ip, f);
    throw new HttpError(401, 'wrong password');
  }
  failures.delete(ip);
  res.writeHead(200, {
    'content-type': 'application/json',
    'set-cookie': newSession(),
  });
  res.end('{"ok":true}');
}

// Scan-to-connect: the PC dashboard shows a QR code holding a one-time link. Opening it on a phone
// (same Wi-Fi) signs that phone in, no password typing. Links work once and expire after 10 minutes,
// and can only be made from this PC (the wallet port), never from a phone.
const pairCodes = new Map<string, number>(); // code -> expiry time
const PAIR_TTL = 10 * 60_000;

async function pairLink() {
  if (!phonePort) throw new HttpError(400, 'phone access is turned off (--phone-port 0)');
  const ips = p2p.publicAddresses().map((a) => a.split(':')[0]);
  if (!ips.length) throw new HttpError(400, "this PC isn't connected to a network, so a phone can't reach it");
  for (const [c, exp] of pairCodes) if (exp < Date.now()) pairCodes.delete(c);
  const code = randomBytes(16).toString('hex');
  pairCodes.set(code, Date.now() + PAIR_TTL);
  const url = `http://${ips[0]}:${phonePort}/pair?c=${code}`;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#06070b', light: '#ffffff' } });
  return { url, svg, expiresIn: PAIR_TTL / 1000, password: phonePassword };
}

function pair(res: ServerResponse, code: string | null) {
  const exp = code ? pairCodes.get(code) : undefined;
  if (!code || !exp || exp < Date.now()) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(loginPage('That QR code has expired or was already used. Make a new one on your PC, or enter the password.'));
    return;
  }
  pairCodes.delete(code);
  // A page (not a redirect) moves on to the app, so the browser treats the next load as same-site
  // and sends the new SameSite=Strict cookie with it.
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
    'set-cookie': newSession(),
  });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${COIN_NAME}</title>
<body style="background:#06070b;color:#eee;font:16px system-ui;display:grid;place-items:center;min-height:90vh">Connected ✓ Opening ${COIN_NAME}…
<script>location.replace('/')</script></body>`);
}

const loginPage = (notice = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="theme-color" content="#06070b">
<link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/icons/favicon-32.png"><link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="apple-mobile-web-app-title" content="${COIN_NAME}">
<title>${COIN_NAME}</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;box-sizing:border-box;color:#eeedf3;
font:15px/1.5 "Segoe UI",system-ui,sans-serif;background:#06070b radial-gradient(600px 400px at 20% 0%,rgba(255,122,69,.18),transparent 60%)}
form{box-sizing:border-box;width:100%;max-width:360px;padding:28px 24px;border-radius:20px;background:rgba(18,20,29,.85);border:1px solid rgba(255,255,255,.08)}
h1{margin:0 0 4px;font-size:22px}p{margin:0 0 20px;color:#8d8c9c;font-size:14px}
input{width:100%;box-sizing:border-box;padding:14px;border-radius:12px;border:1px solid rgba(255,255,255,.14);background:rgba(0,0,0,.3);
color:#eeedf3;font:18px ui-monospace,Consolas,monospace;letter-spacing:1px}input:focus{outline:none;border-color:#ff7a45}
button{width:100%;margin-top:14px;padding:14px;border:0;border-radius:12px;font:700 16px system-ui,sans-serif;color:#1a0b04;background:linear-gradient(135deg,#ff7a45,#ff9a5c)}
#e{color:#fb7185;font-size:14px;min-height:21px;margin-top:10px}
</style></head><body><form id="f"><h1><img src="/icons/icon-192.png" alt="" width="40" height="40" style="vertical-align:-11px;border-radius:10px;margin-right:8px">${COIN_NAME}</h1><p>${notice ? `<b style="color:#fbbf24">${notice}</b><br><br>` : ''}Scan the QR code on your PC (Network tab → Connect your phone), or enter your phone password.</p>
<input id="p" type="password" autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="xxxx-xxxx-xxxx" required autofocus>
<button>Unlock</button><div id="e"></div></form><script>
document.getElementById('f').onsubmit=async(e)=>{e.preventDefault();const r=await fetch('/login',{method:'POST',headers:{'content-type':'application/json'},
body:JSON.stringify({password:document.getElementById('p').value})});if(r.ok)location.reload();else document.getElementById('e').textContent=(await r.json()).error;};
</script></body></html>`;

// ---- server --------------------------------------------------------------------

/** Home Wi-Fi / office ranges only. Unlike isPrivateIp this leaves out shared provider ranges (CGNAT, also used
 *  by Tailscale) and link-local addresses, which can belong to people outside the home. */
function isHomeLan(raw: string): boolean {
  const a = cleanIp(raw).split('.').map(Number);
  return a.length === 4 && (a[0] === 10 || (a[0] === 172 && a[1] >= 16 && a[1] <= 31) || (a[0] === 192 && a[1] === 168));
}

async function handle(req: IncomingMessage, res: ServerResponse, phone: boolean) {
  // Never shown inside another website's frame (stops "clickjacking" the dashboard's buttons).
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('content-security-policy', "frame-ancestors 'none'");
  try {
    // The phone dashboard is for your home network only, even if a router port gets opened by mistake.
    if (phone) {
      const from = cleanIp(req.socket.remoteAddress ?? '');
      if (!isHomeLan(from) && !isLoopback(from)) {
        req.socket.destroy();
        return;
      }
    }
    // The wallet can spend coins, so only accept requests meant for this node:
    // a wrong Host header means DNS rebinding, a foreign Origin means another website.
    const host = req.headers.host ?? '';
    if (phone ? !phoneHost.test(host) : !allowedHosts.has(host)) throw new HttpError(403, 'forbidden host');
    const origin = req.headers.origin;
    if (origin && origin !== `http://${host}`) throw new HttpError(403, 'forbidden origin');
    // Other websites can't send an Origin with plain GETs (images, scripts), but browsers do say where a
    // request came from. Only opening a page directly (typing it, a bookmark, a scanned QR code) may come
    // from elsewhere; everything else must come from Groat's own pages.
    const site = req.headers['sec-fetch-site'];
    const opened = req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document';
    if ((site === 'cross-site' || site === 'same-site') && !opened) throw new HttpError(403, 'forbidden cross-site request');

    const url = new URL(req.url ?? '/', `http://${host}`);
    const method = req.method ?? 'GET';
    let body: any = {};
    if (method === 'POST') {
      // Requiring JSON forces a CORS preflight, which this server never approves.
      if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'use application/json');
      // A big wallet's backup file is a few MB. Phones send theirs before signing in, so they keep the small limit.
      body = await readBody(req, !phone && url.pathname === '/api/backup/restore' ? 16_000_000 : undefined);
    }
    const page = method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html');
    if (method === 'GET' && serveStatic(url.pathname, res)) return;

    if (phone) {
      if (method === 'POST' && url.pathname === '/login') return login(req, res, body);
      if (method === 'GET' && url.pathname === '/pair') return pair(res, url.searchParams.get('c'));
      if (!signedIn(req)) {
        if (!page) throw new HttpError(401, 'sign in first');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(loginPage());
        return;
      }
      // Miners run on the PC itself; phones never need these.
      if (url.pathname.startsWith('/api/mining/')) throw new HttpError(403, 'mining is only available on the PC');
    }

    if (page) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(indexHtml());
      return;
    }
    if (!phone && method === 'POST' && url.pathname === '/api/phone/signout') {
      const n = sessions.size;
      sessions.clear();
      saveSessions();
      return send(res, 200, { signedOut: n });
    }
    // The recovery phrase and backup files never leave the PC: phones can only see the backup status.
    if (url.pathname.startsWith('/api/backup/')) {
      if (phone) throw new HttpError(403, 'open Groat on your PC to see or change backups');
      const r = await backupRoute(method, url.pathname, body);
      if (r !== undefined) return send(res, 200, r);
    }
    // Pairing codes are only ever made on the PC itself.
    if (!phone && method === 'POST' && url.pathname === '/api/phone/pair') return send(res, 200, await pairLink());
    // So is the friend package (it's written to this PC's Desktop).
    if (!phone && method === 'POST' && url.pathname === '/api/share') return send(res, 200, await shareForFriend());
    if (!phone && method === 'POST' && url.pathname === '/api/share/show') {
      if (lastShare) execFile(process.platform === 'win32' ? 'explorer.exe' : 'open', process.platform === 'win32' ? [`/select,${lastShare}`] : ['-R', lastShare], () => {});
      return send(res, 200, { ok: !!lastShare });
    }
    if (!phone && method === 'GET' && url.pathname.startsWith('/kit/')) {
      const html = await kitPage(url.pathname, url);
      if (html) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
        return;
      }
    }
    const handler = routes[`${method} ${url.pathname}`];
    const result = await (handler ? handler(body, url) : dynamicRoute(method, url.pathname, url));
    if (result === undefined) throw new HttpError(404, 'not found');
    send(res, 200, result);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : e instanceof LockedError ? 423 : 500;
    if (status === 500) console.error(e);
    send(res, status, { error: e instanceof Error ? e.message : String(e) });
  }
}

createServer((req, res) => handle(req, res, false)).on('error', (e: NodeJS.ErrnoException) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${port} is already in use: is another ${COIN_NAME} running?` : `Can't use port ${port}: ${e.message}`);
  process.exit(1);
}).listen(port, '127.0.0.1', () => {
  console.log(`\n${COIN_NAME} node running:  http://127.0.0.1:${port}`);
  console.log(`Mining rewards go to:   ${wallet.main.address}`);
  console.log(`Your wallet and chain:  ${args.data}`);
  if (wallet.locked) console.log('The wallet is locked. Mining and incoming payments carry on; enter its password on the Wallet tab to send coins.');
  if (p2p.enabled) console.log(`Other PCs can connect to: ${p2p.publicAddresses().join(', ') || `this PC's IP, port ${args['p2p-port']}`}`);
  console.log(`Start the miner in another terminal:  npm run mine\n`);
});

if (phonePort) {
  createServer((req, res) => handle(req, res, true)).on('error', (e: NodeJS.ErrnoException) => {
    console.error(`Phone dashboard off: port ${phonePort} can't be used (${e.code ?? e.message}). Everything else works.`);
  }).listen(phonePort, '0.0.0.0', () => {
    const urls = p2p.publicAddresses().map((a) => `http://${a.split(':')[0]}:${phonePort}`);
    console.log(`Phone dashboard (same Wi-Fi): ${urls.join('  ') || `http://<this PC's IP>:${phonePort}`}`);
    console.log(`Phone password: ${phonePassword}   (stored in ${passwordFile})\n`);
  });
}
