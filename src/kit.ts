// Starter kits: printable pages made by your node, with your own QR codes in them.
//   /kit/counter  a counter sign for a shop (pay QR, perks, steps for customers) + a staff cheat sheet
//   /kit/invite   an invite for a friend (phone wallet QR, PC download, your node's address)
// Print them from the browser (Ctrl+P), or "Save as PDF" to send.
import { COIN, COIN_NAME, TICKER } from './config.ts';

export const DOWNLOAD_URL = 'https://github.com/WhatFlix/hum/releases/latest';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const coins = (u: number) => (u / COIN).toFixed(8).replace(/\.?0+$/, '');

const STYLE = `
@page { size: A4; margin: 14mm; }
* { box-sizing: border-box; }
body { margin: 0; color: #15131c; background: #ecebf0; font: 15px/1.5 "Segoe UI", system-ui, -apple-system, sans-serif; }
.sheet { background: #fff; width: 210mm; max-width: 100%; min-height: 297mm; margin: 16px auto; padding: 16mm 15mm; border-radius: 6px; box-shadow: 0 6px 30px rgba(0,0,0,.12); }
.bar { position: sticky; top: 0; z-index: 5; display: flex; gap: 10px; justify-content: center; align-items: center; flex-wrap: wrap; padding: 10px; background: #15131c; color: #eee; font-size: 14px; }
.bar button { border: 0; border-radius: 10px; padding: 10px 18px; font: 700 15px system-ui, sans-serif; background: linear-gradient(135deg,#ff7a45,#ff9a5c); color: #1a0b04; cursor: pointer; }
.brand { display: flex; align-items: center; gap: 12px; font-weight: 800; font-size: 20px; }
.brand img { width: 44px; height: 44px; border-radius: 11px; }
h1 { font-size: 46px; line-height: 1.05; margin: 18px 0 6px; letter-spacing: -1px; }
h2 { font-size: 22px; margin: 26px 0 8px; }
.accent { color: #e8601f; }
.sub { font-size: 20px; color: #4b4858; margin: 0 0 8px; }
.qrbox { width: 92mm; max-width: 80vw; margin: 18px auto 10px; padding: 12px; border: 3px solid #15131c; border-radius: 22px; }
.qrbox svg { display: block; width: 100%; height: auto; }
.qrbox.small { width: 58mm; }
.center { text-align: center; }
.steps { counter-reset: s; list-style: none; padding: 0; margin: 10px 0; }
.steps li { counter-increment: s; position: relative; padding: 6px 0 6px 46px; font-size: 16px; }
.steps li::before { content: counter(s); position: absolute; left: 0; top: 5px; width: 32px; height: 32px; border-radius: 50%; background: #15131c; color: #fff; font-weight: 800; display: grid; place-items: center; }
.perk { border: 2px dashed #e8601f; border-radius: 14px; padding: 8px 14px; font-size: 14.5px; break-inside: avoid; }
.perk b { font-size: 17px; }
.perks { display: grid; gap: 8px; margin: 8px 0; }
.some .qrbox { width: 72mm; }
.many .qrbox { width: 56mm; margin: 12px auto 6px; }
.many h2 { margin: 16px 0 6px; }
.many .big { font-size: 16px; }
.many .note { margin-top: 14px; }
.many .perks { grid-template-columns: 1fr 1fr; }
.many h1 { font-size: 40px; margin-top: 12px; }
.stampdots { letter-spacing: 4px; color: #e8601f; }
.note { font-size: 12.5px; color: #6b6878; border-top: 1px solid #ddd; padding-top: 10px; margin-top: 22px; }
.mono { font-family: ui-monospace, Consolas, monospace; word-break: break-all; font-size: 13px; }
.cols { display: grid; grid-template-columns: 1fr 1fr; gap: 22px; }
.box { border: 1px solid #ddd; border-radius: 16px; padding: 14px 18px; }
.warn { background: #fff4e8; border-radius: 12px; padding: 10px 14px; font-size: 14px; }
.big { font-size: 18px; }
@media (max-width: 700px) { .sheet { padding: 22px 18px; min-height: 0; margin: 0; border-radius: 0; } h1 { font-size: 34px; } .cols { grid-template-columns: 1fr; } }
@media print { body { background: #fff; } .bar { display: none; } .sheet { margin: 0; padding: 0; box-shadow: none; width: auto; min-height: 0; } .pagebreak { break-before: page; } }
`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><link rel="icon" href="/icons/favicon-32.png"><style>${STYLE}</style></head><body>
<div class="bar">Print it (or "Save as PDF" to send) <button type="button" onclick="print()">🖨️ Print</button></div>
${body}</body></html>`;
}

const brand = `<div class="brand"><img src="/icons/icon-192.png" alt="">${COIN_NAME}</div>`;

export interface CounterData {
  title: string; // shop name to print
  address: string;
  name: string | null; // @name
  payQr: string; // SVG for "groat:<address>"
  perks: { stamps: number; min: number; reward: string }[];
}

export function counterSign(d: CounterData): string {
  const perks = d.perks.map((p) => `<div class="perk">🎟️ <b>${esc(p.reward)}</b><br>
    ${p.stamps} stamps · ${p.min > 0 ? `one per payment of ${coins(p.min)} ${TICKER} or more` : 'one per payment'}${p.stamps <= 10 ? ` <span class="stampdots">${'○'.repeat(p.stamps)}</span>` : ''}</div>`).join('');
  const fit = d.perks.length >= 3 ? 'many' : d.perks.length ? 'some' : '';
  const tail = d.address.slice(-4);
  return page(`${d.title}: counter sign`, `
<div class="sheet ${fit}">
  ${brand}
  <h1>We take <span class="accent">${COIN_NAME}</span></h1>
  <p class="sub">${esc(d.title)}${d.name ? ` · <b>@${esc(d.name)}</b>` : ''}</p>
  <div class="qrbox">${d.payQr}</div>
  <p class="center big"><b>Open your ${COIN_NAME} pocket wallet → Scan</b><br>then enter the amount. Check it says ${d.name ? `<b>@${esc(d.name)}</b>` : `an address ending <b>${tail}</b>`}.</p>
  ${perks ? `<h2>Perks</h2><div class="perks">${perks}</div><p style="font-size:14px;color:#4b4858;margin:4px 0">Your stamps appear in your pocket wallet. With a full card, tap <b>Use</b> and show us the screen.</p>` : ''}
  <h2>New to ${COIN_NAME}?</h2>
  <p class="big">Ask at the counter: we'll show you a code to get the free pocket wallet on your phone. It takes 2 minutes. Keep the 24 words it gives you safe: they are your wallet.</p>
  <div class="note">You can't take a payment back. ${COIN_NAME} is an experiment between friends: it isn't for sale and may never be worth anything.
    <div class="mono" style="margin-top:6px">${esc(d.address)}</div></div>
</div>
<div class="sheet pagebreak">
  ${brand}
  <h1 style="font-size:34px">Staff sheet: taking ${COIN_NAME}</h1>
  <h2>A payment</h2>
  <ol class="steps">
    <li>On the shop computer, open ${COIN_NAME} → <b>Shop</b> tab.</li>
    <li>Type the amount and what it's for, then <b>Show QR code</b>. Turn the screen to the customer.</li>
    <li>They tap <b>Scan</b> in their pocket wallet and photograph the code.</li>
    <li>Wait for the screen to turn <b>green: ✓ Paid</b> (about 5 seconds). <b>Only hand things over when it's green.</b></li>
  </ol>
  <p>Paying from the printed sign instead? They type the amount themselves. Make the same request on the till first: a payment of exactly that amount turns it green.</p>
  <h2>A perk</h2>
  <ol class="steps">
    <li>The customer taps <b>Use</b> on a full stamp card and shows you the 🎟️ screen.</li>
    <li>Look at <b>Perks to hand over</b> on the Shop tab. <b>Checking…</b> means wait a few seconds.</li>
    <li>When it says <b>Give @name: … ✓ Confirmed</b>, hand it over. <b>Not valid</b> means don't.</li>
  </ol>
  <h2>A new customer</h2>
  <ol class="steps">
    <li>On the Shop tab, click <b>👋 New customer</b> and let them scan the code with their phone camera.</li>
    <li>They add it to their Home Screen, create a wallet there and write down the 24 words.</li>
    <li>New wallets start empty: coins come from a friend, or from mining (on a PC, or right in the wallet).</li>
  </ol>
  <div class="warn">Keep the shop computer on and online while you're open. Its 24-word recovery phrase is the shop's money: keep it written down somewhere safe, away from the shop.</div>
</div>`);
}

export interface InviteData {
  from: string | null; // @name
  pocketUrl: string | null;
  pocketQr: string; // SVG, or '' when networking is off
  internet: boolean; // the pocket link works away from home
  nodeAddress: string | null; // for "Link another PC"
}

export function inviteSheet(d: InviteData): string {
  const who = d.from ? `@${esc(d.from)}` : 'a friend';
  return page(`Join ${COIN_NAME}`, `
<div class="sheet">
  ${brand}
  <h1>Join me on <span class="accent">${COIN_NAME}</span></h1>
  <p class="sub">An invite from <b>${who}</b>. ${COIN_NAME} is a small coin we run between friends, on our own computers: quantum-safe, mined fairly, nothing pre-mined.</p>
  <div class="cols">
    <div class="box">
      <h2 style="margin-top:4px">📱 On your phone</h2>
      ${d.pocketQr ? `<div class="qrbox small">${d.pocketQr}</div>
      <ol class="steps">
        <li>Scan this with your camera and open the link.</li>
        <li>Add it to your Home Screen first, then open it from the icon.</li>
        <li>Tap <b>Create a new wallet</b> and write the 24 words on paper.</li>
        <li>Tap <b>⛏ Start mining</b> to help secure the network and earn ${COIN_NAME}.</li>
      </ol>
      <p style="font-size:13px;color:#4b4858">${d.internet ? 'Works on Wi-Fi or mobile data (if your network has IPv6), while my computer is on.' : 'Works on my home Wi-Fi.'}</p>
      <div class="mono">${esc(d.pocketUrl ?? '')}</div>` : '<p>Ask me for the phone link: my node has networking switched off right now.</p>'}
    </div>
    <div class="box">
      <h2 style="margin-top:4px">💻 On a PC or Mac</h2>
      <ol class="steps">
        <li><b>Phone me first</b>, on the number you already have. We'll do this together on the call.</li>
        <li>Download ${COIN_NAME} (on Windows, <b>Groat-Windows.zip</b>): <span class="mono">${esc(DOWNLOAD_URL)}</span></li>
        <li>Before you open it, we compare its fingerprint. I read it aloud from my own ${COIN_NAME}, never from a web page.</li>
        <li>If it matches: on Mac and Linux, install <b>Node.js 24.7</b> or newer from nodejs.org. Then unzip ${COIN_NAME} and double-click <b>Start ${COIN_NAME}</b>.</li>
        ${d.nodeAddress ? `<li>To join my network: <b>Network → Link another PC</b>, and add <span class="mono">${esc(d.nodeAddress)}</span></li>` : ''}
      </ol>
      <p style="font-size:13px;color:#4b4858"><b>A ${COIN_NAME} file that arrives in chat is fake until you have phoned me.</b> Later versions only come from inside ${COIN_NAME}. Your PC can mine ${TICKER}, which is how new coins are made.</p>
    </div>
  </div>
  <h2>Getting your first ${TICKER}</h2>
  <p class="big">Send me your wallet address (Receive → Copy address) and I'll send you a few to start. Then claim an <b>@name</b> so friends can pay you by name.</p>
  <div class="note">Your 24 words are your wallet: anyone who sees them can take your coins, and nobody can recover them for you. ${COIN_NAME} is an experiment between friends: it isn't for sale, it's unaudited, and it may never be worth anything.</div>
</div>`);
}
