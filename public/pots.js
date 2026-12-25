// The Pots page (test chain only). Everything written by other people goes in as text, never as HTML.
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids.filter((k) => k !== null)); return e; };
const COIN = 1e8;
const coins = (n) => (n / COIN).toFixed(8).replace(/\.?0+$/, '');
const short = (a) => `${a.slice(0, 12)}…${a.slice(-4)}`;
let me = [], pots = [], kind = null;
const nameOf = (a) => me.find((m) => m.address === a)?.label ?? short(a);
const list = (v) => (v === 'anyone' ? 'Anyone' : v.map(nameOf).join(' or '));
const span = (s) => { s = Math.ceil(s); return s < 90 ? `${s} seconds` : s < 5400 ? `${Math.round(s / 60)} minutes` : s < 172800 ? `${Math.round(s / 3600)} hours` : `${Math.round(s / 86400)} days`; };

async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
function say(text, bad = false) { $('say').textContent = text; $('say').className = bad ? 'bad' : 'good'; }
async function run(button, work, done) {
  button.disabled = true;
  try { await work(); say(done); await refresh(); } catch (e) { say(e.message[0].toUpperCase() + e.message.slice(1), true); }
  button.disabled = false;
}

const KINDS = {
  safe: ['Safe account', 'Savings a thief can\'t empty: taking coins out needs a wait, and a friend can stop it. An heir can take over if you\'re gone.'],
  bet: ['Bet', 'Two people put in the same amount. A referee picks the winner, but can never take the coins.'],
  deal: ['Deal', 'Pay for something safely. The seller gets the coins when the buyer is happy.'],
  group: ['Group pot', 'Chip in together. If the goal isn\'t reached in time, everyone gets their coins back.'],
};
const person = (name, label, help, optional) => ({ name, label, help, optional, type: 'person' });
const time = (name, label, help, n, unit) => ({ name, label, help, type: 'time', n, unit });
const amount = (name, label, help) => ({ name, label, help, type: 'amount' });
const FIELDS = {
  safe: [amount('amount', 'Coins to put in', 'You can add more later.'), time('delay', 'How long a withdrawal takes', 'Long enough for your guard to notice. A day is sensible; use a few minutes to try it.', 3, 60),
    person('guard', 'Guard', 'A friend who can stop a withdrawal, or send everything to your safe place. They can\'t take anything.', true),
    person('refuge', 'Safe place', 'Another address of yours, with a different key kept somewhere else.', true),
    person('heir', 'Heir', 'Can take over if you haven\'t used this pot for a long time.', true), time('heirAfter', 'How long before the heir can take over', 'Anything you do with this pot starts the wait again.', 10, 60)],
  bet: [amount('amount', 'Stake for each person', ''), person('other', 'Who you\'re betting against', ''), person('referee', 'Referee', 'Someone you both trust to be fair.'), time('ends', 'Give the stakes back if undecided after', '', 10, 60)],
  deal: [amount('amount', 'Price', ''), person('other', 'Seller', ''), person('referee', 'Referee', 'Settles it if you disagree.', true), time('ends', 'If nobody does anything, finish after', '', 10, 60),
    { name: 'end', label: 'Then the coins go to', help: 'If the seller: complain in time. If the buyer: sellers may not agree to it.', type: 'choice', options: [['seller', 'the seller'], ['buyer', 'the buyer']] }],
  group: [amount('goal', 'Goal', ''), amount('amount', 'Your own share', 'Each person puts in at least 1/64 of the goal.'), person('other', 'Who gets it', ''), time('ends', 'Give everything back if the goal isn\'t reached after', '', 10, 60)],
};

for (const [k, [title, text]] of Object.entries(KINDS)) {
  $('kinds').append(el('button', { type: 'button', onclick: () => choose(k), id: `k-${k}` }, el('b', {}, title), el('span', {}, text)));
}
function peopleOptions(select, none) {
  select.append(...(none ? [el('option', { value: '' }, none)] : []), ...me.map((m) => el('option', { value: m.address }, `${m.label} (${coins(m.balance - m.maturing)})`)));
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
  for (const d of FIELDS[k]) {
    let input;
    if (d.type === 'person') {
      input = el('div', { className: 'two' }, el('select', { name: `${d.name}-pick`, ariaLabel: d.label }), el('input', { name: d.name, placeholder: 'or paste an address or @name', autocomplete: 'off', spellcheck: false, ariaLabel: `${d.label}: address or @name` }));
      peopleOptions(input.firstChild, d.optional ? 'Nobody' : 'Choose…');
    } else if (d.type === 'time') {
      const unit = el('select', { name: `${d.name}-unit`, ariaLabel: 'Unit' }, ...[[60, 'minutes'], [3600, 'hours'], [86400, 'days']].map(([v, t]) => el('option', { value: v }, t)));
      unit.value = d.unit;
      input = el('div', { className: 'two' }, el('input', { name: d.name, type: 'number', min: 1, step: 1, value: d.n }), unit);
    } else if (d.type === 'choice') input = el('select', { name: d.name }, ...d.options.map(([v, t]) => el('option', { value: v }, t)));
    else input = el('input', { name: d.name, inputMode: 'decimal', placeholder: '0.5', autocomplete: 'off' });
    f.append(el('label', {}, d.label + (d.optional ? ' (optional)' : ''), d.help ? el('small', {}, d.help) : null, input));
  }
  f.append(el('label', {}, 'What is it for? (optional)', el('small', {}, 'Everyone can read this.'), el('input', { name: 'note', maxLength: 80, autocomplete: 'off' })));
  f.append(el('button', { className: 'main' }, 'Open the pot'));
}
$('form').onsubmit = (e) => {
  e.preventDefault();
  const f = $('form'), v = (n) => f.elements[n].value.trim();
  const body = { kind, from: v('from'), note: v('note') };
  for (const d of FIELDS[kind]) body[d.name] = d.type === 'person' ? v(d.name) || v(`${d.name}-pick`) : d.type === 'time' ? Math.round(Number(v(d.name)) * Number(v(`${d.name}-unit`))) : v(d.name);
  run(f.querySelector('button.main'), () => api('/api/pots/open', body), 'Sent. The pot appears below once it\'s in a block, in a few seconds.');
};

const destination = (to) => (to === 'back' ? 'back to whoever put them in' : to === 'any' ? 'anywhere they choose' : `to ${nameOf(to)}`);
function describe(p, w) {
  let s = `${list(w.by)} can send the coins ${destination(w.to)}`;
  if (w.ask) s += `, ${span(w.ask)} after asking`;
  if (w.when === 'full') s += p.even ? ', once both have paid in' : ', once the goal is reached';
  if (w.when === 'short') s += p.even ? ', until both have paid in' : ', if the goal isn\'t reached';
  if (w.wait) s += w.since === 'seen' ? `, if the owner does nothing for ${span(w.wait)}` : `, ${span(w.wait)} after it opened`;
  return `${s}.`;
}
function potCard(p) {
  const c = el('div', { className: 'card' + (p.closed ? ' done' : '') });
  const act = (label, from, body, done = 'Sent. It counts once it\'s in a block, in a few seconds.') => {
    const b = el('button', { type: 'button' }, label);
    b.onclick = () => run(b, () => api('/api/pots/step', { pot: p.id, from, ...body() }), done);
    return b;
  };
  c.append(el('div', { className: 'top' }, el('h3', {}, (KINDS[p.kind]?.[0] ?? p.kind) + (p.note ? `: ${p.note}` : '')),
    el('span', { className: 'sum' }, p.closed ? 'Finished' : `${coins(p.balance)}${p.goal ? ` of ${coins(p.goal)}` : ''} TEST`)));
  if (p.given.length) c.append(el('p', { className: 'muted' }, 'Paid in: ' + p.given.map(([a, n]) => `${nameOf(a)} ${coins(n)}`).join(', ')));
  if (p.closed) { c.append(el('p', {}, `The coins went ${destination(p.ways[p.closed.how].to)}.`)); return c; }
  if (p.asked) c.append(el('p', { className: 'alert' }, `Someone asked to send ${coins(p.asked.amount)} TEST to ${nameOf(p.asked.to)}. ${p.asked.left ? `About ${span(p.asked.left)} to go.` : 'The wait is over.'}`));
  c.append(el('ul', {}, ...p.ways.map((w) => el('li', {}, describe(p, w), w.wait && w.left ? el('span', { className: 'muted' }, ` About ${span(w.left)} to go.`) : null))));

  const row = el('div', { className: 'row' });
  p.ways.forEach((w, way) => {
    for (const a of w.canTake) row.append(act(`${nameOf(a)}: ${w.ask ? 'finish the withdrawal' : `send the coins ${destination(w.to)}`}`, a, () => ({ do: 'take', way })));
  });
  for (const a of p.canStop) row.append(act(`${nameOf(a)}: stop the withdrawal`, a, () => ({ do: 'stop' })));
  for (const a of p.canSeen) if (p.ways.some((w) => w.since === 'seen')) row.append(act(`${nameOf(a)}: I'm still here`, a, () => ({ do: 'seen' })));
  if (row.childElementCount) c.append(row);
  p.ways.forEach((w, way) => {
    for (const a of w.canAsk) {
      const n = el('input', { placeholder: 'Coins (empty = all)', inputMode: 'decimal', ariaLabel: 'Coins to take out', style: 'width:170px', id: `n-${p.id}-${way}-${a}` });
      const to = el('select', { ariaLabel: 'Where to', style: 'width:auto', id: `t-${p.id}-${way}-${a}` });
      peopleOptions(to);
      c.append(el('div', { className: 'row' }, n, to, act(`${nameOf(a)}: ask to take out`, a, () => ({ do: 'ask', way, to: to.value, amount: n.value }))));
    }
  });
  if (p.canPut.length) {
    const who = el('select', { ariaLabel: 'Who puts coins in', style: 'width:auto', id: `w-${p.id}` });
    who.append(...p.canPut.map((a) => el('option', { value: a }, nameOf(a))));
    const n = el('input', { value: p.even ? coins(p.least) : '', readOnly: p.even, placeholder: 'Coins', inputMode: 'decimal', ariaLabel: 'Coins to put in', style: 'width:130px', id: `p-${p.id}` });
    const b = el('button', { type: 'button' }, 'Put coins in');
    b.onclick = () => run(b, () => api('/api/pots/step', { pot: p.id, from: who.value, do: 'put', amount: n.value }), 'Sent. It counts once it\'s in a block, in a few seconds.');
    c.append(el('div', { className: 'row' }, who, n, b));
  }
  return c;
}

let shown = '';
async function refresh() {
  const r = await api('/api/pots');
  me = r.me; pots = r.pots;
  // What's being typed or chosen must survive the redraw.
  const kept = [...$('pots').querySelectorAll('input[id], select[id]')].map((e) => [e.id, e.value]);
  const focus = document.activeElement?.id;
  if (document.activeElement?.tagName === 'SELECT' && $('pots').contains(document.activeElement)) return; // a list may be open
  const now = JSON.stringify([me, pots]);
  if (now === shown) return;
  shown = now;
  $('people').replaceChildren(...me.map((m) => el('p', {}, el('b', {}, m.label), ` ${coins(m.balance)} TEST`, m.maturing ? el('span', { className: 'muted' }, ` (${coins(m.maturing)} just mined, ready in under a minute)`) : null, el('span', { className: 'muted' }, ` ${short(m.address)}`))));
  $('friends').hidden = me.length > 3;
  $('share').hidden = me.length < 2;
  $('pots').replaceChildren(...(pots.length ? pots.map(potCard) : [el('p', { className: 'muted' }, 'None yet. Open the first one above.')]));
  for (const [id, v] of kept) if ($(id) && !$(id).readOnly) $(id).value = v;
  if (focus && $('pots').contains($(focus))) $(focus).focus();
  if (kind) for (const s of $('form').querySelectorAll('select')) for (const o of s.options) { const m = me.find((x) => x.address === o.value); if (m) o.textContent = `${m.label} (${coins(m.balance - m.maturing)})`; }
}
$('friends').onclick = () => run($('friends'), async () => {
  for (const label of ['Alice', 'Bob', 'Carol']) if (!me.some((m) => m.label === label)) await api('/api/wallet/new', { label });
}, 'Made Alice, Bob and Carol. Now give them some coins.').then(() => { if (kind) choose(kind); });
$('share').onclick = () => run($('share'), async () => {
  for (const m of me.slice(1)) await api('/api/wallet/send', { from: me[0].address, to: m.address, amount: '1', fee: '0.0001', memo: '' });
}, 'Sent. They have it once it\'s in a block, in a few seconds.');
const tick = () => refresh().catch((e) => say(`Groat isn't answering: ${e.message}`, true));
tick();
setInterval(tick, 3000);
