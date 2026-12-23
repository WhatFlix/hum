// The phone wallet's permanent home: a static copy of the wallet that any web host can serve.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { after, describe, test } from 'node:test';
import { CHAIN_ID } from '../src/config.ts';
import { buildPocketSite } from '../src/pocket.ts';
import { cleanupAll, tempDir } from './helpers.ts';

after(cleanupAll);

function filesUnder(dir: string, base = ''): string[] {
  return readdirSync(dir).flatMap((n) => statSync(join(dir, n)).isDirectory() ? filesUnder(join(dir, n), posix.join(base, n)) : [posix.join(base, n)]);
}

describe('pocket wallet site', () => {
  test('is marked as the permanent home of this chain, with a strict policy that lets it reach https nodes', () => {
    const out = join(tempDir(), 'site');
    buildPocketSite(out);
    const html = readFileSync(join(out, 'index.html'), 'utf8');
    assert.match(html, new RegExp(`<meta name="groat-hosted" content="${CHAIN_ID}">`));
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'(;|$)/, 'only its own scripts');
    assert.match(csp, /connect-src 'self' https:/);
    assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<script'), 'policy comes before any script');
    assert.ok(existsSync(join(out, '.nojekyll')));
  });

  test('carries the licence of every library it bundles', () => {
    const out = join(tempDir(), 'site');
    buildPocketSite(out);
    const notice = readFileSync(join(out, 'lib', 'NOTICE.txt'), 'utf8');
    for (const pkg of ['@noble/hashes', '@noble/ciphers', '@noble/post-quantum', '@scure/bip39', 'jsqr', 'hash-wasm']) {
      assert.ok(notice.includes(pkg + ' '), `NOTICE lists ${pkg}`);
      assert.match(readFileSync(join(out, 'lib', ...pkg.split('/'), 'LICENSE.txt'), 'utf8'), /MIT|Apache/i, `${pkg} licence`);
    }
  });

  test('every import and file reference in it points at a file that is there', () => {
    const out = join(tempDir(), 'site');
    buildPocketSite(out);
    const files = new Set(filesUnder(out));
    for (const f of files) {
      if (!f.endsWith('.js')) continue;
      const src = readFileSync(join(out, f), 'utf8');
      assert.ok(!src.includes('/wallet/lib/'), `${f} still points at a node path`);
      for (const [, spec] of src.matchAll(/(?:^|[;\n}])\s*(?:import|export)\s[^'";]*?from\s*['"]([^'"]+)['"]/g) /* real statements, not examples in comments */) {
        assert.ok(spec.startsWith('.'), `${f}: bare import ${spec}`);
        const target = posix.normalize(posix.join(posix.dirname(f), spec.split('?')[0])); // a version after ? isn't part of the name
        assert.ok(files.has(target), `${f}: ${spec} -> ${target} is missing`);
      }
    }
    for (const ref of ['app.js', 'style.css', 'manifest.webmanifest', 'icon-192.png', 'lib/jsqr/dist/jsQR.js', 'miner-worker.js', 'argon2d.js', 'lib/argon2.wasm']) {
      assert.ok(files.has(ref), `missing ${ref}`);
    }
  });

  test('only ever replaces a folder it built itself', () => {
    const other = join(tempDir(), 'someone-elses');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'precious.txt'), 'keep me');
    assert.throws(() => buildPocketSite(other), /other files/);
    assert.equal(readFileSync(join(other, 'precious.txt'), 'utf8'), 'keep me');
    const out = join(tempDir(), 'site');
    buildPocketSite(out);
    writeFileSync(join(out, 'stale.js'), 'old');
    buildPocketSite(out); // rebuilding its own folder is fine, and clears what's left over
    assert.ok(!existsSync(join(out, 'stale.js')));
    assert.ok(existsSync(join(dirname(join(out, 'x')), 'index.html')));
  });
});
