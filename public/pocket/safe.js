// What the wallet refuses to take on trust. Everything a node answers goes through here before it is shown or used, and
// everything that decides what gets signed (the chain, the fee, who a name belongs to) is fixed or remembered on the phone.

/** This coin's rules, written here so that no node can change what is signed or shown. The same as src/config.ts. */
export const RULES = { coin: 'Groat', ticker: 'GROAT', chainId: 'groat-1', addressPrefix: 'groat', blockTime: 5, maturity: 100, maxMemo: 80 };
const MOST = 21_000_000 * 100_000_000; // every coin there can ever be, in units

const graphemes = Intl.Segmenter ? new Intl.Segmenter('en', { granularity: 'grapheme' }) : null;
/** Strangers' text on one line, without the invisible and direction-changing characters that make it read as something else. */
export function cleanText(raw, max = 80) {
  const text = (typeof raw === 'string' ? raw : '').slice(0, 1000).replace(/\s+/gu, ' ')
    .replace(/(?!\u200d)[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u2028\u2029\u034f\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0]/gu, '')
    .replace(/(\p{Mn}{3})\p{Mn}+/gu, '$1').trim();
  let out = '';
  for (const s of graphemes ? Array.from(graphemes.segment(text), (g) => g.segment) : text) {
    if (out.length + s.length > max) break;
    out += s;
  }
  return out.trim();
}
/** Why a node said no, always in the wallet's own words: a node could write anything there, an order or a link too. */
const REASONS = [
  [/insufficient funds|not enough/i, 'the node says there are not enough coins for it'],
  [/freshly mined/i, 'the node says some of these coins were mined too recently to spend'],
  [/bad nonce/i, 'the node expected another payment number, so another payment may be on its way'],
  [/too many unconfirmed/i, 'too many of your payments are still waiting for a block'],
  [/still downloading|syncing/i, 'the node is still downloading the Groat chain'],
  [/mempool is full|slow down|busy|too many/i, 'the node is busy right now'],
  [/fee too low/i, 'the node wants a higher fee than this wallet pays'],
];
export const nodeSays = (raw) => REASONS.find(([asked]) => asked.test(cleanText(raw, 140)))?.[1] ?? 'the node refused it';
/** Whether a stranger's text holds something like a web address, an @name or a phone number, however its dots are written. Ordinary words (net, info, app, zip) need more than a mark nearby. */
export const linkish = (text) => /[^\p{L}\p{N}\s]\s*(com|org|io|apk|xyz)\b|(\.|[\p{L}\p{N}][,:;_·•*]+)(net|info|app|zip)\b|\.\s+(net|info|app|zip)\s*($|\/)|[[({<]\s*(\.|dot|punkt|point)\s*[\])}>]|:\/\/|\bwww\b|\S\.\p{L}{2,}|\b(dot|punkt|point)\s+\p{L}{2,}|@|\d([\s()-]*\d){6}/iu.test(text.normalize('NFKC').replace(/[\u3002\u2024]/g, '.'));

const whole = (n, max = MOST) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const looksLikeAddress = (a) => typeof a === 'string' && /^groat[0-9a-f]{72}$/.test(a);
export const cleanName = (n) => (typeof n === 'string' && /^[a-z0-9_]{3,15}$/.test(n) ? n : null);

function cleanTx(t, me) {
  if (!t || typeof t !== 'object' || !/^[\w-]{1,64}$/.test(String(t.txid)) || !whole(t.amount) || !whole(t.fee)) return null;
  if (!looksLikeAddress(t.to) || !(t.from === 'coinbase' || looksLikeAddress(t.from)) || (t.to !== me && t.from !== me)) return null;
  return {
    txid: String(t.txid), height: whole(t.height) ? t.height : null, time: whole(t.time, 1e11) ? t.time : null,
    from: t.from, to: t.to, fromName: cleanName(t.fromName), toName: cleanName(t.toName), amount: t.amount, fee: t.fee, memo: cleanText(t.memo),
  };
}
export function cleanPerk(c) {
  if (!c || !/^[0-9a-f]{12}$/.test(String(c.id)) || !looksLikeAddress(c.shop) || !whole(c.stamps, 100) || c.stamps < 1 || !whole(c.have, 1e9) || !whole(c.min)) return null;
  return { id: String(c.id), shop: c.shop, shopName: cleanName(c.shopName), shopAvatar: /^(?!.*[0-9#*])[\p{Extended_Pictographic}\p{Emoji_Component}]{1,16}$/u.test(c.shopAvatar) ? c.shopAvatar : null,
    stamps: c.stamps, have: c.have, min: c.min, reward: linkish(cleanText(c.reward, 1000)) ? '' : cleanText(c.reward, 40) };
}
/** For payments up to so much (null: any), the blocks a payee had better wait: at most two hours' worth. */
const cleanWait = (w) => (w && (w.upTo === null || whole(w.upTo)) && whole(w.blocks, 1440) ? { upTo: w.upTo, blocks: w.blocks } : null);
const list = (a, max, clean) => (Array.isArray(a) ? a.slice(0, max).map(clean).filter(Boolean) : []);
/** The node's word on our own account, checked for sense. Throws if the numbers can't be right. */
export function cleanAccount(a, me) {
  if (!a || a.address !== me || !whole(a.balance) || !whole(a.nonce) || !whole(a.maturing ?? 0) || (a.maturing ?? 0) > a.balance) throw Object.assign(new Error("the node's numbers don't make sense"), { odd: true });
  return {
    address: me, name: cleanName(a.name), balance: a.balance, maturing: a.maturing ?? 0, nonce: a.nonce, height: whole(a.height) ? a.height : 0,
    pending: list(a.pending, 200, (t) => cleanTx(t, me)), history: list(a.history, 80, (t) => cleanTx(t, me)), cards: list(a.cards, 50, cleanPerk),
    waits: list(a.waits, 20, cleanWait), replaced: a.replaced === true,
  };
}
/** Mining work: numbers for the page, and a header for the miner. */
export function cleanWork(w) {
  const num = (n) => (typeof n === 'number' && n >= 0 && n < 1e15 ? n : 0);
  if (!w || !/^[\w-]{1,100}$/.test(String(w.id)) || !/^([0-9a-f]{2}){1,200}$/.test(String(w.header)) || !/^[0-9a-f]{1,64}$/.test(String(w.target))) throw new Error('not mining work');
  const units = (n) => (whole(n) ? n : 0), p = w.pool;
  return { id: String(w.id), header: w.header, target: w.target, reward: units(w.reward), networkRate: num(w.networkRate),
    pool: p && typeof p === 'object' ? { part: Math.min(1, num(p.part)), pending: units(p.pending), owed: units(p.owed), sending: units(p.sending), paid: units(p.paid), payoutMin: units(p.payoutMin) || 1 } : null };
}

// Nothing a node says can prove that a payment failed: it may say so, keep the payment, and pass it on later. So a payment
// signed here stays open until you yourself have been told on the screen that it was sent (`sent`), or have said yes to paying
// another one as well as it (`ok`). While one is open, nothing else is signed without such a yes, whatever its number and
// whatever the node says. One you were told was sent is open again when a node gives out its number, or an earlier one, again,
// or when you say that it never arrived (`off`). The rest only changes what the page shows. `block`: a node showed it in a block. `refused`: the node said no to it.
const DAY = 86_400_000;
export const isOpen = (s, next = Infinity) => !s.ok && (!s.sent || s.nonce >= next);
/** Payments to ask the node about by id, in case its list of the latest 50 no longer has them. A node answers for ten. */
const asked = (sent) => sent.filter((s) => isOpen(s) || s.at > Date.now() - 7 * DAY).sort((x, y) => isOpen(y) - isOpen(x) || y.at - x.at).slice(0, 10).map((s) => s.txid);
/**
 * For the wallet page: your own payments that the node doesn't show, and what to take off its balance for all that aren't in
 * a block. `state`: count (it may well arrive), refused, replaced (its number went to another payment, by the node's own list), off.
 * One you were told was sent is never called replaced: the page mustn't take that back on a node's word, or you'd pay again.
 */
export function ownView(a, sent) {
  const rows = [...a.pending, ...a.history], ids = new Set(rows.map((t) => t.txid)), full = a.history.length >= 50, asks = asked(sent);
  const taken = new Set(sent.filter((s) => ids.has(s.txid)).map((s) => s.nonce)); // only one payment with each number can count
  const all = new Set(rows.filter((t) => t.from === a.address).map((t) => t.txid)).size >= a.nonce; // every number used has its payment
  const state = (s) => (s.off ? 'off' : !s.sent && !full && all && s.nonce < a.nonce ? 'replaced' : s.sent || s.ok || s.block || s.nonce < a.nonce ? 'count' : 'refused');
  const hidden = sent.filter((s) => !ids.has(s.txid) && !taken.has(s.nonce) && (isOpen(s) || s.at > Date.now() - 7 * DAY) && (!full || asks.includes(s.txid)))
    .reverse().map((s) => ({ ...s, state: state(s) }));
  const waiting = a.pending.filter((t) => t.from === a.address).reduce((n, t) => n + t.fee + (t.to === a.address ? 0 : t.amount), 0);
  const most = new Map(); // of several with one number, the biggest
  for (const s of hidden) if (s.state === 'count') most.set(s.nonce, Math.max(most.get(s.nonce) ?? 0, s.amount + s.fee));
  return { off: [...most.values()].reduce((n, x) => n + x, waiting), waiting, hidden };
}

// ---- the PIN or passphrase ------------------------------------------------------------------------------

/** One passphrase however a keyboard spaces it. A PIN's digits come out as they went in. */
export const lockText = (s) => String(s).normalize('NFKC').trim().replace(/\s+/g, ' ');
const isDate = (s) => [[0, 2, 4], [2, 0, 4], [6, 4, 0]].some(([d, m, y]) => +s.substr(d, 2) >= 1 && +s.substr(d, 2) <= 31 && +s.substr(m, 2) >= 1 && +s.substr(m, 2) <= 12 && /^(19|20)/.test(s.substr(y, 4)));
const RUNS = ['01234567890123456789', 'abcdefghijklmnopqrstuvwxyz', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm', 'qwertzuiop', 'azertyuiop', '1q2w3e4r5t6y7u8i9o0p', '1qaz2wsx3edc4rfv5tgb6yhn', 'qazwsxedcrfvtgbyhn']
  .flatMap((r) => [r, [...r].reverse().join('')]);
const inRun = (s) => RUNS.some((r) => r.includes(s));
const LINES = /^(123|456|789|147|258|369|159|357|321|654|987|741|852|963|951|753)$/; // on a phone's keys
/** What's wrong with a new PIN, or ''. */
export function pinProblem(pin) {
  if (!/^[0-9]{8,20}$/.test(pin)) return 'Use at least 8 digits (20 at most).';
  const parts = (n) => pin.match(new RegExp(`.{1,${n}}`, 'g')), full = (p, n) => p.length === n;
  if (new Set(pin).size < 4 || /^(.{1,5})\1+$/.test(pin) || /^((.)\2)+$/.test(pin) || [...pin].reverse().join('') === pin
    || parts(4).every(inRun) || parts(3).every((p) => !full(p, 3) || LINES.test(p))) return 'Too easy to guess. Pick another PIN.';
  if (pin.length === 8 && isDate(pin)) return 'That looks like a date, and dates get guessed first. Pick another PIN.';
  return '';
}
// Words that password lists are full of. They count for nothing in a passphrase, however many digits come after them.
const COMMON = /pass(word|phrase|wort|code)?|qwerty|letmein|welcome|i?love(you)?|so ?much|forever|admin|login|secret|monkey|dragon|sunshine|princess|football|baseball|liverpool|arsenal|chelsea|superman|batman|master|shadow|michael|charlie|trustno|whatever|starwars|pokemon|computer|internet|hello|summer|winter|spring|autumn|bitcoin|crypto|groat|wallet|coins?|money|\b(my|the|and|you|for|is|me)\b/g;
const plain = (low) => low.replace(/[^\p{L}\s]{3,}/gu, ' ').replace(/[@4]/g, 'a').replace(/3/g, 'e').replace(/[1!]/g, 'i').replace(/0/g, 'o').replace(/[$5]/g, 's');
/** What's left to guess once the common words, keyboard runs and digits are out. */
function rest(low) {
  let out = '';
  for (let i = 0; i < low.length;) {
    let n = 1;
    while (i + n < low.length && inRun(low.slice(i, i + n + 1))) n++;
    if (n < 4) out += low[i++];
    else { out += ' '; i += n; }
  }
  return out.replace(COMMON, ' ').replace(/^(my|the)(?= )/, '').replace(/[^\p{L}]+/gu, ' ').trim();
}
/** What's wrong with a new passphrase, or ''. `words` are the wallet's own 24 words, which must not be used. */
export function passphraseProblem(text, words = '') {
  const t = lockText(text), low = t.toLowerCase();
  if (/^[\d\s./-]+$/.test(t)) return 'Use words or letters, not only numbers.';
  if (words && low.split(' ').length > 2 && words.includes(low)) return "Don't use your 24 words here. Pick something else.";
  const easy = (left) => {
    const all = left.replaceAll(' ', '').slice(0, 200), once = all.replace(/(.{4,})(?=.*\1)/gu, ''); // what's said twice counts once
    const alone = all.length - Math.max(...left.split(' ').map((w) => w.length)) < 3; // one word, whatever digits and marks are around it
    return once.length < (once === all && !alone ? 8 : 12) || new Set(left).size < 6 || /^(.+?)\1+$/u.test(all);
  };
  if (t.length >= 12 && (easy(rest(low)) || easy(rest(plain(low))))) return 'Too easy to guess: common words, one word with numbers, repeats and rows of keys get tried first. Pick another, or let the wallet make one up.';
  if (t.length < 16 && new Set(low.split(/[^\p{L}]+/u).filter((w) => w.length > 2)).size < 4) return 'Use four different words, or at least 16 characters. Words that have nothing to do with each other work well.';
  return '';
}

// ---- what the phone remembers about people you pay --------------------------------------------------------

const BOOK = 'groat.pocket.people.v1';
export class Book {
  /** `wallet`: whether there's a wallet on this phone already. */
  constructor(store = localStorage, wallet = () => false) {
    this.store = store;
    this.wallet = wallet;
    this.load();
  }
  load() {
    let b = null;
    try { b = JSON.parse(this.store.getItem(BOOK) ?? 'null'); } catch { /* damaged: start again */ }
    const pairs = Array.isArray(b?.names) ? b.names.filter((p) => Array.isArray(p) && cleanName(p[0]) && looksLikeAddress(p[1])) : [];
    this.names = new Map(pairs.map(([n, a]) => [n, a]));
    this.paid = new Set((Array.isArray(b?.paid) ? b.paid : []).filter(looksLikeAddress));
    this.sent = (Array.isArray(b?.sent) ? b.sent : []).filter((s) => s && whole(s.nonce) && typeof s.txid === 'string' && whole(s.amount) && whole(s.at) && looksLikeAddress(s.to))
      .map((s) => ({ ...s, fee: whole(s.fee) ? s.fee : 0, memo: cleanText(s.memo) }));
    // When this list began, if the wallet is older (it had none before 1.6): about what came before, the list knows nothing.
    this.since = whole(b?.since) ? b.since : 0;
    if (!b && this.wallet()) try { this.since = Date.now(); this.save(); } catch { /* the browser won't save */ }
  }
  /** Whether a payment, by its time in a block, may be from before this list (one that was still on its way counts too). */
  before(time) { return this.since > 0 && (time === null ? Date.now() : time * 1000) < this.since + 3_600_000; }
  save() {
    this.sent = this.sent.filter((s, i, all) => i >= all.length - 300 || isOpen(s));
    this.paid = new Set([...this.paid].slice(-2000));
    this.store.setItem(BOOK, JSON.stringify({ names: [...this.names], paid: [...this.paid], sent: this.sent, ...(this.since ? { since: this.since } : {}) }));
  }
  /** The payments that are still open before one with the number `next` is signed. The same payment (`txid`) sent once more is no second one, so it counts only if you were told it was sent: you may mean a second one. */
  open(next, txid) {
    this.load();
    return this.sent.filter((s) => (s.txid === txid ? s.sent : isOpen(s, next)));
  }
  /** Notes a payment just before it goes to the node, so that a second open page or a crash can't forget it. `despite`: the open ones you said yes to. */
  signed({ to, name, amount, fee, memo, nonce, txid, perk, despite = [] }) {
    this.load();
    for (const s of this.sent) if (despite.includes(s.txid)) s.ok = true;
    if (name) this.names.set(name, to); // checked with them by now
    this.sent = this.sent.filter((s) => s.txid !== txid);
    this.sent.push({ nonce, txid, to, amount, fee, memo, at: Date.now(), ...(perk ? { perk: true } : {}) });
    this.save();
  }
  /** Changes the notes on some payments, by id. Whoever a payment went through to is someone you've paid, but a perk alone doesn't make it so. */
  mark(ids, change) {
    this.load();
    for (const s of this.sent) if (ids.includes(s.txid)) {
      Object.assign(s, change);
      if (s.perk || !(change.sent || change.block)) continue;
      this.paid.delete(s.to);
      this.paid.add(s.to);
    }
    this.save();
  }
  /** Compares the node's list with this phone's own. A payment signed here but shown with other details is a lie: throws. */
  settle(a) {
    this.load();
    const own = new Map(this.sent.map((s) => [s.txid, s])), seen = [];
    for (const t of [...a.pending, ...a.history]) {
      const s = own.get(t.txid);
      if (!s) continue;
      if (t.from !== a.address || t.to !== s.to || t.amount !== s.amount || (s.fee && t.fee !== s.fee)) throw Object.assign(new Error('the node shows one of your payments with other details, which an honest one never does. Pay no one through this node'), { odd: true });
      if (t.height !== null && !s.block) seen.push(s.txid);
    }
    if (seen.length) this.mark(seen, { block: true });
  }
  /** You say it never arrived: no longer taken off the balance, but open again, because it still could. */
  neverCame(txid) { this.mark([txid], { off: true, sent: false, ok: false }); }
  asks() { return asked(this.sent); }
  clear() { this.store.removeItem(BOOK); this.load(); }
  /** The name you know an address by: one you typed and checked yourself. */
  known(address) { return [...this.names].find(([, a]) => a === address)?.[0] ?? null; }
  /** The name a node gives an address, unless you know that name as someone else. */
  nameFor(address, name) { return name && (!this.names.has(name) || this.names.get(name) === address) ? name : null; }
  /** An address you did pay that this one could be mistaken for: the same start or end. */
  lookalike(address) {
    if (this.paid.has(address)) return null;
    return [...this.paid].find((p) => p.slice(5, 9) === address.slice(5, 9) || p.slice(-4) === address.slice(-4)) ?? null;
  }
}
