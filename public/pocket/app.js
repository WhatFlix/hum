// Groat Pocket: a phone wallet whose keys never leave the phone.
//
// The recovery phrase's 32 bytes are kept in this browser's storage, encrypted with the PIN
// (scrypt N=2^15 + AES-256-GCM). They are decrypted only for a moment, to sign a payment or show the
// words, and never sent anywhere. Keys are made exactly like the PC wallet's (see src/crypto.ts), so the
// same 24 words work in both. The node this page came from only sees public data and signed payments.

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

const STORE = 'groat.pocket.v1';
const FEE = 10_000; // 0.0001, the same fee the PC dashboard uses
const SPKI_PREFIX = hexToBytes('308207b2300b0609608648016503040312038207a100'); // DER header of an ML-DSA-65 public key
const KDF = { N: 2 ** 15, r: 8, p: 1, dkLen: 32 };
const enc = new TextEncoder();

let info = null; // the node's /wallet/api/info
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
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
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
const ADDRESS_PREFIX = 'groat';
const short = (a) => (a.length > 20 ? `${a.slice(0, ADDRESS_PREFIX.length + 6)}…${a.slice(-4)}` : a);
const tk = () => info?.ticker ?? 'GROAT';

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
async function saveWallet(entropy, pin) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const key = await scryptAsync(enc.encode(pin), salt, KDF);
  const ct = gcm(key, iv).encrypt(entropy);
  wipe(key);
  const address = addressOf(keyFromEntropy(entropy).spki);
  const store = { v: 1, address, kdf: { ...KDF, salt: toB64(salt) }, iv: toB64(iv), ct: toB64(ct), created: new Date().toISOString() };
  localStorage.setItem(STORE, JSON.stringify(store));
  if (JSON.parse(localStorage.getItem(STORE)).ct !== store.ct) throw new Error('this browser did not save the wallet');
  navigator.storage?.persist?.().catch(() => {}); // ask the browser not to clear it when space runs low
  return store;
}
/** Decrypts the phrase bytes with the PIN; throws "wrong PIN". The caller must wipe() the result. */
async function unlock(pin) {
  const s = loadStore();
  const key = await scryptAsync(enc.encode(pin), fromB64(s.kdf.salt), { N: s.kdf.N, r: s.kdf.r, p: s.kdf.p, dkLen: 32 });
  try {
    return gcm(key, fromB64(s.iv)).decrypt(fromB64(s.ct));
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

const HOME_CHAIN = document.querySelector('meta[name="groat-hosted"]')?.getAttribute('content') || '';
const HOSTED = !!HOME_CHAIN;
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

async function get(path) {
  const r = await fetch(at(path), { cache: 'no-store' });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(body.error ?? `the node answered ${r.status}`), { status: r.status });
  return body;
}
function setOnline(ok) {
  online = ok;
  const b = $('netBanner');
  b.textContent = ok ? '' : HOSTED
    ? `Can't reach your node (${hostOf(node)}) right now. Your coins and keys are safe. If its link changed, scan its new code: ⚙ → Node → Change node.`
    : "Can't reach the node right now. Your coins and keys are safe; it will update when it's back.";
  b.classList.toggle('hidden', ok);
}
async function refresh() {
  const s = loadStore();
  if (!s) return;
  try {
    const a = await get(`/wallet/api/account?a=${s.address}`);
    setOnline(true);
    const ids = [...a.pending, ...a.history].map((t) => t.txid);
    if (seenTx) {
      const fresh = [...a.pending, ...a.history].filter((t) => !seenTx.has(t.txid) && t.to === s.address && t.from !== s.address && t.from !== 'coinbase');
      for (const t of fresh) toast(`Received ${fmt(t.amount)} ${tk()}${t.fromName ? ` from @${t.fromName}` : ''}`, 4000);
    }
    seenTx = new Set(ids);
    acct = a;
    if (screen === 'home') renderHome();
  } catch {
    setOnline(false);
  }
}
function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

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
/** Undoes a press of the back button: the step it left is still ahead, so nothing needs adding. */
function stay() {
  way.moving = setTimeout(() => { way.moving = 0; }, 1000);
  history.go(way.depth - step());
}
window.addEventListener('popstate', () => {
  if (!screen) return;
  if (way.moving) return moved(); // our own doing, not the back button
  if (way.busy) { toast(way.busy); return stay(); }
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
    location.protocol === 'https:' ? null : h('div', { class: 'warnbox' }, h('b', {}, 'Pocket money only. '), 'This page reaches your node over plain http, so keep larger amounts in the PC wallet.'),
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
    h('p', { class: 'muted' }, 'These 24 words are your wallet. If this phone is lost, broken or wiped, they bring every coin back.'),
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
    ta, err,
    h('button', { class: 'btn primary', type: 'button', onclick: () => {
      const phrase = ta.value.trim().toLowerCase().split(/\s+/).join(' ');
      if (phrase.split(' ').length !== 24) return (err.textContent = `That's ${phrase ? phrase.split(' ').length : 0} words; a phrase has 24.`);
      if (!validateMnemonic(phrase, wordlist)) return (err.textContent = "Those words don't form a valid phrase. Check each word and the order.");
      choosePin(mnemonicToEntropy(phrase, wordlist), restoreStart, 2);
    } }, 'Restore'),
  );
}

function choosePin(entropy, from, depth) {
  screen = 'pin';
  const a = h('input', { class: 'pin', type: 'password', inputmode: 'numeric', autocomplete: 'new-password', maxlength: '12' });
  const b = h('input', { class: 'pin', type: 'password', inputmode: 'numeric', autocomplete: 'new-password', maxlength: '12' });
  const err = h('div', { class: 'err' });
  const go = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
    if (!/^\d{6,12}$/.test(a.value)) return (err.textContent = 'Use 6 to 12 digits.');
    if (/^(\d)\1+$/.test(a.value) || '0123456789012'.includes(a.value) || '9876543210987'.includes(a.value)) return (err.textContent = 'Too easy to guess. Pick another PIN.');
    if (a.value !== b.value) return (err.textContent = "The two PINs don't match.");
    go.disabled = true;
    go.replaceChildren(h('span', { class: 'spin' }), ' Locking your wallet…');
    way.busy = 'Locking your wallet…';
    try {
      try { await saveWallet(entropy, a.value); } finally { way.busy = ''; }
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
  show(
    head('Choose a PIN', from, depth),
    h('p', { class: 'muted' }, 'You enter it to pay or to see your words. It locks the wallet on this phone; your 24 words still work without it.'),
    h('label', {}, 'PIN (6 to 12 digits)', a),
    h('label', {}, 'Same PIN again', b),
    err, go,
  );
  a.focus();
}

function home() {
  screen = 'home';
  $('menuBtn').classList.remove('hidden');
  renderHome();
}

function renderHome() {
  const s = loadStore();
  const a = acct && acct.address === s.address ? acct : null;
  const key = JSON.stringify([a && { ...a, height: 0 }, online, mine.on, Math.floor(Date.now() / 60_000)]);
  if (screen === shown && key === homeKey) return updateMineCard();
  const pendingIn = a ? a.pending.filter((t) => t.to === s.address && t.from !== s.address).reduce((t, x) => t + x.amount, 0) : 0;
  const list = a ? [...a.pending, ...a.history] : [];
  const y = shown === 'home' ? window.scrollY : 0; // a refresh keeps your place
  show(
    h('section', { class: 'hero' },
      h('button', { class: 'coin-btn', type: 'button', 'aria-label': mine.on ? 'Mining. Open the mining page' : 'Mine on this phone', onclick: mineScreen }, heroCoin(132, mine.on)),
      a?.name ? h('div', { class: 'name' }, `@${a.name}`) : null,
      h('div', { class: `amt balance${a && fmt(a.balance).length > 9 ? ' long' : ''}` }, a ? money(a.balance) : '—', h('span', { class: 'tk' }, tk())),
      pendingIn ? h('div', { class: 'pending-note' }, `+${fmt(pendingIn)} arriving in a few seconds`) : null,
      a?.maturing ? h('div', { class: 'pending-note' }, `${fmt(a.maturing)} just mined, ready to spend within ${maturityMinutes()} minutes`) : null,
      h('button', { class: 'addr', type: 'button', 'aria-label': 'Copy your address', onclick: () => copyText(s.address) }, short(s.address), icon('copy')),
    ),
    h('div', { class: 'actions' },
      h('button', { class: 'btn', type: 'button', onclick: () => receive() }, icon('down'), 'Receive'),
      h('button', { class: 'btn primary', type: 'button', onclick: () => send() }, icon('up'), 'Send'),
    ),
    a?.cards?.length ? h('section', { class: 'sec' },
      h('h2', {}, 'Perks'),
      a.cards.map((c) => perkCard(c)),
    ) : null,
    h('section', { class: 'sec' },
      h('h2', {}, 'Activity'),
      !a ? h('p', { class: 'muted' }, online ? 'Loading…' : 'Waiting for the node.')
        : list.length === 0 ? h('p', { class: 'muted' }, 'Nothing yet. Tap Receive to get paid, or Mine to earn your first.')
        : list.slice(0, 30).map((t) => txRow(t, s.address)),
    ),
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
function spawnWorkers() {
  for (const w of mine.workers) w.terminate();
  mine.workers = Array.from({ length: threadCount() }, () => {
    const w = new Worker(new URL('miner-worker.js', import.meta.url));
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
    const w = await get(`/wallet/api/work?a=${s.address}&rate=${stopping ? 0 : Math.round(mine.rate)}${mine.slow ? `&slow=${encodeURIComponent(mine.slow)}` : ''}&cores=${navigator.hardwareConcurrency || 0}&threads=${mine.workers.length}${tune.results.length ? `&tune=${tune.results.join(',')}${tune.on ? '' : ',done'}` : ''}`);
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
      toast(`⛏ You mined block #${body.height}! +${fmt(reward)} ${tk()}`, 5000);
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
        toast(`⛏ Your phone found block #${body.height} for the pool!`, 5000);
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

function perkCard(c) {
  const full = c.have >= c.stamps;
  const dots = Array.from({ length: c.stamps }, (_, i) => h('i', { class: i < Math.min(c.have, c.stamps) ? 'on' : '' }));
  return h('div', { class: `perkcard${full ? ' full' : ''}` },
    h('div', { class: 'top' },
      h('div', {}, h('div', { class: 'rw' }, c.reward), h('div', { class: 'muted small' }, `${c.shopAvatar ?? '🏪'} ${c.shopName ? '@' + c.shopName : short(c.shop)}`)),
      full ? h('button', { class: 'btn primary sm', type: 'button', onclick: () => usePerk(c) }, 'Use') : h('div', { class: 'muted small' }, `${c.have}/${c.stamps}`),
    ),
    h('div', { class: 'stamps' }, dots),
    h('div', { class: 'muted small' }, full ? 'Card full: tap Use at the counter.' : `A stamp for each payment of ${fmt(c.min)} ${tk()} or more.`),
  );
}

// Using a perk: a tiny payment to the shop with the note "perk use <id>", which its till shows to the staff.
function usePerk(c) {
  confirmPay({ to: c.shop, name: c.shopName, amount: 1, memo: `perk use ${c.id}`, perk: c });
}

function shownMemo(memo) {
  if (/^perk use /.test(memo)) return '🎟️ Used a perk';
  if (/^perk (new|end) /.test(memo)) return '🎟️ Perk update';
  return memo;
}

function txRow(t, me) {
  const incoming = t.to === me && t.from !== me;
  const self = t.to === me && t.from === me;
  const other = incoming ? t.from : t.to;
  const otherName = incoming ? t.fromName : t.toName;
  const who = t.from === 'coinbase' ? 'Mining reward' : self ? 'To yourself' : otherName ? `@${otherName}` : short(other);
  const amount = incoming ? t.amount : -(t.amount + t.fee);
  return h('div', { class: 'tx' },
    h('div', { class: `dot${incoming ? ' in' : ''}` }, icon(t.from === 'coinbase' ? 'mine' : incoming ? 'down' : 'up')),
    h('div', { class: 'mid' }, h('div', { class: 'who' }, who), h('div', { class: 'memo' }, shownMemo(t.memo) || (t.height === null ? 'Confirming…' : ''))),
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
  let current = '';
  const draw = async () => {
    const units = parseAmount(amt.value);
    const q = new URLSearchParams();
    if (units) q.set('amount', fmt(units).replace(/,/g, ''));
    if (memo.value.trim()) q.set('memo', memo.value.trim());
    const text = `groat:${s.address}${q.toString() ? '?' + q : ''}`;
    current = text;
    note.textContent = units ? `Asking for ${fmt(units)} ${tk()}${memo.value.trim() ? ` for "${memo.value.trim()}"` : ''}` : amt.value.trim() ? 'That isn\'t an amount. Type it like 0.5' : 'Anyone can scan this to pay you.';
    try {
      const { svg } = await get(`/wallet/api/qr?d=${encodeURIComponent(text)}`);
      if (current === text) img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    } catch { // offline: the address below still works, but an older picture would ask for the wrong amount
      if (current === text) img.removeAttribute('src');
    }
  };
  let t = 0;
  const later = () => { clearTimeout(t); t = setTimeout(draw, 300); };
  amt.addEventListener('input', later);
  memo.addEventListener('input', later);
  show(
    head('Receive', home),
    h('div', { class: 'card' },
      img, note,
      h('div', { class: 'addr-box mono' }, s.address),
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
    return { to: m[1].toLowerCase(), amount: units ? fmt(units).replace(/,/g, '') : '', memo: (q.get('memo') ?? '').slice(0, info.maxMemo) };
  }
  if (/^@?[a-z0-9_]{3,15}$/i.test(text)) return { to: text.startsWith('@') ? text : `@${text}`, amount: '', memo: '' };
  return null;
}

// Scan: a photo of the QR code (works on plain http, where live camera access is blocked).
let scanFor = 'pay'; // what the next photo of a QR code is for: a payment, or (permanent home) a node's code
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
      setNode(n);
      return start();
    }
    const req = parseRequest(text);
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
      try { const r = await get(`/wallet/api/name?n=${encodeURIComponent(dest.replace(/^@/, '').toLowerCase())}`); name = r.name; dest = r.address; }
      catch (e) { return (err.textContent = e.message); }
      if (way.page !== here) return; // you went back meanwhile
    } else {
      dest = dest.toLowerCase().replace(/^groat:/, '').split('?')[0];
      if (!isAddress(dest)) return (err.textContent = "That address isn't right: check for a typo (the last characters are a checksum).");
    }
    if (dest === s.address) return (err.textContent = "That's your own address.");
    if (bal !== null && units + FEE > bal) return (err.textContent = `Not enough: you can spend ${fmt(bal)} ${tk()} and this needs ${fmt(units + FEE)} with the fee.`);
    confirmPay({ to: dest, name, amount: units, memo: memo.value.trim().slice(0, info.maxMemo) });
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

/** What can be spent now: coins mined in the last few minutes have to wait (older nodes don't report any). */
const spendable = (a) => a.balance - (a.maturing ?? 0);
const maturityMinutes = () => Math.ceil(((info?.maturity ?? 100) * (info?.blockTime ?? 5)) / 60);

const UNSURE = 'The payment may still go through, so check Activity before paying again.';
/** True if the answer was lost on the way (a dropped connection, or a tunnel's own error page): the node may have the payment. */
const answerLost = (e) => e instanceof TypeError || /^the node answered 5\d\d$/.test(e.message);
const PAY_WAIT = 20_000; // how long a payment being sent holds the page
function confirmPay(p) {
  screen = 'confirm';
  const pin = h('input', { class: 'pin', type: 'password', inputmode: 'numeric', autocomplete: 'off', maxlength: '12' });
  const err = h('div', { class: 'err' });
  const pay = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
    if (!pin.value) return (err.textContent = 'Enter your PIN to pay.');
    pay.disabled = true;
    pay.replaceChildren(h('span', { class: 'spin' }), ' Signing…');
    err.textContent = '';
    way.busy = 'Sending your payment. One moment…'; // leaving now could end in paying twice
    const here = way.page;
    const slow = setTimeout(() => {
      way.busy = '';
      err.textContent = `No answer from the node yet. ${UNSURE}`;
    }, PAY_WAIT);
    const answered = () => { clearTimeout(slow); if (way.page === here) way.busy = ''; };
    try {
      const txid = await signAndSend(p, pin.value);
      answered();
      pin.value = '';
      if (way.page !== here) { toast(`Your payment of ${fmt(p.amount)} ${tk()} was sent`, 5000); return void refresh(); }
      done(p, txid);
    } catch (e) {
      answered();
      if (way.page !== here) return toast(answerLost(e) ? `No answer about your payment of ${fmt(p.amount)} ${tk()}. ${UNSURE}` : `Your payment of ${fmt(p.amount)} ${tk()} wasn't sent: ${e.message}`, 8000);
      pay.disabled = false;
      pay.textContent = p.perk ? 'Use perk' : `Pay ${fmt(p.amount)} ${tk()}`;
      err.textContent = e.message === 'wrong PIN' ? 'Wrong PIN.' : answerLost(e) ? `The connection dropped. ${UNSURE}` : `Not sent: ${e.message}`;
      if (e.message === 'wrong PIN') { pin.value = ''; pin.focus(); }
    }
  } }, p.perk ? 'Use perk' : `Pay ${fmt(p.amount)} ${tk()}`);
  const stampNote = h('div', {});
  if (!p.perk) {
    get(`/wallet/api/perks?shop=${p.to}&a=${loadStore().address}`).then((r) => {
      const earns = r.perks.filter((x) => p.amount >= x.min);
      if (earns.length) stampNote.replaceChildren(h('div', { class: 'stamp-note' }, earns.map((x) => h('div', {}, `🎟️ Earns a stamp: ${x.reward} (${Math.min(x.have + 1, x.stamps)}/${x.stamps})`))));
    }).catch(() => {});
  }
  show(
    head(p.perk ? 'Use a perk' : 'Check and pay', p.perk ? home : () => send({ to: p.name ? `@${p.name}` : p.to, amount: fmt(p.amount).replace(/,/g, ''), memo: p.memo }), p.perk ? 1 : 2),
    p.perk ? h('div', { class: 'big-total' }, `🎟️ ${p.perk.reward}`) : h('div', { class: 'big-total' }, `${fmt(p.amount)} ${tk()}`),
    p.perk ? h('p', { class: 'muted small center' }, `Uses your full card at ${p.name ? '@' + p.name : 'this shop'}. Show the next screen at the counter; the till shows it too.`) : stampNote,
    h('div', { class: 'card' },
      h('div', { class: 'sheet-row' }, h('span', { class: 'muted' }, 'To'), h('span', {}, p.name ? `@${p.name}` : '', p.name ? h('br') : null, h('span', { class: 'mono' }, short(p.to)))),
      // A name is looked up by the node: show the whole address it gave, so it can be checked against the payee's screen.
      p.name ? h('div', { class: 'addr-box mono small' }, p.to) : null,
      p.memo && !p.perk ? h('div', { class: 'sheet-row' }, h('span', { class: 'muted' }, 'Note'), h('span', {}, p.memo)) : null,
      h('div', { class: 'sheet-row' }, h('span', { class: 'muted' }, 'Network fee'), h('span', {}, `${fmt(FEE)} ${tk()}`)),
      h('div', { class: 'sheet-row' }, h('span', { class: 'muted' }, 'Total'), h('span', {}, h('b', {}, `${fmt(p.amount + FEE)} ${tk()}`))),
    ),
    h('p', { class: 'small muted' }, 'Payments are final: nobody can reverse them. Check the name or the last characters of the address.'),
    h('label', {}, 'PIN', pin),
    err, pay,
  );
  pin.focus();
}

async function signAndSend(p, pin) {
  const entropy = await unlock(pin);
  let key;
  try {
    key = keyFromEntropy(entropy);
  } finally {
    wipe(entropy);
  }
  try {
    const s = loadStore();
    if (addressOf(key.spki) !== s.address) throw new Error("this wallet's keys don't match its address");
    const a = await get(`/wallet/api/account?a=${s.address}`); // fresh nonce, counting payments still waiting
    if (spendable(a) < p.amount + FEE) throw new Error(`not enough ${tk()}: you can spend ${fmt(spendable(a))}${a.maturing ? ` now, and ${fmt(a.maturing)} more once it's ${maturityMinutes()} minutes old` : ''}`);
    const tx = { from: toB64(key.spki), to: p.to, amount: p.amount, fee: FEE, nonce: a.nonce, memo: p.memo };
    const payload = enc.encode(JSON.stringify([info.chainId, tx.from, tx.to, tx.amount, tx.fee, tx.nonce, tx.memo]));
    tx.sig = toB64(ml_dsa65.sign(payload, key.secretKey));
    const r = await fetch(at('/p2p/tx'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tx }) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error ?? `the node answered ${r.status}`);
    return toHex(sha256(payload));
  } finally {
    wipe(key.secretKey);
  }
}

function done(p, txid) {
  screen = 'done';
  if (p.perk) {
    show(
      h('div', { class: 'hero-ico' }, '🎟️'),
      h('h1', { class: 'center' }, p.perk.reward),
      h('p', { class: 'center' }, `Show this to the staff at ${p.name ? '@' + p.name : 'the shop'}. Their till shows it as confirmed in about ${info.blockTime} seconds.`),
      h('p', { class: 'center mono small muted' }, `Perk ${p.perk.id} · ${txid.slice(0, 12)}…`),
      h('button', { class: 'btn primary', type: 'button', onclick: home }, 'Done'),
    );
    setTimeout(refresh, 1500);
    return;
  }
  show(
    h('div', { class: 'hero sent' }, heroCoin(184), h('span', { class: 'tick' }, icon('check'))),
    h('h1', { class: 'center' }, `Sent ${fmt(p.amount)} ${tk()}`),
    h('p', { class: 'center muted' }, `to ${p.name ? '@' + p.name : short(p.to)}. It confirms in about ${info.blockTime} seconds.`),
    h('p', { class: 'center mono small muted' }, `Payment ${txid.slice(0, 16)}…`),
    h('button', { class: 'btn primary', type: 'button', onclick: home }, 'Done'),
  );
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
      h('button', { class: 'btn', type: 'button', onclick: () => askPin('Change PIN', (entropy) => choosePin(entropy, settings, 2)) }, 'Change PIN'),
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
  const pin = h('input', { class: 'pin', type: 'password', inputmode: 'numeric', autocomplete: 'off', maxlength: '12' });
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
      err.textContent = e.message === 'wrong PIN' ? 'Wrong PIN.' : e.message;
      pin.value = '';
    }
  } }, 'Continue');
  show(head(title, settings, 2), h('label', {}, 'PIN', pin), err, go);
  pin.focus();
}

function showWords(entropy) {
  const words = entropyToMnemonic(entropy, wordlist).split(' ');
  wipe(entropy);
  screen = 'words';
  show(
    head('Your 24 words', settings, 2),
    h('div', { class: 'warnbox' }, 'Make sure nobody is looking. Anyone who sees these words can take your coins.'),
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
    h('div', { class: 'warnbox' }, h('b', {}, 'Only your 24 words can bring it back. '), `Any ${tk()} on it stays on the chain, but without the words nobody can ever spend it.`),
    h('label', {}, 'Type REMOVE to confirm', conf),
    err,
    h('button', { class: 'btn danger', type: 'button', onclick: () => {
      if (conf.value.trim().toUpperCase() !== 'REMOVE') return (err.textContent = 'Type REMOVE to confirm.');
      if (mine.on) stopMining(); // it was mining for this wallet
      localStorage.removeItem(STORE);
      acct = null; seenTx = null;
      toast('Removed from this phone');
      welcome();
    } }, 'Remove'),
  );
}

// ---- start ------------------------------------------------------------------------------------------

$('menuBtn').addEventListener('click', () => (screen === 'settings' ? home() : settings()));
window.addEventListener('hashchange', () => { if (HOSTED && /node=/.test(location.hash)) start(); });

// ---- connecting to a node (permanent home only) ---------------------------------------------------------

/** True if `n` answers as a node of this coin. */
async function tryNode(n) {
  try {
    const r = await fetch(n + '/wallet/api/info', { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    const body = await r.json();
    return r.ok && body?.chainId === HOME_CHAIN;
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
    if (works) { setNode(n); return start(); }
    go.disabled = false;
    go.textContent = 'Connect';
    err.textContent = `That isn't a working ${HOME_CHAIN.split('-')[0]} node right now. Check the link, and that the PC running it is on.`;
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

function confirmNode(n) {
  screen = 'confirmnode';
  $('menuBtn').classList.add('hidden');
  show(
    head('Switch node?'),
    h('p', {}, 'This link connects your wallet to another node:'),
    h('div', { class: 'addr-box mono' }, hostOf(n)),
    h('p', { class: 'muted small' }, `Now: ${hostOf(node)}. Your keys stay on this phone either way: a node only shows balances and passes on payments you sign. Only switch to a node you trust.`),
    h('button', { class: 'btn primary', type: 'button', onclick: () => { setNode(n); start(); } }, 'Switch'),
    h('button', { class: 'btn', type: 'button', onclick: () => start() }, `Keep ${hostOf(node)}`),
  );
}

async function start() {
  if (HOSTED) {
    const linked = nodeFromText(location.hash.slice(1));
    if (location.hash) history.replaceState(history.state, '', location.pathname + location.search);
    if (linked && linked !== node) {
      if (!node || !loadStore()) setNode(linked);
      else return confirmNode(linked);
    }
    if (!node) return connectScreen();
  }
  try {
    info = await get('/wallet/api/info');
  } catch {
    if (HOSTED) return connectScreen(`Can't reach your node (${hostOf(node)}). If its link changed, scan its new code on the PC, or paste the new link.`);
    $('loading').textContent = "Can't reach the node. Check that it's running and open to the internet, then reload.";
    return;
  }
  if (HOSTED && info?.chainId !== HOME_CHAIN) {
    const other = String(info?.chainId ?? 'unknown');
    info = null;
    return connectScreen(`${hostOf(node)} runs a different coin (${other}). Connect to a ${HOME_CHAIN} node.`);
  }
  if (info?.addressPrefix !== ADDRESS_PREFIX) {
    info = null;
    if (HOSTED) return connectScreen(`${hostOf(node)} doesn't use ${ADDRESS_PREFIX} addresses, so it isn't a node this wallet can use.`);
    $('loading').textContent = "This node doesn't use groat addresses, so this wallet can't use it.";
    return;
  }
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
