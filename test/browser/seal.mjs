// Real-browser check of the Seal tab and the public /check page, in WebKit and Firefox.
// Not part of `npm test`: Playwright and its browsers are installed only for this run.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { firefox, webkit } from 'playwright';
import { Chain } from '../../src/chain.ts';
import { Wallet } from '../../src/wallet.ts';
import { grow } from '../helpers.ts';

const root = join(fileURLToPath(new URL('../..', import.meta.url)));
const programs = [];

async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

async function waitOk(url, n = 80) {
  for (let i = 0; i < n; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${url} did not start`);
}

function start(script, args) {
  const child = spawn(process.execPath, ['--no-warnings', join(root, script), ...args], { cwd: root, stdio: 'ignore' });
  programs.push(child);
  return child;
}

async function stopAll() {
  await Promise.all(programs.splice(0).map((p) => new Promise((r) => { p.once('exit', r); p.kill(); setTimeout(r, 2000); })));
}

async function waitText(page, sel, re, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const text = await page.textContent(sel);
    if (text && re.test(text) && !/Reading|Checking/.test(text)) return text;
    await page.waitForTimeout(200);
  }
  throw new Error(`${sel} never matched ${re}: ${await page.textContent(sel)}`);
}

async function minedSeal(page) {
  for (let i = 0; i < 60; i++) {
    const seals = await page.evaluate(async () => (await fetch('/api/seals').then((r) => r.json())).seals);
    if (seals[0]?.code && seals[0].height !== null) return seals[0];
    await page.waitForTimeout(500);
  }
  throw new Error('seal was not mined');
}

const data = mkdtempSync(join(tmpdir(), 'groat-seal-browser-'));
const pubDir = mkdtempSync(join(tmpdir(), 'groat-seal-public-'));
try {
  const main = new Wallet(join(data, 'wallet.json')).main;
  grow(new Chain(data), main.address, 4);
  const [port, p2p, phone, pubPort] = [await freePort(), await freePort(), await freePort(), await freePort()];
  start('src/server.ts', ['--data', data, '--port', String(port), '--p2p-port', String(p2p), '--phone-port', String(phone), '--solo']);
  await waitOk(`http://127.0.0.1:${port}/api/info`);
  start('src/miner.ts', ['--node', `http://127.0.0.1:${port}`, '--no-gpu', '--threads', '2']);

  const dash = `http://127.0.0.1:${port}`;
  // First seal a message through the API so the public snapshot can include it, then drive both browsers.
  const made = await fetch(dash + '/api/seals', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'snapshot seal for /check' }) }).then((r) => r.json());
  assert.ok(made.code, JSON.stringify(made));
  for (let i = 0; i < 60; i++) {
    const info = await fetch(dash + '/api/seals').then((r) => r.json());
    if (info.seals[0]?.height !== null) break;
    await new Promise((r) => setTimeout(r, 500));
    if (i === 59) throw new Error('snapshot seal was not mined');
  }

  copyFileSync(join(data, 'blocks.jsonl'), join(pubDir, 'blocks.jsonl'));
  start('src/public-node.ts', ['--data', pubDir, '--port', String(pubPort), '--host', '127.0.0.1']);
  await waitOk(`http://127.0.0.1:${pubPort}/check`);
  const pub = `http://127.0.0.1:${pubPort}`;

  // Dashboard flows seal new messages on the live node. /check uses the snapshot seal, which the public node has.
  for (const [name, engine] of [['webkit', webkit], ['firefox', firefox]]) {
    const browser = await engine.launch({ headless: true });
    const message = `${name} browser seal ${Date.now()}`;
    try {
      const page = await browser.newPage();
      await page.goto(dash + '/#seal', { waitUntil: 'networkidle' });
      await page.click('nav button[data-view="seal"]');
      await page.waitForSelector('#sealForm');
      await page.fill('#sealText', message);
      await page.click('#sealBtn');
      assert.match(await waitText(page, '#sealMsg', /Sent:|could not|over /), /Sent:/);
      const sealed = await minedSeal(page);
      await page.fill('#ckCode', sealed.code);
      await page.fill('#ckText', message);
      await page.click('#ckBtn');
      assert.match(await waitText(page, '#ckMsg', /matches|Not the same/), /It matches/);
      await page.fill('#ckText', message + ' changed');
      await page.click('#ckBtn');
      assert.match(await waitText(page, '#ckMsg', /Not the same|matches/), /Not the same/);

      const check = await browser.newPage();
      const errors = [];
      check.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
      await check.goto(pub + '/check#' + made.code, { waitUntil: 'networkidle' });
      assert.equal(await check.inputValue('#code'), made.code);
      await check.fill('#text', 'snapshot seal for /check');
      await check.click('#go');
      assert.match(await waitText(check, '#out', /It matches|Not the same|doesn't know/), /It matches/);
      assert.equal(await check.evaluate(async () => (await fetch('/favicon-32.png')).ok), true);
      const csp = errors.filter((e) => /favicon|Content-Security-Policy/i.test(e));
      assert.equal(csp.length, 0, `${name} CSP: ${csp.join(' | ')}`);
      console.log(`PASS ${name}`);
    } finally {
      await browser.close();
    }
  }
} finally {
  await stopAll();
  rmSync(data, { recursive: true, force: true });
  rmSync(pubDir, { recursive: true, force: true });
}
