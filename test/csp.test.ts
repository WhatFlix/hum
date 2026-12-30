// Pages this node serves may only run their own scripts, even if a stranger's text slipped past escaping.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { KIT_SCRIPT } from '../src/kit.ts';
import { pageFile, pagePolicy } from '../src/policy.ts';
import { cleanupAll, tempDir } from './helpers.ts';

after(cleanupAll);

test('the page policy allows only this node and the inline scripts it names', () => {
  const script = 'console.log(1)';
  const hash = createHash('sha256').update(script).digest('base64');
  const policy = pagePolicy(script);
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, new RegExp(`script-src 'self' 'sha256-${hash.replace(/[+/=]/g, '\\$&')}'`));
  assert.match(policy, /frame-ancestors 'none'/);
  const page = pageFile('<html>\r\n<script>alert(1)</script>\r\n</html>');
  assert.equal(page.html.includes('\r'), false);
  assert.match(page.policy, /sha256-/);
});

const freePort = () => new Promise<number>((done) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => done(p)); }); });
let node: ChildProcess | null = null;
after(() => { node?.kill(); });

test('the dashboard, kit pages and public node send a strict policy', { timeout: 60_000 }, async () => {
  const port = await freePort();
  node = spawn(process.execPath, ['--no-warnings', fileURLToPath(new URL('../src/server.ts', import.meta.url)), '--port', String(port), '--p2p-port', '0', '--phone-port', '0', '--solo', '--data', tempDir()], { stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`${url}/api/info`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 200)); }
  const dash = await fetch(url + '/');
  const csp = dash.headers.get('content-security-policy') ?? '';
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self'/);
  assert.equal(dash.headers.get('x-content-type-options'), 'nosniff');
  const kit = await fetch(url + '/kit/invite');
  assert.equal(kit.status, 200);
  assert.match(kit.headers.get('content-security-policy') ?? '', new RegExp(createHash('sha256').update(KIT_SCRIPT).digest('base64').replace(/[+/=]/g, '\\$&')));
  assert.match(await kit.text(), /id="print"/);
});
