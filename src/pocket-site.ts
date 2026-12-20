// Builds the phone wallet's permanent home, a static website, into docs/ (for GitHub Pages):
//   npm run pocket-site [-- <folder>]
// Wallets made there keep their keys whatever happens to a node's link; see POCKET_HOME in config.ts.
import { join, resolve } from 'node:path';
import { buildPocketSite } from './pocket.ts';

const out = resolve(process.argv[2] ?? join(import.meta.dirname, '..', 'docs'));
const r = buildPocketSite(out);
console.log(`Wrote the pocket wallet site to ${out} (${r.files} files, ${(r.bytes / 1e6).toFixed(1)} MB)`);
