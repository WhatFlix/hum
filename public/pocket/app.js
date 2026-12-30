// Groat Pocket: a phone wallet whose keys never leave the phone.
//
// The recovery phrase's 32 bytes are kept in this browser's storage, encrypted with the PIN or passphrase
// (scrypt N=2^15 + AES-256-GCM). They are decrypted only for a moment, to sign a payment or show the
// words, and never sent anywhere. Keys are made exactly like the PC wallet's (see src/crypto.ts), so the
// same 24 words work in both. The node this page came from only sees public data and signed payments, and nothing it
// answers is trusted: see safe.js.

import { ml_dsa65 } from './lib/@noble/post-quantum/ml-dsa.js';
import { hmac } from './lib/@noble/hashes/hmac.js';
import { sha256 } from './lib/@noble/hashes/sha2.js';
import { scryptAsync } from './lib/@noble/hashes/scrypt.js';
import { gcm } from './lib/@noble/ciphers/aes.js';
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from './lib/@scure/bip39/index.js';
import { wordlist } from './lib/@scure/bip39/wordlists/english.js';
import { stayAwake } from './awake.js';
// The number changes with the file, so a phone never pairs this page with an older saved copy of the game.
import { LIVES, mountGame, paintCoin } from './game.js?v=2';
import { qrSvg } from './qr.js';
import { Book, cleanAccount, cleanPerk, cleanText, cleanWork, lockText, nodeSays, ownView, passphraseProblem, pinProblem, RULES } from './safe.js';

const STORE = 'groat.pocket.v1';
const FEE = 10_000; // 0.0001, the same fee the PC dashboard uses
const SPKI_PREFIX = hexToBytes('308207b2300b0609608648016503040312038207a100'); // DER header of an ML-DSA-65 public key
const KDF = { N: 2 ** 15, r: 8, p: 1, dkLen: 32 };
const enc = new TextEncoder();

let info = null; // this coin's rules (fixed in safe.js), and the height the node reports
const book = new Book(localStorage, loadStore); // the names and addresses you have paid, and the payments signed here
let acct = null; // the latest /wallet/api/account for our address
let online = true;
let seenTx = null; // txids already shown, to spot new incoming payments
let pollTimer = 0;

// ---- small helpers ----------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
// Line icons, drawn on a 24 by 24 grid.
const ICONS = {
  down: 'M12 4v15M6 13l6 6 6-6', up: 'M12 20V5M6 11l6-6 6 6', back: 'M15 5l-7 7 7 7', next: 'M9 5l7 7-7 7', check: 'M5 12.5l4.5 4.5L19 7.5',
  scan: 'M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16M4 12h16',
  wallet: 'M4 7.5A2.5 2.5 0 0 1 6.5 5H17v3M4 7.5A1.5 1.5 0 0 0 5.5 8H18a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM16 14h.01',
  mine: 'M4 9.5c4-5.3 12-5.3 16 0M12 5.6V20', copy: 'M9 9h10v11H9zM5 15V4h10',
};
function icon(name) {
  const NS = 'http://www.w3.org/2000/svg';
  const el = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', class: 'ico', 'aria-hidden': 'true' })) el.setAttribute(k, v);
  path.setAttribute('d', ICONS[name]);
  el.append(path);
  return el;
}
let shown = ''; // the screen on show, to tell a new page from the same one refreshing
function show(...nodes) {
  const v = $('view');
  game?.stop(); // whatever comes next, the game is gone
  game = null;
  homeKey = '';
  keepWay();
  v.replaceChildren(...nodes.flat(Infinity).filter((n) => n !== null && n !== undefined && n !== false));
  if (shown !== screen) v.animate?.([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 220, easing: 'cubic-bezier(.2,.8,.2,1)' });
  shown = screen;
  placeToast();
  window.scrollTo(0, 0);
  drawBar();
  awake.check();
}
// The bar at the bottom: the wallet, scanning, and mining, on the pages you move between. Every other page is one
// step with a way back, so it has neither the bar nor the logo.
const bar = { nav: null, tabs: {}, speed: null };
function drawBar() {
  if (!bar.nav) {
    const tab = (name, label, go, cls = '') => (bar.tabs[name] = h('button', { type: 'button', class: cls, onclick: go }, icon(name), label));
    bar.nav = h('nav', { class: 'bar-nav', 'aria-label': 'Main' }, tab('wallet', 'Wallet', home), tab('scan', 'Scan', () => scan(), 'scan'), tab('mine', (bar.speed = h('span', {}, 'Mine')), mineScreen));
    document.body.append(bar.nav);
  }
  const main = ['home', 'mine', 'settings'].includes(screen);
  bar.nav.classList.toggle('hidden', !main);
  document.body.className = `${main ? 'has-bar' : ''} on-${screen}`;
  for (const [name, on] of [['wallet', screen === 'home'], ['mine', screen === 'mine']]) {
    bar.tabs[name].classList.toggle('on', on);
    bar.tabs[name].setAttribute('aria-current', on ? 'page' : 'false');
  }
  drawTab();
}
/** The Mine tab carries the live speed, so you can see it's working from anywhere. */
function drawTab() {
  if (!bar.nav) return;
  const text = mine.on ? (mine.rate ? `${Math.round(mine.rate).toLocaleString()}/s` : 'Starting') : 'Mine';
  if (bar.speed.textContent !== text) bar.speed.textContent = text;
  bar.tabs.mine.setAttribute('aria-label', mine.on && mine.rate ? `Mine, ${Math.round(mine.rate)} guesses a second` : 'Mine');
  bar.tabs.mine.classList.toggle('live-tab', mine.on);
}
/** During the game a message sits on the line under the coin: over the coin it would hide what you're aiming for. */
function placeToast() {
  const line = screen === 'play' ? $('playSay') : null;
  $('toast').style.top = line ? `${Math.round(line.getBoundingClientRect().top)}px` : '';
}
function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg;
  placeToast();
  t.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), ms);
}
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
const concat = (...a) => { const out = new Uint8Array(a.reduce((t, x) => t + x.length, 0)); let o = 0; for (const x of a) { out.set(x, o); o += x.length; } return out; };
const wipe = (b) => b?.fill?.(0);

/** Base units -> "1,234.5" (no float rounding). */
function fmt(units) {
  const neg = units < 0;
  let u = BigInt(Math.abs(units));
  const whole = (u / 100_000_000n).toLocaleString('en-GB');
  const frac = String(u % 100_000_000n).padStart(8, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + whole + (frac ? '.' + frac : '');
}
/** "1.5" or "1,5" -> 150000000 base units, or null. (Many phones have only a comma to type.) "1,234" could mean either: refused. */
function parseAmount(s) {
  s = String(s ?? '').trim();
  if (/^(\d+,\d{1,2}|\d+,\d{4,8}|0,\d{3})$/.test(s)) s = s.replace(',', '.');
  if (!/^\d+(\.\d{1,8})?$/.test(s)) return null;
  const [i, f = ''] = s.split('.');
  const u = BigInt(i) * 100_000_000n + BigInt((f + '00000000').slice(0, 8));
  return u > 0n && u <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(u) : null;
}
/** Every address starts with this. Fixed here, not taken from the node, so a node can't change what an address looks like. */
const ADDRESS_PREFIX = RULES.addressPrefix;
const short = (a) => (a.length > 20 ? `${a.slice(0, ADDRESS_PREFIX.length + 6)}…${a.slice(-6)}` : a);
const tk = () => RULES.ticker;
/** A whole address in groups of four, so two people can read it to each other. */
const groups = (a) => `${ADDRESS_PREFIX} ${a.slice(ADDRESS_PREFIX.length).match(/.{1,4}/g).join(' ')}`;

function ago(t) {
  if (!t) return 'waiting…';
  const s = Math.max(0, Date.now() / 1000 - t);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(t * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Pages served over plain http can't use the clipboard API: fall back to a hidden field.
    const ta = h('textarea', { class: 'hidden-copy', readonly: true });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    try { document.execCommand('copy'); } finally { ta.remove(); }
  }
  toast('Copied');
}

// ---- keys and addresses (identical to the PC wallet) ---------------------------------------------

function keyFromEntropy(entropy, index = 0) {
  const seed = hmac(sha256, entropy, enc.encode(`Hum ML-DSA-65 key ${index}`)); // "Hum": Groat's earlier name, part of the formula
  const { publicKey, secretKey } = ml_dsa65.keygen(seed);
  wipe(seed);
  return { spki: concat(SPKI_PREFIX, publicKey), secretKey };
}
function addressOf(spki) {
  const hash = sha256(spki);
  return ADDRESS_PREFIX + toHex(hash) + toHex(sha256(hash).subarray(0, 4));
}
function isAddress(a) {
  const p = ADDRESS_PREFIX;
  if (typeof a !== 'string' || !new RegExp(`^${p}[0-9a-f]{72}$`).test(a)) return false;
  const raw = hexToBytes(a.slice(p.length));
  return toHex(sha256(raw.subarray(0, 32)).subarray(0, 4)) === toHex(raw.subarray(32));
}

// ---- the encrypted store --------------------------------------------------------------------------

function loadStore() {
  try { return JSON.parse(localStorage.getItem(STORE) ?? 'null'); } catch { return null; }
}
const ownWords = () => loadStore()?.lock === 'words'; // locked with a passphrase, not a PIN
const lockName = () => (ownWords() ? 'passphrase' : 'PIN');
const LockName = () => (ownWords() ? 'Passphrase' : 'PIN');
/** A field for the PIN or passphrase. A passphrase can be shown while you type it. */
function lockField(words, attrs = {}) {
  const input = h('input', words
    ? { class: 'phrase', type: 'password', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: '200', ...attrs }
    : { class: 'pin', type: 'password', inputmode: 'numeric', autocomplete: 'off', maxlength: '20', ...attrs });
  const eye = words ? h('button', { class: 'btn', type: 'button', onclick: () => {
    const hidden = input.getAttribute('type') === 'password';
    input.setAttribute('type', hidden ? 'text' : 'password');
    eye.textContent = hidden ? 'Hide' : 'Show';
  } }, 'Show') : null;
  return { input, box: words ? h('div', { class: 'row2' }, input, eye) : input };
}
async function saveWallet(entropy, pin, lock) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const key = await scryptAsync(enc.encode(lockText(pin)), salt, KDF);
  const ct = gcm(key, iv).encrypt(entropy);
  if (toHex(gcm(key, iv).decrypt(ct)) !== toHex(entropy)) throw new Error('this browser could not lock the wallet'); // before the old copy is replaced
  wipe(key);
  const address = addressOf(keyFromEntropy(entropy).spki);
  const store = { v: 1, lock, address, kdf: { ...KDF, salt: toB64(salt) }, iv: toB64(iv), ct: toB64(ct), created: new Date().toISOString() };
  if (!loadStore()) book.save(); // from now on it knows every payment made here
  localStorage.setItem(STORE, JSON.stringify(store));
  if (JSON.parse(localStorage.getItem(STORE)).ct !== store.ct) throw new Error('this browser did not save the wallet');
  navigator.storage?.persist?.().catch(() => {}); // ask the browser not to clear it when space runs low
  return store;
}
/** Decrypts the phrase bytes with the PIN; throws "wrong PIN". The caller must wipe() the result. */
async function unlock(pin) {
  const s = loadStore();
  const key = await scryptAsync(enc.encode(lockText(pin)), fromB64(s.kdf.salt), { N: s.kdf.N, r: s.kdf.r, p: s.kdf.p, dkLen: 32 });
  try {
    const entropy = gcm(key, fromB64(s.iv)).decrypt(fromB64(s.ct));
    if (!s.lock && !pinProblem(lockText(pin))) { // made before new PINs needed 8 digits, but this one is fine as it is
      try { localStorage.setItem(STORE, JSON.stringify({ ...s, lock: 'pin' })); } catch { /* it only stops the reminder */ }
    }
    return entropy;
  } catch {
    throw new Error('wrong PIN');
  } finally {
    wipe(key);
  }
}

// ---- which node --------------------------------------------------------------------------------------
// Served by a node (at /wallet/), the wallet talks to that node. On its permanent home (the hosted copy,
// marked by <meta name="groat-hosted" content="<chain id>">), it talks to the node you connected it to. The
// keys live with the page's address, so they stay put when a node's link changes: just reconnect.

const HOSTED = !!document.querySelector('meta[name="groat-hosted"]')?.getAttribute('content');
const NODE_KEY = 'groat.pocket.node';
let node = HOSTED ? savedNode() : '';

/** A node's origin from a link (its own, or a wallet link with #node=...), or null. Only https, or this device. */
function nodeFromText(text) {
  let t = String(text ?? '').trim();
  const m = /(?:^|[?#&])node=([^&#\s]+)/.exec(t);
  if (m) { try { t = decodeURIComponent(m[1]); } catch { return null; } }
  try {
    const u = new URL(t);
    const here = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname);
    if (u.username || u.password) return null;
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && here)) return null;
    return u.origin;
  } catch { return null; }
}
function savedNode() {
  try { return nodeFromText(localStorage.getItem(NODE_KEY) ?? '') ?? ''; } catch { return ''; }
}
function setNode(n) {
  node = n;
  try { localStorage.setItem(NODE_KEY, n); } catch { /* private browsing: start() says so */ }
}
const hostOf = (n) => { try { return new URL(n).host; } catch { return String(n); } };
/** Where API calls go: this node's own address when served by it, else the connected node. */
const at = (path) => node + path;

// ---- talking to the node ----------------------------------------------------------------------------

/** Ends a request after `ms`, also in older browsers, which have no AbortSignal.timeout. */
function limit(ms) {
  if (AbortSignal.timeout) return AbortSignal.timeout(ms);
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}
async function get(path, ms) {
  const r = await fetch(at(path), { cache: 'no-store', ...(ms ? { signal: limit(ms) } : {}) }).catch((e) => { throw ms ? new Error("the node can't be reached right now") : e; });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(body.error ? nodeSays(body.error) : `the node answered ${r.status}`), { status: r.status });
  return body;
}
/** The node's word on our own account, checked for sense and against the payments signed here. */
async function askAccount(address, ms) {
  const ids = book.asks();
  const a = cleanAccount(await get(`/wallet/api/account?a=${address}${ids.length ? `&ids=${ids}` : ''}`, ms), address);
  if (info) Object.assign(info, { waits: a.waits, replaced: a.replaced }); // both can change while the page is open
  book.settle(a);
  return a;
}
function setOnline(ok, odd = false) {
  online = ok;
  const b = $('netBanner');
  b.textContent = ok ? '' : odd ? "This node sent numbers that can't be right, so they aren't shown. Your coins and keys are safe. Don't pay anyone until this goes away." : HOSTED
    ? `Can't reach your node (${hostOf(node)}) right now. Your coins and keys are safe. If its link changed, scan its new code: ⚙ → Node → Change node.`
    : "Can't reach the node right now. Your coins and keys are safe; it will update when it's back.";
  b.classList.toggle('hidden', ok);
}
async function refresh() {
  const s = loadStore();
  if (!s) return;
  try {
    const a = await askAccount(s.address);
    setOnline(true);
    const ids = [...a.pending, ...a.history].map((t) => t.txid);
    if (seenTx) {
      const fresh = [...a.pending, ...a.history].filter((t) => !seenTx.has(t.txid) && t.to === s.address && t.from !== s.address && t.from !== 'coinbase');
      for (const t of fresh) {
        const name = book.known(t.from);
        toast(`${t.height === null ? 'On its way:' : 'Received'} ${fmt(t.amount)} ${tk()}${name ? ` from @${name}` : ''}`, 4000);
      }
    }
    seenTx = new Set(ids);
    acct = a;
    if (screen === 'home') renderHome();
  } catch (e) {
    setOnline(false, e.odd);
  }
}
function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) { tellSent(); refresh(); } });

// ---- screens -------------------------------------------------------------------------------------------

let screen = '';
let game = null; // the mining screen's game, while it's showing
let homeKey = ''; // what the wallet page last showed: an unchanged one isn't redrawn under your finger
// Android's own back button goes back a page too, instead of closing the wallet. The browser's history holds one step
// for each page you are in from a starting page. Going in adds a step, always from your tap; going back only takes
// steps away, because a browser skips any step a page added by itself, and would leave the wallet.
const way = { next: null, back: null, depth: 0, page: 0, moving: 0, leaving: false, busy: '' };
/** The arrow back to a page. `depth` is how many pages in this one is. While something mustn't be left half done, `way.busy` says what. */
const back = (to = home, depth = 1) => {
  way.next = { to, depth };
  return h('button', { class: 'back', type: 'button', 'aria-label': 'Back', onclick: () => (way.busy ? toast(way.busy) : to()) }, icon('back'));
};
const head = (title, to, depth) => h('div', { class: 'head' }, to ? back(to, depth) : null, h('h1', {}, title));
/** Notes the way back from the page about to show, and matches the history to it. */
function keepWay() {
  const next = way.next ?? (['mine', 'done'].includes(screen) ? { to: home, depth: 1 } : { to: null, depth: 0 });
  Object.assign(way, { next: null, back: next.to, depth: next.depth, page: way.page + 1 });
  matchHistory();
}
const step = () => history.state?.step ?? 0;
function matchHistory() {
  if (way.moving || way.leaving) return;
  for (let s = step() + 1; s <= way.depth; s++) history.pushState({ step: s }, '');
  if (way.depth < step()) {
    way.moving = setTimeout(moved, 1000); // in case the browser never says it has
    history.go(way.depth - step());
  }
}
function moved() {
  clearTimeout(way.moving);
  way.moving = 0;
  if (way.busy && step() < way.depth) stay();
  else matchHistory();
}
/** Undoes a press of the back button: the step it left is still ahead, so nothing needs adding. A refused link leaves two steps for one page, and go(0) would reload it. */
function stay() {
  way.moving = setTimeout(() => { way.moving = 0; }, 1000);
  history.go(way.depth - step() || 1);
}
window.addEventListener('popstate', () => {
  if (!screen || linkArrived()) return; // browsers say this for an opened # link too: hashchange deals with it
  if (way.moving) return moved(); // our own doing, not the back button
  if (way.busy) { toast(way.busy); return stay(); }
  if (way.depth && step() === way.depth) return history.go(-1); // the step a refused link made
  way.leaving = true;
  while (way.back && way.depth > step()) way.back();
  way.leaving = false;
  matchHistory();
});
/** The silver groat, `px` across, with its slow gleam. `on` lights the ring that turns while the phone mines. */
function heroCoin(px, on = false) {
  return h('div', { class: `groat${on ? ' on' : ''}` }, paintCoin(h('canvas', { class: `c${px}`, 'aria-hidden': 'true' }), px), h('i', { class: 'gleam' }));
}
/** An amount with its small change set smaller, so the whole coins read first. */
function money(units) {
  const [whole, part] = fmt(units).split('.');
  return [whole, part ? h('span', { class: 'part' }, `.${part}`) : null];
}

/** An iPhone/iPad page opened in the browser rather than from a Home Screen icon (they keep separate storage). */
function iphoneInBrowser() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  return ios && !standalone;
}

/** The same words wherever they are shown, so that a page saying anything else stands out. */
const promises = () => h('div', { class: 'warnbox promises' },
  h('p', {}, h('b', {}, 'Pocket money only. '), 'Keep larger amounts in the PC wallet: whoever manages to change this page could take what this wallet holds.'),
  h('p', {}, h('b', {}, 'This page will never ask you to download anything. '), 'If it ever does, close it and phone the person who runs your node.'),
  h('p', {}, h('b', {}, 'Nobody will ever ask for your 24 words. '), 'Not Groat, not a friend, not a helper. Anyone who asks is trying to take your coins.'));

function welcome() {
  screen = 'welcome';
  $('menuBtn').classList.add('hidden');
  show(
    h('div', { class: 'hero' }, heroCoin(184)),
    h('h1', { class: 'center' }, `A ${info.coin} wallet in your pocket`),
    h('p', { class: 'center muted' }, 'Your keys are made on this phone and never leave it. Pay and get paid anywhere your node can be reached, and mine on your phone to help secure the network.'),
    iphoneInBrowser() ? h('div', { class: 'tipbox' },
      h('b', {}, '📲 iPhone: add me to your Home Screen first. '),
      'Tap Share, then "Add to Home Screen", open Groat from the new icon and create your wallet there. A wallet made here in Safari stays in Safari and won\'t show up in the icon.') : null,
    h('div', { class: 'stack' },
      h('button', { class: 'btn primary', type: 'button', onclick: () => createStart() }, 'Create a new wallet'),
      h('button', { class: 'btn', type: 'button', onclick: restoreStart }, 'I have 24 words'),
    ),
    promises(),
    location.protocol === 'https:' ? null : h('div', { class: 'warnbox' }, h('b', {}, 'Only on Wi-Fi you trust. '), 'This page comes from your node without encryption, so someone on the same Wi-Fi could change it.'),
    HOSTED ? h('div', { class: 'card' },
      h('p', { class: 'small muted' }, 'Connected to the node:'),
      h('div', { class: 'addr-box mono' }, hostOf(node)),
      h('p', { class: 'small muted' }, 'A node shows your balance and passes on the payments you sign. It never sees your keys, but only use a node link from someone you trust.'),
      h('button', { class: 'btn', type: 'button', onclick: () => connectScreen('', welcome, 1) }, 'Use a different node'),
    ) : null,
  );
}

// Create: show 24 words -> check 3 of them -> choose a PIN.
function createStart(entropy = randomBytes(32)) {
  const words = entropyToMnemonic(entropy, wordlist).split(' ');
  screen = 'create';
  show(
    head('Your recovery phrase', welcome),
    h('p', { class: 'muted' }, 'These 24 words are your wallet. If this phone is lost, broken or wiped, they bring every coin back. Use new words here, not the ones from your PC wallet.'),
    h('div', { class: 'words' }, words.map((w) => h('span', {}, w))),
    h('div', { class: 'warnbox' }, h('b', {}, 'Write them on paper. '), "Don't screenshot, email or save them online. Anyone who sees them can take your coins."),
    h('button', { class: 'btn primary', type: 'button', onclick: () => quiz(entropy, words) }, "I've written them down"),
  );
}

function quiz(entropy, words) {
  screen = 'quiz';
  const picks = [];
  while (picks.length < 3) { const i = crypto.getRandomValues(new Uint32Array(1))[0] % 24; if (!picks.includes(i)) picks.push(i); }
  picks.sort((a, b) => a - b);
  const inputs = picks.map((i) => h('input', { autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', inputmode: 'text' }));
  const err = h('div', { class: 'err' });
  show(
    head('Check your words', () => createStart(entropy), 2),
    h('p', { class: 'muted' }, 'Type these words from your paper, so we know the phrase is safe.'),
    picks.map((i, k) => h('label', {}, `Word ${i + 1}`, inputs[k])),
    err,
    h('button', { class: 'btn primary', type: 'button', onclick: () => {
      const ok = picks.every((i, k) => inputs[k].value.trim().toLowerCase() === words[i]);
      if (!ok) return (err.textContent = "That doesn't match. Check your paper (or go back to see the words again).");
      choosePin(entropy, () => quiz(entropy, words), 3);
    } }, 'Check'),
  );
  inputs[0].focus();
}

function restoreStart() {
  screen = 'restore';
  const ta = h('textarea', { autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', placeholder: 'word1 word2 word3 …' });
  const err = h('div', { class: 'err' });
  show(
    head('Restore a wallet', welcome),
    h('p', { class: 'muted' }, 'Type your 24 words in order, separated by spaces. A phrase from the PC wallet works too: it gives the same Main address.'),
    h('div', { class: 'warnbox' }, h('b', {}, 'Only type words you wrote down yourself. '), 'If someone asked you for your words, or sent you these ones, stop here: it is a trick to take your coins.'),
    ta, err,
    h('button', { class: 'btn primary', type: 'button', onclick: () => {
      const phrase = ta.value.trim().toLowerCase().split(/\s+/).join(' ');
      if (phrase.split(' ').length !== 24) return (err.textContent = `That's ${phrase ? phrase.split(' ').length : 0} words; a phrase has 24.`);
      if (!validateMnemonic(phrase, wordlist)) return (err.textContent = "Those words don't form a valid phrase. Check each word and the order.");
      choosePin(mnemonicToEntropy(phrase, wordlist), restoreStart, 2);
    } }, 'Restore'),
  );
}

/** A web browser on a computer, where programs can copy a page's storage: only a passphrase is safe enough there. */
const onComputer = () => !/Android|iPhone|iPad|iPod|Mobile/.test(navigator.userAgent) && !(navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
/** Four words from the same list as recovery phrases: about 17 million million to choose from. */
function madeUp() {
  const words = Array.from(crypto.getRandomValues(new Uint16Array(4)), (n) => wordlist[n % 2048]).join(' ');
  return passphraseProblem(words) ? madeUp() : words; // now and then the same word twice
}

function choosePin(entropy, from, depth, words = onComputer() || ownWords()) {
  screen = 'pin';
  const again = { autocomplete: 'new-password' };
  const a = lockField(words, again), b = lockField(words, again);
  const err = h('div', { class: 'err' });
  const made = h('div', { class: 'addr-box hidden' }), madeNote = h('p', { class: 'small hidden' }, 'Write these four words down, then type them below, twice.');
  const go = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
    const wrong = words ? passphraseProblem(a.input.value, entropyToMnemonic(entropy, wordlist)) : pinProblem(a.input.value);
    if (wrong) return (err.textContent = wrong);
    if (lockText(a.input.value) !== lockText(b.input.value)) return (err.textContent = `The two ${words ? 'passphrases' : 'PINs'} don't match.`);
    err.textContent = '';
    go.disabled = true;
    go.replaceChildren(h('span', { class: 'spin' }), ' Locking your wallet…');
    way.busy = 'Locking your wallet…';
    try {
      try { await saveWallet(entropy, a.input.value, words ? 'words' : 'pin'); } finally { way.busy = ''; }
      wipe(entropy);
      seenTx = null;
      toast('Wallet ready');
      home();
      refresh();
      startPolling();
    } catch (e) {
      go.disabled = false;
      go.textContent = 'Save';
      err.textContent = `Couldn't save: ${e.message}. Private browsing can block saving.`;
    }
  } }, 'Save');
  const pick = (w) => { if (w !== words && !way.busy) choosePin(entropy, from, depth, w); };
  show(
    head(words ? 'Choose a passphrase' : 'Choose a PIN', from, depth),
    onComputer() ? h('p', { class: 'muted' }, 'This looks like a computer. Other programs on a computer can copy what a web page saves, so here the wallet needs a passphrase, not a PIN.')
      : h('div', { class: 'seg', role: 'group', 'aria-label': 'PIN or passphrase' },
        [[false, 'PIN', 'Quick, 8 digits or more'], [true, 'Passphrase', 'Stronger, a few words']].map(([w, name, what]) =>
          h('button', { type: 'button', class: w === words ? 'on' : '', 'aria-pressed': String(w === words), onclick: () => pick(w) }, h('b', {}, name), h('span', {}, what)))),
    words ? h('p', { class: 'muted' }, 'You type it to pay or to see your 24 words. Write it on paper too, apart from your 24 words.')
      : h('div', { class: 'warnbox' }, h('b', {}, 'A PIN only protects against someone picking up your phone. '), 'It does not stop someone who copies what is saved on it. A passphrase does that much better.'),
    words ? [h('button', { class: 'btn', type: 'button', onclick: () => {
      made.textContent = madeUp();
      made.classList.remove('hidden');
      madeNote.classList.remove('hidden');
      err.textContent = '';
    } }, 'Make one up for me (safest)'), made, madeNote] : null,
    h('label', {}, words ? 'Passphrase (four different words, or at least 16 characters)' : 'PIN (at least 8 digits)', a.box),
    h('label', {}, words ? 'Same passphrase again' : 'Same PIN again', b.box),
    h('p', { class: 'small muted' }, 'Use one you use nowhere else. If you forget it, your 24 words still bring the wallet back.'),
    err, go,
  );
  a.input.focus();
}

// Wallets made before new PINs needed 8 digits keep working. They get an offer now and then, never a demand.
const LATER_KEY = 'groat.pocket.lockLater';
function strongerCard(s) {
  if (s.lock === 'words' || (s.lock && !onComputer()) || Date.now() < Number(localStorage.getItem(LATER_KEY) || 0)) return null;
  return h('div', { class: 'tipbox' },
    h('b', {}, 'A stronger lock for this wallet. '),
    onComputer() ? 'A PIN is too easy to guess for someone who copies files from this computer. A passphrase is much harder.' : 'New PINs now have at least 8 digits, or you can use a passphrase. Your old PIN keeps working if you leave it.',
    h('div', { class: 'row2 even' },
      h('button', { class: 'btn', type: 'button', onclick: () => { localStorage.setItem(LATER_KEY, String(Date.now() + 30 * 86_400_000)); home(true); } }, 'Not now'),
      h('button', { class: 'btn', type: 'button', onclick: () => changeLock() }, 'Make it stronger')));
}
const changeLock = () => askPin(ownWords() ? 'Change passphrase' : 'Change PIN', (entropy) => choosePin(entropy, settings, 2));

function home(redraw) {
  if (redraw === true) homeKey = '';
  screen = 'home';
  $('menuBtn').classList.remove('hidden');
  renderHome();
}

function renderHome() {
  const s = loadStore();
  const a = acct && acct.address === s.address ? acct : null;
  const own = a ? ownView(a, book.sent) : null; // the node's word, less what this phone knows it signed
  const balance = a ? Math.max(0, a.balance - own.off) : 0;
  const key = JSON.stringify([a && { ...a, height: 0 }, own, book.paid.size, revealed.size, online, mine.on, Math.floor(Date.now() / 60_000)]);
  if (screen === shown && key === homeKey) return updateMineCard();
  const pendingIn = a ? a.pending.filter((t) => t.to === s.address && t.from !== s.address).reduce((t, x) => t + x.amount, 0) : 0;
  const mineIds = new Set(book.sent.map((t) => t.txid));
  const list = a ? [...a.pending, ...a.history].filter((t, i) => i < 30 || mineIds.has(t.txid)) : []; // your own are never left out
  const y = shown === 'home' ? window.scrollY : 0; // a refresh keeps your place
  show(
    h('section', { class: 'hero' },
      h('button', { class: 'coin-btn', type: 'button', 'aria-label': mine.on ? 'Mining. Open the mining page' : 'Mine on this phone', onclick: mineScreen }, heroCoin(132, mine.on)),
      a?.name ? h('div', { class: 'name' }, `Your name: @${a.name}`) : null,
      h('div', { class: `amt balance${a && fmt(balance).length > 9 ? ' long' : ''}` }, a ? money(balance) : '—', h('span', { class: 'tk' }, tk())),
      pendingIn ? h('div', { class: 'pending-note' }, `+${fmt(pendingIn)} arriving in a few seconds`) : null,
      own?.off ? h('div', { class: 'pending-note out' }, `${fmt(own.off)} already taken off for payments not in a block yet`) : null,
      a?.maturing ? h('div', { class: 'pending-note' }, `${fmt(a.maturing)} just mined, ready to spend within ${maturityMinutes()} minutes`) : null,
      h('button', { class: 'addr', type: 'button', 'aria-label': 'Copy your address', onclick: () => copyText(s.address) }, short(s.address), icon('copy')),
    ),
    h('div', { class: 'actions' },
      h('button', { class: 'btn', type: 'button', onclick: () => receive() }, icon('down'), 'Receive'),
      h('button', { class: 'btn primary', type: 'button', onclick: () => send() }, icon('up'), 'Send'),
    ),
    strongerCard(s),
    a?.cards.length ? perks(a.cards) : null,
    h('section', { class: 'sec' },
      h('h2', {}, 'Activity'),
      !a ? h('p', { class: 'muted' }, online ? 'Loading…' : 'Waiting for the node.')
        : list.length + own.hidden.length === 0 ? h('p', { class: 'muted' }, 'Nothing yet. Tap Receive to get paid, or Mine to earn your first.')
        : [own.hidden.map((t) => txRow({ ...t, from: s.address, time: t.at / 1000 }, s.address)), list.map((t) => txRow(t, s.address))],
    ),
    h('p', { class: 'small muted center note' }, 'Pocket money only. This page will never ask you to download anything, and nobody will ever ask for your 24 words.'),
  );
  homeKey = key;
  window.scrollTo(0, y);
}

// ---- mining: the phone joins in the proof of work --------------------------------------------
// Web Workers hash block headers (Argon2d, like every Groat miner) for work the node hands out. A block
// found pays its reward straight to this wallet's address; no keys are needed to mine.
const MINE_PREF = 'groat.pocket.minepower';
const mine = { on: false, workers: [], power: localStorage.getItem(MINE_PREF) === 'full' ? 'full' : 'gentle', job: null, hashes: 0, rate: 0, lastRateAt: 0, found: 0, net: 0, reward: 0, timer: 0, tick: 0, slow: '', pool: null, shares: 0, rates: [] };
const cores = () => Math.max(1, Math.min(8, navigator.hardwareConcurrency || 2));
// Full mode doesn't trust the browser's core count (Safari on iPhone reports fewer than the phone has): it adds
// one thread at a time while the total speed keeps rising, then settles on the best count and remembers it.
const TUNE_KEY = 'groat.pocket.fullthreads';
const MAX_THREADS = 8;
const TUNE_WINDOW = 10_000; // ms per measurement; the first window after each change is warm-up
const storedThreads = Math.min(MAX_THREADS, Math.max(0, Math.floor(Number(localStorage.getItem(TUNE_KEY)) || 0)));
mine.fullThreads = storedThreads;
const tune = { on: false, best: null, timer: 0, hashes: 0, since: 0, warm: false, results: [] };
const threadCount = () => (mine.power === 'full' ? mine.fullThreads || Math.max(1, cores() - 1) : 1);

function startTuning() {
  if (tune.on || mine.power !== 'full' || localStorage.getItem(TUNE_KEY)) return;
  Object.assign(tune, { on: true, best: null, hashes: 0, since: performance.now(), warm: false, results: [] });
  tune.timer = setInterval(tuneStep, TUNE_WINDOW);
}
function stopTuning() {
  clearInterval(tune.timer);
  tune.on = false;
}
function tuneStep() {
  const now = performance.now();
  const r = tune.hashes / ((now - tune.since) / 1000);
  tune.hashes = 0;
  tune.since = now;
  if (!tune.warm) { tune.warm = true; return; } // threads were just (re)started: skip this window
  const n = mine.workers.length;
  tune.results.push(`${n}:${r.toFixed(1)}`);
  if (!tune.best || r > tune.best.rate * 1.08) {
    tune.best = { threads: n, rate: r };
    if (n < MAX_THREADS) {
      mine.fullThreads = n + 1;
      spawnWorkers();
      tune.warm = false;
      return;
    }
  }
  // No real gain from the last thread (or at the maximum): settle on the best count.
  stopTuning();
  mine.fullThreads = tune.best.threads;
  localStorage.setItem(TUNE_KEY, String(tune.best.threads));
  if (mine.workers.length !== tune.best.threads) spawnWorkers();
  if (screen === 'mine') mineScreen();
}

function startMining() {
  if (mine.on) return;
  mine.on = true;
  mine.hashes = 0;
  mine.rate = 0;
  mine.rates = [];
  mine.lastRateAt = performance.now();
  spawnWorkers();
  getWork();
  mine.timer = setInterval(getWork, 4000);
  mine.tick = setInterval(updateMineCard, 1000);
  startTuning();
  mineScreen();
}
function stopMining() {
  mine.on = false;
  awake.check();
  stopTuning();
  clearInterval(mine.timer);
  clearInterval(mine.tick);
  for (const w of mine.workers) w.terminate();
  mine.workers = [];
  mine.job = null;
  mine.rate = 0;
  getWork.call(null, true); // tell the node this phone stopped
  if (screen === 'mine') mineScreen();
  else drawTab();
}
// The screen stays on while you mine, but only on the wallet, mining and game pages: anywhere else, such as the page with
// your 24 words, the phone sleeps and locks as usual.
const awake = stayAwake(() => mine.on && ['home', 'mine', 'play'].includes(screen), () => updateMineCard());
const WORKER = new URL('miner-worker.js?v=2', import.meta.url).href;
// Browsers that support it (Trusted Types) refuse to start any script this rule doesn't pass: only our own miner.
const scripts = window.trustedTypes?.createPolicy('groat', { createScriptURL: (u) => { if (u !== WORKER) throw new TypeError('not our script'); return u; } });
function spawnWorkers() {
  for (const w of mine.workers) w.terminate();
  mine.workers = Array.from({ length: threadCount() }, () => {
    const w = new Worker(scripts ? scripts.createScriptURL(WORKER) : WORKER);
    w.onmessage = (e) => {
      if (e.data.type === 'hashes') { mine.hashes += e.data.n; tune.hashes += e.data.n; }
      if (e.data.type === 'found') submitFound(e.data);
      if (e.data.type === 'slow') mine.slow = e.data.why || 'unknown reason';
    };
    return w;
  });
  if (mine.job) sendJob();
}
function sendJob() {
  const base = crypto.getRandomValues(new Uint32Array(1))[0];
  mine.workers.forEach((w, i) => w.postMessage({ type: 'job', id: mine.job.id, header: mine.job.header, target: mine.job.target, keep: !!mine.job.pool, start: (base + i) >>> 0, step: mine.workers.length }));
}
async function getWork(stopping = false) {
  const s = loadStore();
  if (!s) return;
  const now = performance.now(), dt = (now - mine.lastRateAt) / 1000;
  if (dt >= 2) {
    const r = mine.hashes / dt;
    mine.rate = mine.rate ? mine.rate * 0.6 + r * 0.4 : r;
    mine.hashes = 0;
    mine.lastRateAt = now;
    mine.rates = [...mine.rates, mine.rate].slice(-45);
  }
  try {
    const w = cleanWork(await get(`/wallet/api/work?a=${s.address}&rate=${stopping ? 0 : Math.round(mine.rate)}${mine.slow ? `&slow=${encodeURIComponent(mine.slow)}` : ''}&cores=${navigator.hardwareConcurrency || 0}&threads=${mine.workers.length}${tune.results.length ? `&tune=${tune.results.join(',')}${tune.on ? '' : ',done'}` : ''}`));
    setOnline(true);
    mine.waiting = false;
    awake.check(); // it may have been refused before (battery saver)
    mine.net = w.networkRate;
    mine.reward = w.reward;
    mine.pool = w.pool;
    if (mine.on && (!mine.job || mine.job.id !== w.id)) {
      mine.job = w;
      sendJob();
    }
  } catch (e) {
    mine.waiting = e.status === 409; // the node answered, but it doesn't have the real chain yet
    setOnline(mine.waiting);
    if (!mine.waiting) return;
  }
  updateMineCard();
}
async function submitFound(m) {
  if (!mine.job || m.id !== mine.job.id) return;
  if (mine.job.pool) return submitShare(m);
  const reward = mine.job.reward;
  mine.job = null;
  try {
    const r = await fetch(at('/wallet/api/found'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: m.id, time: m.time, nonce: m.nonce }) });
    const body = await r.json().catch(() => ({}));
    if (r.ok) {
      mine.found++;
      toast(`⛏ You mined block #${Number(body.height) || '?'}! +${fmt(reward)} ${tk()}`, 5000);
      if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.(120);
    }
  } catch { /* the next work fetch shows whether the node is reachable */ }
  getWork();
  setTimeout(refresh, 800);
}
// In the pool, a "found" is usually a share (a near miss that proves work); now and then it's a whole block.
async function submitShare(m) {
  try {
    const r = await fetch(at('/wallet/api/found'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: m.id, time: m.time, nonce: m.nonce }) });
    const body = await r.json().catch(() => ({}));
    if (r.ok && body.share) {
      mine.shares++;
      game?.share();
      $('mCoin')?.animate?.([{ filter: 'drop-shadow(0 0 0 #ffd166)' }, { filter: 'drop-shadow(0 0 22px #ffd166)' }, { filter: 'drop-shadow(0 0 0 #ffd166)' }], { duration: 1100 });
      if (body.height) {
        mine.found++;
        toast(`⛏ Your phone found block #${Number(body.height) || '?'} for the pool!`, 5000);
        if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.(120);
        getWork();
      }
    }
  } catch { /* the next work fetch shows whether the node is reachable */ }
  updateMineCard();
}
function share() {
  return mine.rate > 0 ? mine.rate / Math.max(mine.net, mine.rate) : 0;
}
function every(sec) {
  if (!isFinite(sec)) return 'not yet';
  if (sec < 90) return `about every ${Math.round(sec)} seconds`;
  if (sec < 5400) return `about every ${Math.round(sec / 60)} minutes`;
  if (sec < 172800) return `about every ${(sec / 3600).toFixed(sec < 36000 ? 1 : 0)} hours`;
  return `about every ${Math.round(sec / 86400)} days`;
}
// The rate over the last few minutes, as a line.
function drawRates(c) {
  const w = c.clientWidth, ht = c.clientHeight, dpr = Math.min(3, devicePixelRatio || 1);
  if (!w) return;
  c.width = w * dpr;
  c.height = ht * dpr;
  const g = c.getContext('2d');
  g.scale(dpr, dpr);
  const r = mine.rates;
  if (r.length < 2) return;
  const top = Math.max(...r) * 1.15;
  const pts = r.map((v, i) => [w - 3 - (r.length - 1 - i) * ((w - 6) / Math.max(5, r.length - 1)), ht - 3 - (v / top) * (ht - 8)]);
  g.beginPath();
  pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
  g.strokeStyle = '#ff7a45';
  g.lineWidth = 2;
  g.lineJoin = 'round';
  g.stroke();
  g.lineTo(pts.at(-1)[0], ht);
  g.lineTo(pts[0][0], ht);
  const fade = g.createLinearGradient(0, 0, 0, ht);
  fade.addColorStop(0, 'rgba(255,122,69,.28)');
  fade.addColorStop(1, 'rgba(255,122,69,0)');
  g.fillStyle = fade;
  g.fill();
}
/** Fills in the live numbers on whichever page is showing. */
function updateMineCard() {
  drawTab();
  if (!mine.on || !$('mRate')) return;
  const sh = share();
  const set = (id, v) => { const el = $(id); if (el && el.textContent !== v) el.textContent = v; };
  set('mRate', mine.rate ? Math.round(mine.rate).toLocaleString() : '…');
  set('mShare', sh ? (sh < 0.001 ? '<0.1%' : `${(sh * 100).toFixed(sh < 0.1 ? 1 : 0)}%`) : '…');
  set('mFound', String(mine.found));
  if ($('mGraph')) drawRates($('mGraph'));
  const slow = $('mSlow');
  if (slow) {
    slow.classList.toggle('hidden', !mine.slow);
    set('mSlow', mine.slow ? `Slow mode: this browser wouldn't run the fast engine (${mine.slow}). Mining still works, just slower.` : '');
  }
  const day = `${fmt(Math.round((86400 / info.blockTime) * sh * (mine.reward || 0) / 1e6) * 1e6)} ${tk()}`;
  const p = mine.pool;
  set('mShares', mine.shares.toLocaleString());
  $('mSharesBox')?.classList.toggle('hidden', !p);
  $('mPool')?.classList.toggle('hidden', !p);
  if (p && $('mPool')) {
    const waiting = p.pending + p.owed;
    set('mPaid', `${fmt(p.paid)} ${tk()} paid`);
    set('mWaiting', `${fmt(waiting)} ${tk()} waiting`);
    $('mBar').style.width = `${Math.min(100, (p.owed / p.payoutMin) * 100)}%`;
    set('mPart', `${p.sending ? `${fmt(p.sending)} ${tk()} has been sent and is confirming. ` : ''}Your part of the pool's recent work: ${p.part ? (p.part < 0.001 ? 'under 0.1' : (p.part * 100).toFixed(p.part < 0.1 ? 2 : 1)) : '0'}%. The bar fills with what's confirmed, and you're paid at ${fmt(p.payoutMin)} ${tk()}.`);
  }
  set('mEta', mine.waiting ? 'Your node is still downloading the Groat chain. Mining starts by itself after that.'
    : !sh ? 'Warming up…'
    : tune.on ? `Finding the best number of threads for this phone (now ${mine.workers.length})…`
    : p ? `About ${day} a day at this speed, from the blocks the pool finds.`
    : `A block ${every(info.blockTime / sh)} at this speed, or about ${day} a day.`);
  set('mAwake', awake.on ? 'The screen stays on while you mine. Keep the charger in.'
    : 'Keep this page open and the charger in. If your screen turns itself off, mining pauses.');
}
const plural = (n, pre, word) => `${pre}${n}${word}${n === 1 ? '' : 's'}`;
function powerSwitch() {
  const pick = (p) => {
    mine.power = p;
    localStorage.setItem(MINE_PREF, p);
    if (p !== 'full') stopTuning();
    if (mine.on) { spawnWorkers(); startTuning(); }
    const y = window.scrollY;
    mineScreen();
    window.scrollTo(0, y);
  };
  const full = mine.on && mine.power === 'full' ? mine.workers.length : mine.fullThreads || Math.max(1, cores() - 1);
  return h('div', { class: 'seg', role: 'group', 'aria-label': 'Mining power' },
    [['gentle', 'Gentle', 'Cooler, 1 thread'], ['full', 'Full', plural(full, 'Faster, ', ' thread')]].map(([p, name, what]) =>
      h('button', { type: 'button', class: mine.power === p ? 'on' : '', 'aria-pressed': String(mine.power === p), onclick: () => pick(p) }, h('b', {}, name), h('span', {}, what))));
}
const mineStat = (id, label, box) => h('div', { class: 'mstat', id: box }, h('b', { id }, '…'), h('span', {}, label));
const poolBox = () => h('div', { class: 'pool hidden', id: 'mPool' },
  h('div', { class: 'pool-top' }, h('b', { id: 'mWaiting' }, '…'), h('span', { id: 'mPaid' }, '')),
  h('div', { class: 'bar' }, h('i', { id: 'mBar' })),
  h('div', { class: 'muted small', id: 'mPart' }));

// ---- the mining page, and the game to pass the time (game.js) ------------------------------------------------
const BEST_KEY = 'groat.pocket.strike';
const bestScore = () => Math.max(0, Math.floor(Number(localStorage.getItem(BEST_KEY)) || 0));
function mineScreen() {
  screen = 'mine';
  if (!mine.on) {
    return show(
      h('section', { class: 'hero' }, heroCoin(184),
        h('h1', {}, 'Mine on this phone'),
        h('p', { class: 'muted' }, `Your phone joins in the work that locks in every ${info?.coin ?? 'Groat'} payment. What it earns is paid to this wallet.`)),
      powerSwitch(),
      h('button', { class: 'btn primary big', type: 'button', onclick: startMining }, 'Start mining'),
      h('p', { class: 'muted small center note' }, 'Plug the charger in first. Mining pauses if you switch apps or lock the phone.'),
    );
  }
  const best = bestScore();
  show(h('div', { class: 'mining', 'aria-live': 'off' },
    h('section', { class: 'hero' },
      h('button', { class: 'coin-btn', type: 'button', id: 'mCoin', 'aria-label': 'Play Strike', onclick: playScreen }, heroCoin(184, true)),
      h('div', { class: 'amt' }, h('span', { id: 'mRate' }, '…'), h('span', { class: 'tk' }, 'guesses/s')),
      h('p', { class: 'muted small', id: 'mEta' }, 'Warming up…')),
    h('button', { class: 'btn play', type: 'button', onclick: playScreen }, h('b', {}, 'Play Strike'), h('span', {}, best ? `Best ${best.toLocaleString()}` : 'A game to pass the time')),
    h('div', { class: 'mstats' }, mineStat('mShare', 'of the network'), mineStat('mFound', 'blocks found'), mineStat('mShares', 'shares sent', 'mSharesBox')),
    h('canvas', { id: 'mGraph', class: 'graph', 'aria-hidden': 'true' }),
    poolBox(),
    h('p', { class: 'small hidden', id: 'mSlow' }),
    powerSwitch(),
    h('button', { class: 'btn', type: 'button', onclick: stopMining }, 'Stop mining'),
    h('p', { class: 'muted small center note', id: 'mAwake' }),
  ));
  updateMineCard();
}

/** The game, on a page of its own: the coin at the top, and a pad under your thumbs that never covers it. */
function playScreen() {
  screen = 'play';
  const canvas = h('canvas', { class: 'coin', 'aria-hidden': 'true' });
  const lives = h('span', { class: 'lives', role: 'img', 'aria-label': `${LIVES} lives` }, Array.from({ length: LIVES }, () => h('i')));
  const best = h('b', {}, bestScore().toLocaleString());
  const streak = h('b', {}, '0');
  const say = h('p', { class: 'say', role: 'status' }, 'Strike on the glowing arc.');
  const word = h('b', {}, 'Start');
  const pad = h('button', { class: 'pad', type: 'button' }, word);
  show(h('div', { class: 'playing', 'aria-live': 'off' },
    h('div', { class: 'play-top' }, back(mineScreen, 2), lives, h('span', { class: 'best' }, 'Best ', best)),
    canvas,
    h('div', { class: 'play-say', id: 'playSay' }, say, h('span', { class: 'streak' }, 'Streak ', streak)),
    pad,
    h('p', { class: 'muted small center' }, 'Mining at ', h('span', { id: 'mRate' }, '…'), '/s. Playing doesn’t affect earnings.'),
  ));
  const tell = (el, text) => { if (el.textContent !== text) el.textContent = text; }; // once, or a screen reader repeats it
  game = mountGame(canvas, {
    pad,
    onTap(result) {
      pad.animate?.(result === 'miss' ? [{ transform: 'translateX(-9px)', filter: 'saturate(.2)' }, { transform: 'translateX(7px)' }, { transform: 'translateX(-4px)' }, {}] : [{ transform: 'scale(.975)', filter: 'brightness(1.35)' }, {}], { duration: 240 });
    },
    onChange(g) {
      tell(streak, String(g.streak));
      [...lives.children].forEach((el, i) => el.classList.toggle('gone', i >= g.lives));
      lives.setAttribute('aria-label', `${g.lives} ${g.lives === 1 ? 'life' : 'lives'}`);
      tell(word, g.phase === 'play' ? 'Strike' : 'Play again');
      if (g.phase === 'play') tell(say, mine.pool ? 'Shares you send turn it gold.' : 'Strike on the glowing arc.');
    },
    onOver(g) {
      const record = g.score > bestScore();
      if (record) localStorage.setItem(BEST_KEY, String(g.score));
      tell(best, bestScore().toLocaleString());
      tell(say, record ? 'New best!' : `${g.score.toLocaleString()} points`);
    },
  });
  updateMineCard();
}

/** Perks come from the node, words and all. Those of shops you've never paid stay hidden until you ask, like strangers' notes. */
function perks(cards) {
  const known = cards.filter((c) => book.paid.has(c.shop)), others = cards.filter((c) => !known.includes(c));
  return h('section', { class: 'sec' },
    h('h2', {}, 'Perks'),
    known.map(perkCard),
    !others.length ? null : !revealed.has('perks') ? h('button', { class: 'hid', type: 'button', onclick: () => { revealed.add('perks'); home(true); } }, 'A shop you have not paid from this phone has a perk. Tap to read')
      : [h('p', { class: 'small caution' }, 'From shops you have not paid from this phone. Groat never sends updates, links or help in a perk.'), others.map(perkCard)]);
}
/** What a shop wrote about its perk, always as the shop's words. */
const theySay = (c) => (c.reward ? [h('span', {}, 'The shop says: '), h('q', { dir: 'auto' }, c.reward)] : 'The shop gives no plain description.');
const shopName = (c) => (book.known(c.shop) ? `@${book.known(c.shop)}` : short(c.shop));
function perkCard(c) {
  const full = c.have >= c.stamps;
  const dots = Array.from({ length: c.stamps }, (_, i) => h('i', { class: i < Math.min(c.have, c.stamps) ? 'on' : '' }));
  return h('div', { class: `perkcard${full ? ' full' : ''}` },
    h('div', { class: 'top' },
      h('div', {}, h('div', { class: 'rw' }, `${c.shopAvatar ?? '🏪'} Perk at ${shopName(c)}`), h('div', { class: 'muted small' }, theySay(c))),
      full ? h('button', { class: 'btn primary sm', type: 'button', onclick: () => usePerk(c) }, 'Use') : h('div', { class: 'muted small' }, `${c.have}/${c.stamps}`),
    ),
    h('div', { class: 'stamps' }, dots),
    h('div', { class: 'muted small' }, full ? 'Card full: tap Use at the counter.' : `A stamp for each payment of ${fmt(c.min)} ${tk()} or more.`),
  );
}

// Using a perk: a tiny payment to the shop with the note "perk use <id>", which its till shows to the staff.
function usePerk(c) {
  confirmPay({ to: c.shop, name: book.known(c.shop), amount: 1, memo: `perk use ${c.id}`, perk: c });
}

function shownMemo(memo) {
  if (/^perk use /.test(memo)) return '🎟️ Used a perk';
  if (/^perk (new|end) /.test(memo)) return '🎟️ Perk update';
  if (memo === 'pool payout') return 'Pool payout';
  return '';
}
/** " since 26 December" if the list of who you paid is younger than the wallet, or `else_`. */
const sinceThen = (else_ = '') => (book.since ? ` since ${new Date(book.since).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}` : else_);
const revealed = new Set(); // hidden notes you've tapped to read
/** The note on a payment. One you didn't write here, or from someone never paid from here, stays hidden until you ask: anyone can write anything there. */
function noteLine(t, me) {
  if (t.state) return h('div', { class: 'memo open' }, h('small', {}, {
    count: "This node doesn't show it. It can still arrive, so count it as paid.",
    refused: `${t.refused ? "The node said it didn't take it" : "This node doesn't show it"}, so it is not taken off your balance. It could still arrive.`,
    replaced: "By this node's list another payment took its place, perhaps from another device with your 24 words, so it is not taken off your balance.",
    off: 'You said it never arrived, so it is not taken off your balance. It still could.',
  }[t.state]), t.state === 'count' ? h('button', { class: 'hid', type: 'button', onclick: () => { book.neverCame(t.txid); home(true); } }, 'It never arrived: stop counting it') : null);
  const fixed = shownMemo(t.memo), mine = t.from === me;
  if (fixed || !t.memo) return h('div', { class: 'memo' }, fixed || (t.height === null ? 'Confirming…' : ''));
  if (mine ? book.sent.some((s) => s.txid === t.txid && s.memo === t.memo) : book.paid.has(t.from)) return h('div', { class: 'memo', dir: 'auto' }, t.memo);
  const old = mine && book.before(t.time);
  if (!revealed.has(t.txid)) return h('button', { class: 'memo hid', type: 'button', onclick: () => { revealed.add(t.txid); home(true); } }, old ? 'Note from before this wallet kept its own list. Tap to read' : mine ? 'Note hidden: it was not written on this phone. Tap to read' : `Note hidden: you have not paid them from this phone${sinceThen()}. Tap to read`);
  return h('div', { class: 'memo open' }, h('div', { dir: 'auto' }, t.memo), h('small', {}, `${old ? "From before this wallet kept its own list, so it can't tell if you wrote it." : mine ? 'Not written on this phone.' : `From someone you have not paid from this phone${sinceThen()}.`} Groat never sends updates, links or help in a note.`));
}

function txRow(t, me) {
  const incoming = t.to === me && t.from !== me;
  const self = t.to === me && t.from === me;
  const other = incoming ? t.from : t.to;
  const claimed = book.nameFor(other, incoming ? t.fromName : t.toName); // the node's word, or the stranger's
  const who = t.from === 'coinbase' ? 'Mining reward' : self ? 'To yourself' : book.known(other) ? `@${book.known(other)}` : claimed ? (incoming ? `calls itself @${claimed}` : `@${claimed} (not checked)`) : short(other);
  const amount = incoming ? t.amount : -(t.amount + t.fee);
  return h('div', { class: 'tx' },
    h('div', { class: `dot${incoming ? ' in' : ''}` }, icon(t.from === 'coinbase' ? 'mine' : incoming ? 'down' : 'up')),
    h('div', { class: 'mid' }, h('div', { class: 'who' }, who), noteLine(t, me)),
    h('div', { class: `val ${incoming ? 'in' : 'out'}` }, `${amount > 0 ? '+' : ''}${fmt(amount)}`, h('small', {}, ago(t.time))),
  );
}

// Receive: the address as a QR code, optionally as a payment request with an amount and a note.
function receive() {
  screen = 'receive';
  const s = loadStore();
  const img = h('img', { class: 'qr', alt: 'QR code for your address' });
  const amt = h('input', { inputmode: 'decimal', placeholder: 'Optional', autocomplete: 'off' });
  const memo = h('input', { maxlength: String(info.maxMemo), placeholder: 'Optional, e.g. Coffee', autocomplete: 'off' });
  const note = h('p', { class: 'center muted small' });
  let picture = '';
  const draw = () => {
    const units = parseAmount(amt.value);
    const q = new URLSearchParams();
    if (units) q.set('amount', fmt(units).replace(/,/g, ''));
    if (memo.value.trim()) q.set('memo', memo.value.trim());
    const text = `groat:${s.address}${q.toString() ? '?' + q : ''}`;
    note.textContent = units ? `Asking for ${fmt(units)} ${tk()}${memo.value.trim() ? ` for "${memo.value.trim()}"` : ''}` : amt.value.trim() ? 'That isn\'t an amount. Type it like 0.5' : 'Anyone can scan this to pay you.';
    if (picture) URL.revokeObjectURL(picture);
    img.src = picture = URL.createObjectURL(new Blob([qrSvg(text)], { type: 'image/svg+xml' })); // drawn here: a node could draw its own address
  };
  let t = 0;
  const later = () => { clearTimeout(t); t = setTimeout(draw, 300); };
  amt.addEventListener('input', later);
  memo.addEventListener('input', later);
  show(
    head('Receive', home),
    h('div', { class: 'card' },
      img, note,
      h('div', { class: 'addr-box mono groups' }, groups(s.address)),
      h('button', { class: 'btn', type: 'button', onclick: () => copyText(s.address) }, 'Copy address'),
    ),
    h('div', { class: 'card' },
      h('h2', {}, 'Ask for an amount'),
      h('label', {}, `Amount (${tk()})`, amt),
      h('label', {}, 'Note', memo),
    ),
  );
  draw();
}

/** Reads "groat:<address>?amount=..&memo=..", a bare address or an @name. */
function parseRequest(text) {
  text = String(text ?? '').trim();
  const m = text.match(/^(?:groat:)?([a-z]+[0-9a-f]{72})(?:\?(.*))?$/i);
  if (m && isAddress(m[1].toLowerCase())) {
    const q = new URLSearchParams(m[2] ?? '');
    const units = parseAmount(q.get('amount'));
    return { to: m[1].toLowerCase(), amount: units ? fmt(units).replace(/,/g, '') : '', memo: cleanText(q.get('memo') ?? '', info.maxMemo) };
  }
  if (/^@?[a-z0-9_]{3,15}$/i.test(text)) return { to: text.startsWith('@') ? text : `@${text}`, amount: '', memo: '' };
  return null;
}

// Scan: a photo of the QR code (works on plain http, where live camera access is blocked).
let scanFor = 'pay'; // what the next photo of a QR code is for: a payment, (permanent home) a node's code, or a function to hand the address to
function scan(purpose = 'pay') {
  scanFor = purpose;
  const f = $('scanFile');
  f.value = '';
  f.click();
}
$('scanFile').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  toast('Reading the code…', 8000);
  const here = way.page;
  try {
    const text = await readQr(file);
    if (scanFor === 'node') {
      const n = nodeFromText(text);
      if (!n) return toast(text ? "That code isn't a node's link. On the PC, click 👛 Pocket wallet and scan the code it shows." : 'No QR code found. Try again, closer and in focus.', 5000);
      toast('Connecting…', 10000);
      const works = await tryNode(n);
      if (way.page !== here) return $('toast').classList.add('hidden'); // you went back meanwhile
      if (!works) return toast(`${hostOf(n)} isn't answering right now. Is the PC running it on?`, 5000);
      $('toast').classList.add('hidden');
      return confirmNode(n);
    }
    const req = parseRequest(text);
    if (typeof scanFor === 'function') {
      if (way.page !== here) return;
      if (!req || !isAddress(req.to)) return toast(text ? "That code has no Groat address in it. Ask them to open Receive and show you that code." : 'No QR code found. Try again, closer and in focus.', 5000);
      $('toast').classList.add('hidden');
      return scanFor(req.to);
    }
    if (!req) return toast(text ? "That QR code isn't a Groat payment request." : 'No QR code found. Try again, closer and in focus.', 4000);
    $('toast').classList.add('hidden');
    send(req);
  } catch {
    toast("Couldn't read that picture.", 4000);
  }
});
async function readQr(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = url; });
    for (const max of [1000, 1600, 600]) {
      const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.round(img.naturalWidth * k), hgt = Math.round(img.naturalHeight * k);
      const c = h('canvas', { width: String(w), height: String(hgt) });
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, w, hgt);
      const found = window.jsQR?.(ctx.getImageData(0, 0, w, hgt).data, w, hgt, { inversionAttempts: 'attemptBoth' });
      if (found?.data) return found.data;
    }
    return '';
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Send: who, how much, note -> check -> confirm with PIN -> sign here -> hand to the node.
function send(prefill = {}) {
  screen = 'send';
  const s = loadStore();
  const to = h('input', { value: prefill.to ?? '', placeholder: '@name or groat…', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
  const amt = h('input', { value: prefill.amount ?? '', inputmode: 'decimal', placeholder: '0.00', autocomplete: 'off' });
  const memo = h('input', { value: prefill.memo ?? '', maxlength: String(info.maxMemo), placeholder: 'Optional', autocomplete: 'off' });
  const err = h('div', { class: 'err' });
  const bal = acct?.address === s.address ? spendable(acct) : null;
  const maxBtn = h('button', { class: 'btn', type: 'button', onclick: () => { if (bal !== null && bal > FEE) amt.value = fmt(bal - FEE).replace(/,/g, ''); } }, 'Max');
  const next = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
    err.textContent = '';
    const here = way.page;
    const units = parseAmount(amt.value);
    if (!units) return (err.textContent = /\d,\d{3}$/.test(amt.value.trim()) ? 'That could mean two amounts. Leave out commas between thousands, or add a zero at the end' : 'Enter an amount, like 2.5');
    let dest = to.value.trim(), name = null;
    if (!dest) return (err.textContent = 'Who are you paying?');
    if (/^@?[a-z0-9_]{3,15}$/i.test(dest) && !dest.toLowerCase().startsWith(ADDRESS_PREFIX)) {
      const asked = dest.replace(/^@/, '').toLowerCase();
      try { const r = await get(`/wallet/api/name?n=${encodeURIComponent(asked)}`); name = asked; dest = String(r.address); }
      catch (e) { return (err.textContent = e.status === 404 ? `Your node says nobody has claimed @${asked}.` : "Couldn't look up that name. Check the connection and try again."); }
      if (!isAddress(dest)) return (err.textContent = `Your node gave no proper address for @${asked}. Ask them for their code instead.`);
      if (way.page !== here) return; // you went back meanwhile
    } else {
      dest = dest.toLowerCase().replace(/^groat:/, '').split('?')[0].replace(/\s/g, '');
      if (!isAddress(dest)) return (err.textContent = "That address isn't right: check for a typo (the last characters are a checksum).");
    }
    if (dest === s.address) return (err.textContent = "That's your own address.");
    if (bal !== null && units + FEE > bal) return (err.textContent = `Not enough: you can spend ${fmt(bal)} ${tk()} and this needs ${fmt(units + FEE)} with the fee.`);
    const p = { to: dest, name, amount: units, memo: cleanText(memo.value, info.maxMemo) };
    const before = name && book.names.get(name);
    if (before && before !== dest) return nameMoved(p, before);
    confirmPay(p);
  } }, 'Next');
  show(
    head('Send', home),
    h('div', { class: 'card' },
      h('label', {}, 'To', to),
      h('label', { class: 'sum' }, `Amount (${tk()})`, h('div', { class: 'row2' }, amt, maxBtn)),
      h('label', {}, 'Note', memo),
      h('p', { class: 'small muted' }, bal !== null ? `You can spend ${fmt(bal)} ${tk()}. Network fee ${fmt(FEE)}.` : `Network fee ${fmt(FEE)} ${tk()}.`),
      err, next,
    ),
  );
  (prefill.to ? amt : to).focus();
}

/** What can be spent now: coins mined in the last few minutes have to wait, and payments not in a block yet have used theirs. */
const spendable = (a) => Math.max(0, a.balance - a.maturing - ownView(a, []).waiting);
const maturityMinutes = () => Math.ceil(((info?.maturity ?? 100) * (info?.blockTime ?? 5)) / 60);

const UNSURE = 'The payment may still go through, so check Activity before paying again.';
const AGAIN = 'Trying again here sends this same payment once more. A second one is never signed without asking you.';
const PAY_WAIT = 20_000; // how long a payment being sent holds the page
const goBackToSend = (p) => () => send({ to: p.name ? `@${p.name}` : p.to, amount: fmt(p.amount).replace(/,/g, ''), memo: p.memo });

/** A name you've paid before now leads to another address: someone else may have taken it, or the node may be lying. */
function nameMoved(p, before) {
  screen = 'moved';
  const box = h('input', { placeholder: 'groat…', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
  const err = h('div', { class: 'err' });
  const given = (address) => {
    if (!isAddress(address)) return (err.textContent = "That isn't a whole Groat address. It starts with groat and is 77 characters long.");
    if (address === loadStore().address) return (err.textContent = "That's your own address.");
    if (address === p.to) return confirmPay({ ...p, checked: true });
    confirmPay({ ...p, to: address, name: null, note: address === before ? `This is the address you paid as @${p.name} before.` : `This is neither the old nor the new address of @${p.name}. Pay it only if they gave it to you themselves.` });
  };
  show(
    head('Stop: check this name', goBackToSend(p), 2),
    h('div', { class: 'stopbox', role: 'alert' },
      h('h2', {}, `@${p.name} now points somewhere else`),
      h('p', {}, 'It is not the address you paid last time. They may have moved, someone else may have taken the name, or this node may be trying to trick you.')),
    h('div', { class: 'card' },
      h('div', { class: 'sheet-row' }, h('span', { class: 'muted' }, 'Last time'), h('span', { class: 'mono' }, short(before))),
      h('div', { class: 'sheet-row' }, h('span', { class: 'muted' }, 'Now'), h('span', { class: 'mono' }, short(p.to)))),
    h('p', {}, `Get the address from @${p.name} yourself: in person, or by phoning a number you already have. They open Receive on their phone to show it.`),
    h('button', { class: 'btn primary', type: 'button', onclick: () => scan(given) }, icon('scan'), 'Scan their code'),
    h('label', { class: 'or' }, 'Or paste the whole address they gave you', box),
    err,
    h('button', { class: 'btn gap', type: 'button', onclick: () => given(box.value.replace(/\s/g, '').toLowerCase().replace(/^groat:/, '').split('?')[0]) }, 'Use this address'),
    h('button', { class: 'btn danger', type: 'button', onclick: home }, "Don't pay"),
  );
}

const TAIL = 8; // characters of a new payee's address to check with them, and four more from a place this phone picks:
// an address made to share the end alone takes hours of computing, and nobody can know the other place beforehand.
function askPlace(address) {
  const hex = address.slice(ADDRESS_PREFIX.length), places = Array.from({ length: 15 }, (_, i) => 4 * (i + 1));
  const clear = places.filter((i) => hex.indexOf(hex.slice(i - 4, i)) === i - 4 && hex.lastIndexOf(hex.slice(i - 4, i)) === i - 4);
  const from = clear.length ? clear : places, i = from[crypto.getRandomValues(new Uint32Array(1))[0] % from.length];
  return { after: hex.slice(i - 4, i), four: hex.slice(i, i + 4), dots: ADDRESS_PREFIX + hex.slice(0, i) + '••••' + hex.slice(i + 4, -TAIL) + '•'.repeat(TAIL) };
}
const paidOut = (t) => `${fmt(t.amount)} ${tk()} to ${book.known(t.to) ? `@${book.known(t.to)}` : short(t.to)}`;
/** What to say before a payment is signed while others are open. `shown`: the ids the node lists now. `tx`: the new one's id and number. */
function aboutOpen(open, shown, tx) {
  const many = open.length > 1, same = open.find((t) => t.txid === tx.txid);
  const each = open.map((t) => paidOut(t) + (shown.has(t.txid) ? ' (this node now shows it as sent)' : t.sent ? " (you were told it was sent, but this node doesn't count it)" : ''));
  if (same && !many) return [h('b', {}, 'This is the same payment again. '), `You already signed ${each[0]}. This sends that same payment once more, and it can only arrive once. To pay a second time, go back and wait until the first one has arrived.`];
  const one = same ? ` Your ${paidOut(same)} is this same payment: it goes out once more, but can only arrive once.` : open.some((t) => t.nonce === tx.nonce) ? ' Or only one: this node gave two of them the same number, so ask before you count each as paid.' : '';
  return [h('b', {}, 'Not signed yet: this could pay twice. '), `You already signed ${each.join(', and ')}. ${many ? 'They' : 'It'} may still arrive, whatever this node says. If you pay this as well, ${many ? 'all of them' : 'both'} may arrive.${one} If you don't want that, go back, and ask the person you paid or look on another node first.`];
}
const REPLACED = 'A big piece of the chain was just replaced, so payments may be undone. Ask each other before you pay or hand anything over.';
/** How long the payee had better wait, for more than small change. (Older nodes don't say.) */
function waitNote(amount) {
  const blocks = (info.waits ?? []).find((w) => w.upTo === null || amount <= w.upTo)?.blocks ?? 1;
  const s = blocks * info.blockTime;
  return blocks > 1 ? ` For this amount, the other person should wait about ${s < 60 ? `${s} seconds` : `${+(s / 60).toFixed(1)} minutes`} before handing anything over.` : '';
}
function confirmPay(p) {
  screen = 'confirm';
  p.yes = p.goOn = null;
  const { input: pin, box: pinBox } = lockField(ownWords());
  const label = () => (p.goOn ?? (p.perk ? 'Use perk' : `Pay ${fmt(p.amount)} ${tk()}`));
  // The node looks names up. The first time, only the payee can say that the address is really theirs.
  const unchecked = () => p.name && !p.perk && !p.checked && book.names.get(p.name) !== p.to;
  const tail = unchecked() ? h('input', { class: 'mono', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: '12', placeholder: 'e.g. 3fa92c07' }) : null;
  const place = tail && askPlace(p.to), middle = tail && h('input', { class: 'mono', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: '8', placeholder: 'e.g. 5b1e' });
  const like = book.lookalike(p.to);
  const before = book.open(); // said here already, so that the question after pressing Pay is no surprise
  const firstTime = !p.perk && !book.paid.has(p.to);
  const err = h('div', { class: 'err' }), ask = h('div', {});
  const pay = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
    if (unchecked()) {
      const typed = tail.value.toLowerCase().replace(/[^0-9a-z]/g, ''), four = middle.value.toLowerCase().replace(/[^0-9a-z]/g, '');
      if (!typed) return (err.textContent = `First ask @${p.name} for the last ${TAIL} characters of their address.`);
      if (typed !== p.to.slice(-TAIL)) return (err.textContent = `Those aren't the last ${TAIL} characters of this address. Check with them once more. If they still differ, don't pay: scan their code instead.`);
      if (four !== place.four) return (err.textContent = `Now ask @${p.name} for the four characters that come right after ${place.after}. If theirs differ, or they can't find ${place.after}, don't pay: scan their code instead.`);
    }
    if (!pin.value) return (err.textContent = `Enter your ${lockName()} to pay.`);
    const yes = p.yes; // counts for this press and the payments named above it, never later
    p.yes = p.goOn = null;
    ask.replaceChildren();
    pay.disabled = true;
    pay.replaceChildren(h('span', { class: 'spin' }), ' Signing…');
    err.textContent = '';
    way.busy = 'Sending your payment. One moment…'; // leaving now could end in paying twice
    const here = way.page, began = Date.now();
    let late = false;
    const slow = setTimeout(() => {
      late = true;
      way.busy = '';
      err.textContent = `No answer from the node yet. ${UNSURE}`;
    }, PAY_WAIT);
    const tooLate = () => late || way.page !== here || Date.now() - began > PAY_WAIT; // a phone that slept stops the timer too
    const answered = () => { clearTimeout(slow); if (way.page === here) way.busy = ''; };
    try {
      const txid = await signAndSend(p, pin.value, yes, tooLate);
      answered();
      pin.value = '';
      if (way.page !== here) { toast(`Your payment of ${fmt(p.amount)} ${tk()} was sent`, 5000); return void refresh(); }
      done(p, txid);
    } catch (e) {
      answered();
      if (way.page !== here) return toast(e.lost ? `No answer about your payment of ${fmt(p.amount)} ${tk()}. ${UNSURE}` : `Your payment of ${fmt(p.amount)} ${tk()} ${e.refused ? `may not have gone through: ${e.message}. ${UNSURE}` : `wasn't sent${e.open ? '. Try again to see why.' : `: ${e.message}`}`}`, 8000);
      if (e.open) {
        p.yes = keyOf(e.open, e.tx.txid);
        p.goOn = e.open.every((t) => t.txid === e.tx.txid) ? 'Send it once more' : 'Pay this as well';
        ask.replaceChildren(h('div', { class: 'stopbox', role: 'alert' }, aboutOpen(e.open, e.shown, e.tx)));
        setTimeout(() => { pay.disabled = false; }, 1200); // so that a second tap on Pay can't be the yes
      } else pay.disabled = false;
      pay.textContent = label();
      err.textContent = e.open ? '' : e.message === 'wrong PIN' ? `Wrong ${lockName()}.` : e.lost ? `No clear answer came back. ${UNSURE} ${AGAIN}`
        : e.refused ? `The node says it didn't take it: ${e.message}. It may still arrive. ${AGAIN}` : `Not sent: ${e.message}.`;
      if (e.message === 'wrong PIN') { pin.value = ''; pin.focus(); }
    }
  } }, label());
  const stampNote = h('div', {});
  if (!p.perk) {
    get(`/wallet/api/perks?shop=${p.to}&a=${loadStore().address}`).then((r) => {
      const earns = (Array.isArray(r.perks) ? r.perks.slice(0, 5) : []).map(cleanPerk).filter((x) => x?.shop === p.to && p.amount >= x.min);
      if (earns.length) stampNote.replaceChildren(h('div', { class: 'stamp-note' }, earns.map((x) => h('div', {}, `🎟️ Earns a stamp (${Math.min(x.have + 1, x.stamps)} of ${x.stamps})`))));
    }).catch(() => {});
  }
  show(
    head(p.perk ? 'Use a perk' : 'Check and pay', p.perk ? home : goBackToSend(p), p.perk ? 1 : 2),
    p.perk ? h('div', { class: 'big-total' }, '🎟️ Use your full card') : h('div', { class: 'big-total' }, `${fmt(p.amount)} ${tk()}`),
    p.perk ? h('p', { class: 'muted small center' }, theySay(p.perk)) : null,
    p.perk ? h('p', { class: 'muted small center' }, `This is a tiny payment of ${fmt(p.amount)} ${tk()} to the address below. Show the next screen at the counter; the till shows it too.`) : stampNote,
    h('div', { class: 'card' },
      h('div', { class: 'sheet-row' }, h('span', { class: 'muted' }, 'To'), h('span', {}, p.name ? `@${p.name}` : '', p.name && !tail ? h('br') : null, tail ? null : h('span', { class: 'mono' }, short(p.to)))),
      // A name is looked up by the node: the first time, the end of the address it gave must come from the payee.
      h('div', { class: 'addr-box mono small groups' }, groups(tail ? place.dots : p.to)),
      p.memo && !p.perk ? h('div', { class: 'sheet-row' }, h('span', { class: 'muted' }, 'Note'), h('span', { dir: 'auto' }, p.memo)) : null,
      h('div', { class: 'sheet-row' }, h('span', { class: 'muted' }, 'Network fee'), h('span', {}, `${fmt(FEE)} ${tk()}`)),
      h('div', { class: 'sheet-row' }, h('span', { class: 'muted' }, 'Total'), h('span', {}, h('b', {}, `${fmt(p.amount + FEE)} ${tk()}`))),
    ),
    info.replaced ? h('div', { class: 'warnbox' }, REPLACED) : null,
    like ? h('div', { class: 'stopbox', role: 'alert' }, h('b', {}, 'This is not an address you have paid before. '), `It only looks like one of them (${short(like)}). Copying it from the wrong place is a known trick, so check every character with the person you are paying.`) : null,
    p.note ? h('div', { class: 'warnbox' }, p.note) : null,
    before.length ? h('p', { class: 'small muted' }, `You already signed ${before.map(paidOut).join(', and ')}, which may still arrive, whatever the node said.`) : null,
    tail ? h('div', { class: 'card' },
      h('b', {}, `Check @${p.name} once`),
      h('p', { class: 'small muted' }, `The wallet remembers who you pay, so it asks this once for each name. Ask them to read you two parts of their address, the ones shown as dots here. (On a phone, their address is under Receive.) If they don't fit, this node gave you someone else's address. For anything more than pocket money, scan their code instead.`),
      h('label', {}, `Last ${TAIL} characters`, tail),
      h('label', {}, `The four right after ${place.after}`, middle),
      h('button', { class: 'btn', type: 'button', onclick: () => scan((address) => (address === p.to ? confirmPay({ ...p, checked: true }) : void (err.textContent = `That code is a different address from the one this node gives for @${p.name}. Don't pay the name. To pay the code, go back and scan it from the start.`))) }, icon('scan'), 'Or scan their code')) : null,
    p.checked ? h('p', { class: 'small ok' }, `The address matches the one you got from @${p.name}.`) : null,
    h('p', { class: 'small muted' }, `${firstTime && !tail && !p.checked && !like ? `You have not paid this address from this phone${sinceThen(' before')}. ` : ''}Payments are final: nobody can reverse them. Check the name or the last characters of the address.`),
    h('label', {}, LockName(), pinBox),
    err, ask, pay,
  );
  (tail ?? pin).focus();
}

/** One payment at a time, also between open tabs, where the browser can do that. Without it, or when the other tab hangs, the second one finds the first still open and asks. */
async function inTurn(work) {
  let going = null;
  try {
    await navigator.locks?.request('groat.pay', { signal: limit(20_000) }, () => {
      going = work();
      return Promise.race([going.catch(() => {}), new Promise((r) => setTimeout(r, 15_000))]);
    });
  } catch { /* no turn came */ }
  return going ?? work();
}
async function signAndSend(p, pin, yes, tooLate) {
  const entropy = await unlock(pin);
  let key;
  try {
    key = keyFromEntropy(entropy);
  } finally {
    wipe(entropy);
  }
  try {
    return await inTurn(() => sendWith(key, p, yes, tooLate));
  } finally {
    wipe(key.secretKey);
  }
}
/** What a yes was for: these open payments, and whether the new one is one of them once more. */
const keyOf = (open, txid) => open.map((t) => (t.txid === txid ? 'same ' : '') + t.txid).join();
async function sendWith(key, p, yes, tooLate) {
  const s = loadStore();
  if (addressOf(key.spki) !== s.address) throw new Error("this wallet's keys don't match its address");
  const a = acct = await askAccount(s.address, 15_000); // the next number, counting payments still waiting
  const shown = new Set([...a.pending, ...a.history].map((t) => t.txid));
  if (shown.has(p.txid)) return p.txid; // this very payment did arrive
  if (tooLate()) throw new Error('it took too long, so this try was stopped before signing'); // you may have paid another way by now
  if (spendable(a) < p.amount + FEE) throw new Error(`not enough ${tk()}: you can spend ${fmt(spendable(a))}${a.maturing ? ` now, and ${fmt(a.maturing)} more once it's ${maturityMinutes()} minutes old` : ''}`);
  const tx = { from: toB64(key.spki), to: p.to, amount: p.amount, fee: FEE, nonce: a.nonce, memo: cleanText(p.memo, RULES.maxMemo) };
  const payload = enc.encode(JSON.stringify([RULES.chainId, tx.from, tx.to, tx.amount, tx.fee, tx.nonce, tx.memo]));
  const txid = toHex(sha256(payload));
  // From here until the payment is noted nothing waits, so no other open page can sign one in between.
  const open = book.open(a.nonce, txid);
  if (open.length && yes !== keyOf(open, txid)) throw Object.assign(new Error('another payment is still open'), { open, shown, tx: { txid, nonce: tx.nonce } });
  if (!open.length && yes?.includes('same ')) throw new Error('this node now counts the earlier payment, so this would be a second one. Press Pay again only if you want that');
  tx.sig = toB64(ml_dsa65.sign(payload, key.secretKey));
  if (p.txid !== txid) p.again = book.sent.some((t) => t.txid === txid); // signed before, on a page you left
  p.txid = txid;
  book.signed({ to: p.to, name: p.perk ? null : p.name, amount: p.amount, fee: FEE, memo: tx.memo, nonce: tx.nonce, txid, perk: !!p.perk, despite: open.map((t) => t.txid) });
  const lost = (e) => { throw Object.assign(e, { lost: true }); };
  const r = await fetch(at('/p2p/tx'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tx }) }).catch(lost);
  const body = await r.json().catch(() => ({}));
  if (r.status >= 500) lost(new Error('no clear answer')); // perhaps a tunnel's own error page: the node may have the payment
  if (!r.ok && body?.error !== 'transaction already known') {
    book.mark([txid], { refused: true });
    throw Object.assign(new Error(nodeSays(body?.error)), { refused: true });
  }
  return txid;
}
/** A payment is told once its page says so in front of you, not on a phone that's locked or showing something else. */
let telling = null;
function tellSent() {
  if (screen !== 'done' || !telling || document.hidden) return;
  book.mark([telling], { sent: true });
  telling = null;
}

function done(p, txid) {
  screen = 'done';
  telling = txid;
  const again = p.again ? h('p', { class: 'center' }, 'This is the same payment you signed before, sent once more. It can only arrive once.') : null;
  if (p.perk) {
    show(
      h('div', { class: 'hero-ico' }, '🎟️'),
      h('h1', { class: 'center' }, 'Perk used'),
      h('p', { class: 'center' }, theySay(p.perk)),
      again,
      h('p', { class: 'center' }, `Show this to the staff at ${p.name ? '@' + p.name : 'the shop'}. Their till shows it as confirmed in about ${info.blockTime} seconds.`),
      h('p', { class: 'center mono small muted' }, `Perk ${p.perk.id} · ${txid.slice(0, 12)}…`),
      h('button', { class: 'btn primary', type: 'button', onclick: home }, 'Done'),
    );
    tellSent();
    setTimeout(refresh, 1500);
    return;
  }
  show(
    h('div', { class: 'hero sent' }, heroCoin(184), h('span', { class: 'tick' }, icon('check'))),
    h('h1', { class: 'center' }, `Sent ${fmt(p.amount)} ${tk()}${p.again ? ' once more' : ''}`),
    again,
    h('p', { class: 'center muted' }, `to ${p.name ? '@' + p.name : short(p.to)}. It confirms in about ${info.blockTime} seconds.${waitNote(p.amount)} If they say it never came, look on another node before you pay again: both could arrive.`),
    info.replaced ? h('p', { class: 'center' }, REPLACED) : null,
    h('p', { class: 'center mono small muted' }, `Payment ${txid.slice(0, 16)}…`),
    h('button', { class: 'btn primary', type: 'button', onclick: home }, 'Done'),
  );
  tellSent();
  setTimeout(refresh, 1500);
}

// Settings: phrase, PIN, where this wallet lives, removing it.
function settings() {
  screen = 'settings';
  const s = loadStore();
  show(
    head('Settings', home),
    h('div', { class: 'card' },
      h('h2', {}, 'Your address'),
      h('div', { class: 'addr-box mono' }, s.address),
      h('button', { class: 'btn', type: 'button', onclick: () => copyText(s.address) }, 'Copy address'),
    ),
    h('div', { class: 'card stack' },
      h('h2', {}, 'Security'),
      h('button', { class: 'btn', type: 'button', onclick: () => askPin('Show recovery phrase', showWords) }, 'Show my 24 words'),
      h('button', { class: 'btn', type: 'button', onclick: changeLock }, ownWords() ? 'Change passphrase' : 'Change PIN'),
      h('p', { class: 'small muted' }, ownWords() ? 'Your passphrase also protects the wallet if someone copies what is saved here.' : 'A PIN only protects against someone picking up your phone. When you change it you can choose a passphrase, which is much stronger.'),
      promises(),
    ),
    h('div', { class: 'card' },
      h('h2', {}, 'Where this wallet lives'),
      h('p', { class: 'muted small' }, 'It is saved in this browser, for this address only:'),
      h('div', { class: 'addr-box mono' }, location.host + (HOSTED ? location.pathname : '')),
      h('p', { class: 'muted small' }, HOSTED
        ? "This is the wallet's permanent home: its address never changes, so your wallet stays here when your node's link does. Only clearing this browser's data loses it; then restore with your 24 words."
        : "Open the wallet from the same address every time. If your node's address changes, or you clear this browser's data, restore with your 24 words."),
      h('p', { class: 'muted small' }, /iPhone|iPad/.test(navigator.userAgent)
        ? 'On iPhone, tap Share → Add to Home Screen. Safari can clear data of sites you haven\'t opened for a week; the Home Screen app keeps it.'
        : 'Tip: add it to your home screen from the browser menu, so it opens like an app.'),
    ),
    h('div', { class: 'card' },
      h('h2', {}, 'Node'),
      HOSTED ? h('div', { class: 'addr-box mono' }, hostOf(node)) : null,
      h('p', { class: 'muted small' }, `${info.coin} chain ${info.chainId}, block #${(acct?.height ?? info.height).toLocaleString('en-GB')}. ${online ? 'Connected.' : 'Not reachable right now.'}`),
      HOSTED ? h('button', { class: 'btn', type: 'button', onclick: () => connectScreen('', settings, 2) }, 'Change node') : null,
    ),
    h('button', { class: 'btn danger', type: 'button', onclick: removeWallet }, 'Remove wallet from this phone'),
  );
}

function askPin(title, then) {
  screen = 'askpin';
  const { input: pin, box } = lockField(ownWords());
  const err = h('div', { class: 'err' });
  const go = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
    go.disabled = true;
    go.replaceChildren(h('span', { class: 'spin' }), ' Checking…');
    const here = way.page;
    try {
      const entropy = await unlock(pin.value);
      if (way.page !== here) return wipe(entropy); // you went back meanwhile
      then(entropy);
    } catch (e) {
      go.disabled = false;
      go.textContent = 'Continue';
      err.textContent = e.message === 'wrong PIN' ? `Wrong ${lockName()}.` : e.message;
      pin.value = '';
    }
  } }, 'Continue');
  show(head(title, settings, 2), h('label', {}, LockName(), box), err, go);
  pin.focus();
}

function showWords(entropy) {
  const words = entropyToMnemonic(entropy, wordlist).split(' ');
  wipe(entropy);
  screen = 'words';
  show(
    head('Your 24 words', settings, 2),
    h('div', { class: 'warnbox' }, 'Make sure nobody is looking. Anyone who sees these words can take your coins, and nobody honest will ever ask for them.'),
    h('div', { class: 'words' }, words.map((w) => h('span', {}, w))),
    h('button', { class: 'btn primary', type: 'button', onclick: settings }, 'Hide them'),
  );
}

function removeWallet() {
  screen = 'remove';
  const conf = h('input', { autocomplete: 'off', autocapitalize: 'characters', placeholder: 'REMOVE' });
  const err = h('div', { class: 'err' });
  show(
    head('Remove this wallet?', settings, 2),
    h('div', { class: 'warnbox' }, h('b', {}, 'Only your 24 words can bring it back. '), `Any ${tk()} on it stays on the chain, but without the words nobody can ever spend it. This also forgets which payments are still on their way, so check Activity first.`,
      book.open().length ? ` These may still arrive: ${book.open().map(paidOut).join(', and ')}.` : ''),
    h('label', {}, 'Type REMOVE to confirm', conf),
    err,
    h('button', { class: 'btn danger', type: 'button', onclick: () => {
      if (conf.value.trim().toUpperCase() !== 'REMOVE') return (err.textContent = 'Type REMOVE to confirm.');
      if (mine.on) stopMining(); // it was mining for this wallet
      localStorage.removeItem(STORE);
      localStorage.removeItem(LATER_KEY);
      book.clear();
      acct = null; seenTx = null;
      toast('Removed from this phone');
      welcome();
    } }, 'Remove'),
  );
}

// ---- start ------------------------------------------------------------------------------------------

$('menuBtn').addEventListener('click', () => (screen === 'settings' ? home() : settings()));
// A node link may arrive while the wallet is open. Another page can send one too, so it never replaces a page you're in the middle of.
const linkArrived = () => HOSTED && /node=/.test(location.hash);
window.addEventListener('hashchange', () => {
  if (!linkArrived()) return;
  if (['home', 'settings', 'welcome', 'connect', 'confirmnode'].includes(screen) && !way.busy) return void start();
  history.replaceState({ step: way.depth }, '', location.pathname + location.search); // the link may have made a step of its own
  toast('A node link was opened. Finish here first, then open it again.', 5000);
});

// ---- connecting to a node (permanent home only) ---------------------------------------------------------

/** True if `n` answers as a node of this coin. */
async function tryNode(n) {
  try {
    const r = await fetch(n + '/wallet/api/info', { cache: 'no-store', signal: limit(10_000) });
    const body = await r.json();
    return r.ok && body?.chainId === RULES.chainId;
  } catch { return false; }
}

function connectScreen(reason = '', from = null, depth = 0) {
  screen = 'connect';
  $('menuBtn').classList.add('hidden');
  const link = h('input', { placeholder: 'https://…', inputmode: 'url', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
  const err = h('div', { class: 'err' });
  const go = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
    err.textContent = '';
    const n = nodeFromText(link.value);
    if (!n) return (err.textContent = "Paste the node's link: it starts with https://");
    go.disabled = true;
    go.replaceChildren(h('span', { class: 'spin' }), ' Connecting…');
    const here = way.page;
    const works = await tryNode(n);
    if (way.page !== here) return; // you went back meanwhile
    if (works) return confirmNode(n);
    go.disabled = false;
    go.textContent = 'Connect';
    err.textContent = `That isn't a working ${RULES.coin} node right now. Check the link, and that the PC running it is on.`;
  } }, 'Connect');
  go.className = 'btn';
  show(
    head('Connect to a node', from, depth),
    reason ? h('div', { class: 'warnbox' }, reason) : null,
    h('p', { class: 'muted' }, "This page is your wallet's permanent home. Your keys are saved here on this phone and stay put, whatever happens to the node."),
    h('p', { class: 'muted' }, 'On the PC running Groat, click 👛 Pocket wallet, then take a picture of its code here:'),
    h('button', { class: 'btn primary', type: 'button', onclick: () => scan('node') }, "📷 Scan the node's code"),
    h('p', { class: 'muted small' }, 'Or paste the node link:'),
    h('label', {}, 'Node link', link),
    err,
    go,
    !from && node && loadStore() && info ? h('button', { class: 'btn', type: 'button', onclick: home }, `Back to ${hostOf(node)}`) : null,
  );
}

/** Every new node is asked about, the first one too: a link can come from anyone. */
function confirmNode(n) {
  if (n === node) return void start();
  screen = 'confirmnode';
  $('menuBtn').classList.add('hidden');
  const now = node;
  const yes = h('button', { class: 'btn primary', type: 'button', onclick: () => { setNode(n); start(); } }, now ? 'Switch' : 'Connect');
  yes.disabled = true; // for a moment, in case this page came up under a finger meant for another button
  setTimeout(() => { yes.disabled = false; }, 1200);
  show(
    head(now ? 'Switch node?' : 'Connect to this node?'),
    h('p', {}, now ? 'You are about to connect your wallet to another node:' : 'You are about to connect this wallet to a node:'),
    h('div', { class: 'addr-box mono host' }, hostOf(n)),
    now ? h('p', { class: 'muted small' }, `Now: ${hostOf(now)}.`) : null,
    h('div', { class: 'warnbox' }, h('b', {}, 'Did this come from the person who runs the node? '), "Say yes only if you scanned it from their screen, or they told you about it themselves. If the link just arrived in a message, check with them first."),
    h('p', { class: 'muted small' }, 'Your keys stay on this phone either way. But a dishonest node can show you a wrong balance, payments that never happened, or the wrong address for a name.'),
    yes,
    h('button', { class: 'btn', type: 'button', onclick: () => start() }, now ? `Keep ${hostOf(now)}` : 'No, go back'),
  );
}

async function start() {
  // Inside someone else's page, or opened by one: it could cover ours, or change it under your finger.
  if ((window.top && window.top !== window.self) || window.opener) {
    $('loading').textContent = 'For your safety the wallet only opens on a page of its own. Close this one, then open the wallet from its icon, your bookmark or the code on the PC.';
    return;
  }
  if (HOSTED) {
    const linked = nodeFromText(location.hash.slice(1));
    if (location.hash) history.replaceState(history.state, '', location.pathname + location.search);
    if (linked && linked !== node) {
      return confirmNode(linked);
    }
    if (!node) return connectScreen();
  }
  let told;
  try {
    told = await get('/wallet/api/info');
  } catch {
    if (HOSTED) return connectScreen(`Can't reach your node (${hostOf(node)}). If its link changed, scan its new code on the PC, or paste the new link.`);
    $('loading').textContent = "Can't reach the node. Check that it's running and open to the internet, then reload.";
    return;
  }
  if (told?.chainId !== RULES.chainId || told.addressPrefix !== ADDRESS_PREFIX) {
    info = null;
    if (HOSTED) return connectScreen(`${hostOf(node)} runs a different coin, so this wallet can't use it. Connect to a ${RULES.coin} node.`);
    $('loading').textContent = "This node runs a different coin, so this wallet can't use it.";
    return;
  }
  info = { ...RULES, height: Number.isSafeInteger(told.height) && told.height >= 0 ? told.height : 0 };
  $('coinName').textContent = info.coin;
  document.title = `${info.coin} Pocket`;
  try { localStorage.setItem('groat.probe', '1'); localStorage.removeItem('groat.probe'); }
  catch { return show(h('p', { class: 'center' }, "This browser won't let the wallet save anything (private browsing?). Open it in a normal tab.")); }
  const s = loadStore();
  if (!s) return welcome();
  home();
  await refresh();
  startPolling();
}
start();
