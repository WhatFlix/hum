// A Groat node for a rented server: always on, so friends can join without your PC being on and without your home address.
//
//   npm run public-node -- --data /var/lib/groat
//
// It keeps the chain and passes blocks and payments on, on one public port (7778). It has no wallet, no miner, no
// dashboard and no settings: there is nothing on it to steal, and anyone breaking in could at worst switch it off.
// server/setup.sh installs it on a new Ubuntu or Debian server.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Chain } from './chain.ts';
import { COIN_NAME, DEFAULT_P2P_PORT, POCKET_HOME } from './config.ts';
import { normalizePeer, P2P } from './p2p.ts';
import { findSeal } from './seal.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({
  options: {
    data: { type: 'string', default: join(homedir(), `${COIN_NAME} Public Node`) },
    port: { type: 'string', default: String(DEFAULT_P2P_PORT) },
    host: { type: 'string', default: '::' },
    peers: { type: 'string', default: '' }, // comma-separated host:port list to connect to
  },
});
const dir = resolve(args.data!);
// Two programs writing one chain file would damage it, and a wallet has no business on a public server.
if (['wallet.json', 'wallet.json.bak'].some((f) => existsSync(join(dir, f)))) {
  console.error(`${dir} holds a wallet. A public node needs a folder of its own: choose another with --data.`);
  process.exit(1);
}
mkdirSync(dir, { recursive: true });
const version: string = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
let seeds: string[] = [];
try { seeds = JSON.parse(readFileSync(join(root, 'seeds.json'), 'utf8')).filter((x: unknown) => normalizePeer(x)); } catch { /* none */ }

console.log(`${COIN_NAME} ${version} public node. Loading the chain from ${dir} ...`);
const chain = new Chain(dir);
console.log(`Chain height ${chain.height}, tip ${chain.tip.hash.slice(0, 16)}...`);

// For checking a seal (see seal.ts) without having Groat. The browser does the work; the file is never sent here.
const pageFile = (name: string) => readFileSync(join(root, 'public', name));
const CHECK: Record<string, [string, Buffer]> = {
  '/check': ['text/html', pageFile('check.html')], '/check.js': ['text/javascript', pageFile('check.js')], '/seal.js': ['text/javascript', pageFile('seal.js')],
  '/favicon-32.png': ['image/png', pageFile('icons/favicon-32.png')], '/favicon.ico': ['image/png', pageFile('icons/favicon-32.png')],
};
const CHECK_POLICY = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** What someone sees who opens the address in a browser. */
const page = () => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${COIN_NAME} public node</title>
<style>body{font:17px/1.5 system-ui,sans-serif;background:#06070b;color:#e9e6f2;max-width:32em;margin:12vh auto;padding:0 20px}b{color:#ff8a5c}a{color:#5eead4}</style>
<h1>${COIN_NAME} public node</h1><p>It's running. Newest block: <b>#${chain.height.toLocaleString('en-GB')}</b>. Connected computers: <b>${p2p.connections()}</b>.</p>
<p>To join through it, put this page's address (without <i>http://</i>) into ${COIN_NAME}: <b>Network</b> tab, <b>Link another PC</b>.</p>
<p>Got a seal code from someone? <a href="/check">Check it here</a>.</p>
<p>There is no wallet here. <a href="${POCKET_HOME}">Phone wallet</a></p>`;

const p2p = new P2P(chain, {
  host: args.host!, port: Number(args.port), dataDir: dir, isPublic: true,
  seeds: [...seeds, ...args.peers!.split(',').filter(Boolean)],
  pages: {
    handle(req: IncomingMessage, res: ServerResponse, url: URL) {
      if (req.method !== 'GET') return false;
      if (url.pathname === '/seal') {
        const seal = findSeal(chain, url.searchParams.get('id') ?? '');
        res.writeHead(seal ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(seal ?? { error: 'no such seal' }));
        return true;
      }
      const check = Object.hasOwn(CHECK, url.pathname) ? CHECK[url.pathname] : undefined;
      if (check) {
        res.writeHead(200, { 'content-type': check[0].startsWith('image/') ? check[0] : `${check[0]}; charset=utf-8`, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': CHECK_POLICY });
        res.end(check[1]);
        return true;
      }
      if (url.pathname !== '/') return false;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
      res.end(page());
      return true;
    },
  },
});
p2p.allowInternet = true;
p2p.start();
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => process.exit(0)); // every block is already saved
