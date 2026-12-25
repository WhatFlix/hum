// The Safe & Pots page (test chain only). Everything written by other people goes in as text, never as HTML.
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids.filter((k) => k !== null)); return e; };
const COIN = 1e8;
const coins = (n) => (n / COIN).toFixed(8).replace(/\.?0+$/, '');
const short = (a) => `${a.slice(0, 12)}…${a.slice(-4)}`;
let me = [], pots = [], after = [], waiting = [], locked = false, kind = null;
const SENT = 'Sent. It counts once it\'s in a block, in a few seconds.';
const nameOf = (a) => me.find((m) => m.address === a)?.label ?? short(a);
const list = (v) => (v === 'anyone' ? 'Anyone' : v.map(nameOf).join(' or '));
const plural = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
/** Exact enough to agree to: two units at most, and nothing rounded that would make a rule look different. */
const span = (n) => {
  n = Math.ceil(n);
  if (n >= 3600) n = Math.ceil(n / 60) * 60;
  if (n >= 172800) n = Math.ceil(n / 3600) * 3600;
  const parts = [[86400, 'day'], [3600, 'hour'], [60, 'minute'], [1, 'second']].map(([u, name]) => { const k = Math.floor(n / u); n -= k * u; return k ? plural(k, name) : ''; });
  return parts.filter(Boolean).slice(0, 2).join(' ') || '0 seconds';
};

async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
let hush = 0;
function say(text, bad = false) {
  $('say').textContent = text;
  $('say').className = bad ? 'bad' : 'good';
  clearTimeout(hush);
  hush = setTimeout(() => { $('say').textContent = ''; }, 12000);
}
async function run(button, work, done) {
  const had = document.activeElement === button;
  button.disabled = true;
  try { await work(); say(typeof done === 'function' ? done() : done); await refresh(); } catch (e) { say(e.message[0].toUpperCase() + e.message.slice(1), true); }
  button.disabled = false;
  // Switching a button off drops the keyboard's place on the page.
  if (had && document.activeElement === document.body) [button, $(button.id)].find((b) => b?.isConnected && !b.disabled)?.focus({ preventScroll: true });
  if (had && document.activeElement === document.body) $('say').focus({ preventScroll: true });
}

const KINDS = {
  bet: ['Bet', 'Two people put in the same amount. A referee picks the winner, but can never take the coins.'],
  deal: ['Deal', 'The coins wait in the middle until the buyer is happy. A referee can settle it if you disagree.'],
  group: ['Group pot', 'Chip in together. If the goal isn\'t reached in time, everyone gets their coins back.'],
};
const person = (name, label, help, optional) => ({ name, label, help, optional, type: 'person' });
const time = (name, label, help, n, unit) => ({ name, label, help, type: 'time', n, unit });
const amount = (name, label, help) => ({ name, label, help, type: 'amount' });
const FIELDS = {
  bet: [amount('amount', 'Stake for each person', ''), person('other', 'Who you\'re betting against', ''), person('referee', 'Referee', 'Someone you both trust to be fair.'),
    time('join', 'They must join within', 'Make this end before the result is known. If they don\'t join, take your stake back.', 3, 60), time('end', 'Give the stakes back if undecided after', '', 15, 60)],
  deal: [amount('amount', 'Price', ''), person('other', 'Seller', ''), person('referee', 'Referee', 'With a referee, the coins go to the seller at the end unless the referee sends them back to the buyer first. Without one, they go back to the buyer.', true), time('end', 'If nobody does anything, it ends after', '', 15, 60)],
  group: [amount('goal', 'Goal', ''), amount('amount', 'Your own share', 'Each person puts in at least 1/64 of the goal.'), person('other', 'Who gets it', ''), time('end', 'Time to reach the goal', 'If it isn\'t reached by then, anyone can press the button that gives everyone their coins back.', 15, 60)],
};

for (const [k, [title, text]] of Object.entries(KINDS)) {
  $('kinds').append(el('button', { type: 'button', onclick: () => choose(k), id: `k-${k}` }, el('b', {}, title), el('span', {}, text)));
}
function peopleOptions(select, none) {
  select.append(...(none ? [el('option', { value: '' }, none)] : []), ...me.map((m) => el('option', { value: m.address }, `${m.label} (${coins(m.balance - m.maturing)})`)));
}
function addFields(f, fields) {
  for (const d of fields) {
    let input;
    if (d.type === 'person') {
      input = el('div', { className: 'two' }, el('select', { name: `${d.name}-pick`, ariaLabel: d.label }), el('input', { name: d.name, placeholder: 'or paste an address or @name', autocomplete: 'off', spellcheck: false, ariaLabel: `${d.label}: address or @name` }));
      peopleOptions(input.firstChild, d.optional ? 'Nobody' : 'Choose…');
      // Only one of the two counts, so only one may be filled in.
      const [pick, typed] = input.children;
      pick.onchange = () => { typed.value = ''; };
      typed.oninput = () => { pick.value = ''; };
    } else if (d.type === 'time') {
      const unit = el('select', { name: `${d.name}-unit`, ariaLabel: 'Unit' }, ...[[60, 'minutes'], [3600, 'hours'], [86400, 'days']].map(([v, t]) => el('option', { value: v }, t)));
      unit.value = d.unit;
      input = el('div', { className: 'two' }, el('input', { name: d.name, type: 'number', min: 1, step: 1, value: d.n }), unit);
    } else input = el('input', { name: d.name, inputMode: 'decimal', placeholder: '0.5', autocomplete: 'off' });
    f.append(el('label', {}, d.label + (d.optional ? ' (optional)' : ''), d.help ? el('small', {}, d.help) : null, input));
  }
}
function readFields(f, fields) {
  const v = (n) => f.elements[n].value.trim(), out = {};
  for (const d of fields) out[d.name] = d.type === 'person' ? v(d.name) || v(`${d.name}-pick`) : d.type === 'time' ? Math.round(Number(v(d.name)) * Number(v(`${d.name}-unit`))) : v(d.name);
  return out;
}
function choose(k) {
  kind = k;
  for (const x of Object.keys(KINDS)) $(`k-${x}`).setAttribute('aria-pressed', String(x === k));
  const f = $('form');
  f.hidden = false;
  f.replaceChildren(el('h3', {}, KINDS[k][0]));
  const from = el('select', { name: 'from' });
  peopleOptions(from);
  f.append(el('label', {}, 'You are', from));
  addFields(f, FIELDS[k]);
  f.append(el('label', {}, 'What is it for? (optional)', el('small', {}, 'Everyone can read this.'), el('input', { name: 'note', maxLength: 80, autocomplete: 'off' })));
  f.append(el('button', { className: 'main' }, 'Open the pot'));
}
$('form').onsubmit = (e) => {
  e.preventDefault();
  const f = $('form'), v = (n) => f.elements[n].value.trim();
  const body = { kind, from: v('from'), note: v('note'), ...readFields(f, FIELDS[kind]) };
  run(f.querySelector('button.main'), async () => { await api('/api/pots/open', body); choose(kind); }, 'Sent. The pot appears below once it\'s in a block, in a few seconds.');
};

const destination = (to) => (to === 'back' ? 'back to whoever put them in' : `to ${nameOf(to)}`);
function describe(p, w) {
  let s = `${list(w.by)} can send the coins ${destination(w.to)}`;
  if (w.when === 'full') s += p.even ? ', once both have paid in' : ', once the goal is reached';
  if (w.when === 'short') s += p.even ? ', as long as only one has paid in' : ', if the goal isn\'t reached';
  if (w.wait) s += `, ${span(w.wait)} after it opened`;
  return `${s}.`;
}
/**
 * What the buttons being made are about: a pot or an account. While a step on it waits for a block, they're off, except
 * those that save coins (`always`): a thief's own steps would keep those off.
 */
let scope = '', about = '';
function button(label, work, done = SENT, main = false, always = false) {
  const b = el('button', { type: 'button', className: main ? 'main' : '', id: `b-${scope}-${about}-${label}`, disabled: !always && waiting.some((w) => w.on === scope) }, label);
  b.onclick = () => run(b, work, done);
  return b;
}
function potCard(p) {
  scope = p.id;
  about = '';
  const c = el('div', { className: 'card' + (p.closed ? ' done' : '') });
  c.append(el('div', { className: 'top' }, el('h3', {}, (KINDS[p.kind]?.[0] ?? p.kind) + (p.note ? `: ${p.note}` : '')),
    el('span', { className: 'sum' }, p.closed ? 'Finished' : `${coins(p.balance)}${p.goal ? ` of ${coins(p.goal)}` : ''} TEST`)));
  if (p.given.length) c.append(el('p', { className: 'muted' }, 'Paid in: ' + p.given.map(([a, n]) => `${nameOf(a)} ${coins(n)}`).join(', ')));
  if (p.closed) { c.append(el('p', {}, `The coins went ${destination(p.ways[p.closed.way].to)}.`)); return c; }
  if (waiting.some((w) => w.on === p.id)) c.append(el('p', { className: 'alert' }, 'Your last step is waiting for a block. A few seconds…'));
  const full = p.goal && p.balance >= p.goal;
  if (p.late && !full) c.append(el('p', { className: 'alert' }, 'Too late to put more coins in.'));
  else if (p.joinLeft && !full) c.append(el('p', { className: 'alert' }, `About ${span(p.joinLeft)} left to put coins in.`));
  c.append(el('ul', {}, ...p.ways.map((w) => el('li', {}, describe(p, w), w.wait && w.left ? el('span', { className: 'muted' }, ` About ${span(w.left)} to go.`) : null))));
  const row = el('div', { className: 'row' });
  const named = new Set(p.ways.filter((w) => w.by !== 'anyone' && w.canTake.length).map((w) => w.to));
  p.ways.forEach((w, way) => {
    // What anyone may do needs only one button, or none if there's one that does the same.
    const payer = me.find((m) => w.canTake.includes(m.address) && m.balance - m.maturing > 10000)?.address;
    for (const a of w.by !== 'anyone' ? w.canTake : payer && !named.has(w.to) ? [payer] : []) row.append(button(`${w.by === 'anyone' ? 'Send' : `${nameOf(a)}: send`} the coins ${destination(w.to)}`, () => api('/api/pots/step', { pot: p.id, from: a, do: 'take', way })));
  });
  if (row.childElementCount) c.append(row);
  if (p.canPut.length) {
    const who = el('select', { ariaLabel: 'Who puts coins in', style: 'width:auto', id: `w-${p.id}` });
    who.append(...p.canPut.map((a) => el('option', { value: a }, nameOf(a))));
    const n = el('input', { value: p.even ? coins(p.least) : '', readOnly: p.even, placeholder: 'Coins', inputMode: 'decimal', ariaLabel: 'Coins to put in', style: 'width:130px', id: `p-${p.id}` });
    c.append(el('div', { className: 'row' }, who, n, button('Put coins in', async () => { await api('/api/pots/step', { pot: p.id, from: who.value, do: 'put', amount: n.value }); if (!n.readOnly) $(n.id).value = ''; })));
  }
  return c;
}

// ---- safe accounts ----
const RULES = [amount('limit', 'How much can go without waiting', 'Also the most a thief could take each time that wait passes.'), time('wait', 'How long bigger payments wait', 'Long enough for you or your guard to notice. A day is sensible for real; a few minutes to try it.', 5, 60),
  person('guard', 'Guard', 'A friend who can stop a payment, or send everything to your safe place. They can\'t take anything. They could keep stopping your big payments, so choose somebody you trust.', true),
  person('refuge', 'Safe place', 'Another address of yours, with its key kept somewhere else.', true),
  person('heir', 'Heir', 'Can take over if this account isn\'t used for a long time: if you lose your key, or die.', true),
  time('heirAfter', 'How long before the heir can take over', 'Every payment you make starts this again.', 30, 60)];
const account = () => me.find((m) => m.address === $('acct').value) ?? me[0];
const whatFor = (x) => (x.rules ? 'change this account\'s protection' : `send ${coins(x.amount)} TEST to ${nameOf(x.to)}`);
const act = (from, what, of, id) => () => api('/api/safe/act', { from, do: what, of, id });
/** A button that saves coins. */
const rescueButton = (label, work, main = false) => button(label, work, SENT, main, true);
const leaves = (x) => (x.left ? `About ${span(x.left)} to go.` : locked ? 'Ready to leave, but your wallet is locked: enter your password on the Wallet tab first.' : 'Leaving now.');
function safeCard(m) {
  scope = m.address;
  about = 'card';
  const { safe: s } = m, r = s.rules;
  const out = [el('p', {}, el('b', {}, `${coins(s.canGo)} TEST`), ` can go right now. Anything bigger waits ${span(r.wait)}.`)];
  out.push(el('ul', {},
    el('li', {}, `Limit: ${coins(r.limit)} TEST every ${span(r.wait)}${s.isDefault ? ' (the standard protection)' : ''}`),
    el('li', {}, r.guards.length ? `Guard: ${r.guards.map(nameOf).join(', ')}, who can send everything to ${nameOf(r.refuge)}` : 'No guard yet: if your key is stolen, only you can stop the thief, and they can keep trying. A guard ends it.'),
    el('li', {}, r.heir ? `Heir: ${nameOf(r.heir)}, ${s.heirIn ? `if you do nothing for about ${span(s.heirIn)} more` : 'who can take over now'}` : 'No heir yet: if you lose your key, the coins are lost.')));
  for (const x of s.asked) out.push(el('p', { className: 'alert' }, `Waiting to ${whatFor(x)}. ${x.strange ? (x.left ? `About ${span(x.left)} to go.` : 'It can leave now.') : leaves(x)}`));
  const row = el('div', { className: 'row' });
  if (s.asked.length) row.append(rescueButton(s.asked.length > 1 ? 'Stop them all' : 'Stop it', act(m.address, 'stop', m.address)));
  if (r.heir) row.append(button('I\'m still here', () => api('/api/safe/act', { from: m.address, do: 'here' })));
  if (row.childElementCount) out.push(row);
  return out;
}
function alarms() {
  const out = [];
  for (const m of me) for (const x of m.safe.asked.filter((x) => x.strange)) {
    scope = m.address;
    about = x.id;
    const stopping = waiting.some((w) => w.do === 'stop' && w.id === x.id);
    out.push(el('div', { className: 'alarm' }, el('b', {}, `Was this you? Somebody asked to ${whatFor(x)} from ${m.label}.`),
      el('p', {}, `This computer didn't ask for it. ${x.left ? `It can leave in about ${span(x.left)}.` : 'It can leave now.'} If it wasn't you, your key has been stolen: stop it, and ask your guard to move everything to your safe place.`),
      stopping ? el('p', {}, el('b', {}, 'Your stop is on its way: a few seconds.')) : el('div', { className: 'row' }, rescueButton(`Stop it${m.safe.asked.length > 1 ? ` (${coins(x.amount ?? 0)} TEST)` : ''}`, act(m.address, 'stop', m.address, x.id), true),
        button('It was me', async () => {
          if (!confirm(`Did you ask to ${whatFor(x)}? Then it goes ahead when the wait is over.`)) throw new Error('nothing changed');
          await api('/api/safe/mine', { id: x.id });
        }, 'Good. It leaves by itself when the wait is over.'))));
  }
  for (const g of after) if (g.guard && g.asked.length) {
    scope = g.address;
    about = 'guard';
    out.push(el('div', { className: 'alarm' }, el('b', {}, `${nameOf(g.guard)} guards ${nameOf(g.address)}, which has something waiting:`),
      ...g.asked.map((x) => el('p', {}, `${whatFor(x)[0].toUpperCase()}${whatFor(x).slice(1)}. ${x.left ? `About ${span(x.left)} to go.` : 'It can leave now.'}`)),
      el('p', {}, `Ask ${nameOf(g.address)}, by phone or in person, whether it's really them.`),
      el('div', { className: 'row' }, rescueButton(`${nameOf(g.guard)}: stop ${g.asked.length > 1 ? 'them all' : 'it'}`, act(g.guard, 'stop', g.address)), rescueButton(`${nameOf(g.guard)}: move everything to the safe place`, act(g.guard, 'rescue', g.address), true))));
  }
  return out;
}
function afterCards() {
  return after.map((g) => { scope = g.address; about = 'after'; return el('div', { className: 'card' }, el('h3', {}, `Looking after ${nameOf(g.address)}`),
    g.guard ? el('p', {}, `${nameOf(g.guard)} is a guard. Everything can be moved to ${nameOf(g.refuge)}, and nowhere else.`) : null,
    g.heir ? el('p', {}, `${nameOf(g.heir)} is the heir. ${g.heirIn ? `They can take over in about ${span(g.heirIn)}, unless the owner uses the account.` : 'They can take over now.'}`) : null,
    el('div', { className: 'row' }, g.guard && g.balance && !g.asked.length ? rescueButton(`${nameOf(g.guard)}: move everything to the safe place`, act(g.guard, 'rescue', g.address)) : null,
      g.heir && !g.heirIn && g.balance ? button(`${nameOf(g.heir)}: take over`, act(g.heir, 'inherit', g.address)) : null)); });
}
function fillRules() {
  const f = $('rules'), m = account(), r = m.safe.rules;
  f.replaceChildren();
  addFields(f, RULES);
  f.append(el('p', { className: 'muted' }, m.safe.unused ? 'This account hasn\'t sent anything yet, so this counts at once.' : `This account has been used, so the change waits ${span(r.wait)} first. Otherwise a thief could simply switch the protection off.`), el('button', { className: 'main' }, 'Save'));
  const setTime = (n, v) => { const u = v % 86400 === 0 ? 86400 : v % 3600 === 0 ? 3600 : 60; f.elements[`${n}-unit`].value = u; f.elements[n].value = v / u; };
  const setWho = (n, a) => { if (!a) return; if (me.some((x) => x.address === a)) f.elements[`${n}-pick`].value = a; else f.elements[n].value = a; };
  f.elements.limit.value = coins(r.limit);
  setTime('wait', r.wait);
  if (r.heirAfter) setTime('heirAfter', r.heirAfter);
  setWho('guard', r.guards[0]); setWho('refuge', r.refuge); setWho('heir', r.heir);
}
$('rulesBox').ontoggle = () => { if ($('rulesBox').open) fillRules(); };
$('acct').onchange = () => { shown = ''; if ($('rulesBox').open) fillRules(); $('acct').blur(); tick(); };
$('rules').onsubmit = (e) => {
  e.preventDefault();
  const b = $('rules').querySelector('button.main');
  run(b, async () => { await api('/api/safe/rules', { from: account().address, ...readFields($('rules'), RULES) }); $('rulesBox').open = false; }, 'Sent. You\'ll see it above in a few seconds.');
};
$('send').onclick = () => run($('send'), async () => {
  const r = await api('/api/wallet/send', { from: account().address, to: $('sendTo').value, amount: $('sendN').value, fee: '0.0001', memo: '' });
  $('sendN').value = '';
  sentNote = r.wait ? `That's more than the limit, so ${r.amount} TEST leaves by itself in about ${span(r.wait)}. You can stop it until then.` : 'Sent. It arrives in a few seconds.';
}, () => sentNote);
$('thief').onclick = () => run($('thief'), () => api('/api/safe/ask', { from: account().address, to: $('sendTo').value, amount: $('sendN').value, strange: true }).then(() => { $('sendN').value = ''; }), 'The thief has asked. Watch the top of this page in a few seconds.');
let sentNote = '';

let shown = '', focused = 0, pressed = 0;
// A redraw between pressing and letting go would swallow the click.
document.addEventListener('pointerdown', () => { pressed = Date.now(); });
for (const e of ['pointerup', 'pointercancel']) document.addEventListener(e, () => { setTimeout(() => { pressed = 0; }, 50); });
document.addEventListener('focusin', () => { focused = Date.now(); });
document.addEventListener('change', (e) => { if (e.target.tagName === 'SELECT' && $('pots').contains(e.target)) e.target.blur(); });
async function refresh() {
  const r = await api('/api/steps');
  me = r.me; pots = r.pots; after = r.lookingAfter; waiting = r.waiting; locked = r.locked;
  // A list may be open: redrawing would shut it. But not for long, or an alarm could stay hidden behind one left open.
  const active = document.activeElement;
  if (active?.tagName === 'SELECT' && $('pots').contains(active) && Date.now() - focused < 15000) return;
  const now = JSON.stringify([me, pots, after, waiting, locked]);
  if (now === shown || Date.now() - pressed < 3000) return;
  shown = now;
  // What's being typed or chosen, and where, must survive the redraw.
  const kept = [...$('pots').querySelectorAll('input[id], select[id]')].map((e) => [e.id, e.value]);
  const focus = active?.id, caret = active?.tagName === 'INPUT' && active.type !== 'number' ? [active.selectionStart, active.selectionEnd] : null;
  $('people').replaceChildren(...me.map((m) => el('p', {}, el('b', {}, m.label), ` ${coins(m.balance)} TEST`, m.safe.leaving ? el('span', { className: 'muted' }, ` (and ${coins(m.safe.leaving)} on its way out)`) : null, m.maturing ? el('span', { className: 'muted' }, ` (${coins(m.maturing)} just mined, ready in under a minute)`) : null, el('span', { className: 'muted' }, ` ${short(m.address)}`))));
  for (const id of ['acct', 'sendTo']) {
    if (document.activeElement === $(id)) continue;
    const was = $(id).value;
    $(id).replaceChildren();
    peopleOptions($(id));
    if (me.some((m) => m.address === was)) $(id).value = was;
    else if (id === 'sendTo' && me[1]) $(id).value = me.at(-1).address;
  }
  $('alarms').replaceChildren(...alarms());
  $('safe').replaceChildren(...safeCard(account()));
  $('after').replaceChildren(...afterCards());
  $('friends').hidden = me.length > 3;
  $('share').hidden = me.length < 2;
  $('pots').replaceChildren(...(pots.length ? pots.map(potCard) : [el('p', { className: 'muted' }, 'None yet. Open the first one above.')]));
  for (const [id, v] of kept) if ($(id) && !$(id).readOnly) $(id).value = v;
  if (focus && $(focus) && document.activeElement !== $(focus)) { $(focus).focus({ preventScroll: true }); if (caret && $(focus).setSelectionRange) $(focus).setSelectionRange(...caret); }
  if (kind) for (const s of $('form').querySelectorAll('select')) for (const o of s.options) { const m = me.find((x) => x.address === o.value); if (m) o.textContent = `${m.label} (${coins(m.balance - m.maturing)})`; }
}
$('friends').onclick = () => run($('friends'), async () => {
  for (const label of ['Alice', 'Bob', 'Carol']) if (!me.some((m) => m.label === label)) await api('/api/wallet/new', { label });
}, 'Made Alice, Bob and Carol. Now give them some coins.').then(() => {
  if (!kind) return;
  const typed = [...$('form').elements].filter((e) => e.name).map((e) => [e.name, e.value]);
  choose(kind);
  for (const [n, v] of typed) if (v) $('form').elements[n].value = v;
});
$('share').onclick = () => run($('share'), async () => {
  let wait = 0;
  for (const m of me.slice(1)) wait = Math.max(wait, (await api('/api/wallet/send', { from: me[0].address, to: m.address, amount: '3', fee: '0.0001', memo: '' })).wait ?? 0);
  sentNote = wait ? `Some of these are over your limit, so they leave by themselves in about ${span(wait)}.` : 'Sent. They have it once it\'s in a block, in a few seconds.';
}, () => sentNote);
const tick = () => refresh().catch((e) => say(`Groat isn't answering: ${e.message}`, true));
tick();
setInterval(tick, 3000);
