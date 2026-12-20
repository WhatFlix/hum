// Where Hum keeps your wallet and chain.
//
// Your coins must never live inside the program folder: people delete or replace that folder when they
// update, tidy their Downloads, or unzip a new version somewhere else. So everything that matters goes in
// one folder in your user folder, "Hum Data", which updates never touch:
//
//   Windows  C:\Users\<you>\Hum Data
//   Mac      /Users/<you>/Hum Data
//   Linux    /home/<you>/Hum Data
//
// (Not AppData or Documents: on Windows those can be redirected to OneDrive, which would upload your
// keys, or hidden away from you.) Set HUM_DATA, or start with --data, to use another folder.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The program folder (the one with package.json). */
export const PROGRAM_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Versions before 0.6 kept their data here, inside the program folder. */
export const LEGACY_DATA_DIR = join(PROGRAM_DIR, 'data');

export const DEFAULT_DATA_DIR = process.env.HUM_DATA?.trim() || join(homedir(), 'Hum Data');

const README = `This folder holds your Hum wallet and your copy of the Hum blockchain.

KEEP IT. Deleting it deletes your wallet. Updating or reinstalling Hum never touches it.

- wallet.json          your keys: anyone with this file can spend your coins
- backups\\             automatic copies of your wallet and chain
- blocks.jsonl         the blockchain (other nodes can give it back to you)

If you lose this folder, you can still get your coins back with your 24-word
recovery phrase (Wallet tab > Backup & restore), as long as the blockchain still
exists somewhere: on another of your PCs, a friend's node, or a backup file.
`;

/**
 * Versions before 0.6 kept the wallet in a "data" folder inside wherever Hum was unzipped. On the first
 * start of a newer version in a different folder, look for those in the usual places (up to 3 folders
 * deep in Desktop, Downloads and Documents, OneDrive ones included) so an update can't strand a wallet.
 * Returns them newest first.
 */
export function findOldHumData(): string[] {
  const home = homedir();
  const bases = ['Desktop', 'Downloads', 'Documents', 'OneDrive/Desktop', 'OneDrive/Documents', ''].map((b) => join(home, b));
  const found = new Set<string>([LEGACY_DATA_DIR]);
  const look = (dir: string, depth: number) => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    if (names.includes('data') && existsSync(join(dir, 'src', 'server.ts')) && existsSync(join(dir, 'data', 'wallet.json'))) found.add(join(dir, 'data'));
    if (depth === 0) return;
    for (const n of names) {
      if (n.startsWith('.') || n === 'node_modules' || n === 'AppData' || n === 'data') continue;
      const p = join(dir, n);
      try { if (statSync(p).isDirectory()) look(p, depth - 1); } catch { /* unreadable */ }
    }
  };
  for (const b of bases) look(b, b === home ? 1 : 3);
  const mtime = (d: string) => { try { return statSync(join(d, 'wallet.json')).mtimeMs; } catch { return 0; } };
  return [...found].filter((d) => mtime(d) > 0).sort((a, b) => mtime(b) - mtime(a));
}

/**
 * Makes sure the data folder exists. On the first start of a new version, moves an older version's data
 * over from the program folder (by copying: the old files stay where they were, with a note).
 */
export function prepareDataDir(dir: string, log: (m: string) => void = console.log): void {
  // Only the default folder takes over an older version's data; a folder named with --data or HUM_DATA is left as it is.
  const adopt = dir === join(homedir(), 'Hum Data');
  mkdirSync(dir, { recursive: true });
  const has = (d: string) => ['wallet.json', 'wallet.json.bak'].some((f) => existsSync(join(d, f)));
  const old = adopt && !has(dir) ? findOldHumData() : [];
  if (old.length) {
    const from = old[0];
    cpSync(from, dir, {
      recursive: true,
      force: false, // never overwrite anything already in the new folder
      filter: (src) => !/[\\/](logs|daemon\.json)$/.test(src),
    });
    const same = (f: string) => {
      try { return readFileSync(join(dir, f), 'utf8') === readFileSync(join(from, f), 'utf8'); } catch { return false; }
    };
    if (!same('wallet.json') && !same('wallet.json.bak')) throw new Error(`copying your wallet to ${dir} could not be verified; nothing was changed in ${from}`);
    writeFileSync(join(from, 'MOVED - your Hum data is now in Hum Data.txt'),
      `Hum now keeps your wallet and chain in:\n  ${dir}\n\nThese files were copied there on ${new Date().toString()}.\nThey are left here untouched as an extra copy; you can delete this folder once Hum is running from the new one.\n`);
    log(`Moved your wallet and chain to ${dir} (the old copy in ${from} was left as it is)`);
    for (const other of old.slice(1)) log(`Another older Hum wallet is in ${other}: add it with Wallet -> Backup & restore -> Restore a wallet (choose its wallet.json)`);
  }
  const readme = join(dir, 'READ ME - keep this folder.txt');
  if (!existsSync(readme)) writeFileSync(readme, README.replace(/\n/g, process.platform === 'win32' ? '\r\n' : '\n'));
  mkdirSync(join(dir, 'backups'), { recursive: true });
}
