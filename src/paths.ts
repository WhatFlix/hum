// Where Groat keeps your wallet and chain.
//
// (Groat grew out of a test coin called Hum: a wallet from "Hum Data" is copied over on the first start.)
//
// Your coins must never live inside the program folder: people delete or replace that folder when they
// update, tidy their Downloads, or unzip a new version somewhere else. So everything that matters goes in
// one folder in your user folder, "Groat Data", which updates never touch:
//
//   Windows  C:\Users\<you>\Groat Data
//   Mac      /Users/<you>/Groat Data
//   Linux    /home/<you>/Groat Data
//
// (Not AppData or Documents: on Windows those can be redirected to OneDrive, which would upload your
// keys, or hidden away from you.) Set GROAT_DATA, or start with --data, to use another folder.
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_CHAIN } from './config.ts';

/** The program folder (the one with package.json). */
export const PROGRAM_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Versions before 0.6 kept their data here, inside the program folder. */
export const LEGACY_DATA_DIR = join(PROGRAM_DIR, 'data');

export const DEFAULT_DATA_DIR = TEST_CHAIN ? process.env.GROAT_TEST_DATA?.trim() || join(homedir(), 'Groat Test Data') : process.env.GROAT_DATA?.trim() || join(homedir(), 'Groat Data');

const TEST_MARK = 'THIS IS THE TEST CHAIN.txt';
/**
 * Stops before anything is read or written in a folder of the other chain. The test chain would take a real chain file
 * for a damaged one and empty it. A folder with a wallet or a chain but no mark is a real one.
 */
export function refuseOtherChain(dir: string, test = TEST_CHAIN): void {
  const marked = existsSync(join(dir, TEST_MARK));
  const used = ['wallet.json', 'wallet.json.bak', 'blocks.jsonl', 'backups', 'daemon.json'].some((f) => existsSync(join(dir, f)));
  if (test && used && !marked) throw new Error(`${dir} holds a real Groat wallet or chain, so the test chain won't touch it. Nothing was changed`);
  if (!test && marked) throw new Error(`${dir} belongs to the test chain, so the real Groat won't use it. Nothing was changed`);
  if (test && !marked) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, TEST_MARK), 'This folder belongs to the Groat test chain. The coins in it are play coins.\nYour real Groat is in another folder.\n');
  }
}

const README = `This folder holds your Groat wallet and your copy of the Groat blockchain.

KEEP IT. Deleting it deletes your wallet. Updating or reinstalling Groat never touches it.

- wallet.json          your keys: anyone with this file can spend your coins, unless you set a password on it
- backups\\             automatic copies of your wallet and chain
- blocks.jsonl         the blockchain (other nodes can give it back to you)
- seals.json           the codes of what you sealed: your 24 words can't bring these back. A wallet password locks this file too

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
  // Hum 0.6 kept everything in "Hum Data"; earlier versions in a "data" folder inside the program folder.
  const found = new Set<string>([join(home, 'Hum Data'), LEGACY_DATA_DIR]);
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

/** The wallet side of an older Hum: keys, phrase, their copies, phone sign-in and settings. Never its chain. */
const WALLET_FILES = ['wallet.json', 'wallet.json.bak', 'phone-password.txt', 'phone-sessions.json', 'settings.json'];

/**
 * Makes sure the data folder exists. On the very first start, copies the wallet over from Hum (Groat's
 * earlier name) if there is one: same keys and recovery phrase. Hum's chain is not copied: Groat started
 * a fresh chain with nothing carried over. The old files stay where they were, with a note.
 */
export function prepareDataDir(dir: string, log: (m: string) => void = console.log): void {
  // Only the default folder takes over an older wallet; a folder named with --data or GROAT_DATA is left as it is.
  refuseOtherChain(dir);
  const adopt = dir === join(homedir(), 'Groat Data');
  mkdirSync(dir, { recursive: true });
  const has = (d: string) => ['wallet.json', 'wallet.json.bak'].some((f) => existsSync(join(d, f)));
  const old = adopt && !has(dir) ? findOldHumData() : [];
  if (old.length) {
    const from = old[0];
    for (const f of WALLET_FILES) if (existsSync(join(from, f))) cpSync(join(from, f), join(dir, f), { force: false });
    const copies = join(from, 'backups');
    if (existsSync(copies)) cpSync(copies, join(dir, 'backups'), { recursive: true, force: false, filter: (src) => !/blocks-copy/.test(src) });
    const same = (f: string) => {
      try { return readFileSync(join(dir, f), 'utf8') === readFileSync(join(from, f), 'utf8'); } catch { return false; }
    };
    if (!same('wallet.json') && !same('wallet.json.bak')) throw new Error(`copying your wallet to ${dir} could not be verified; nothing was changed in ${from}`);
    writeFileSync(join(from, 'MOVED - your wallet is now in Groat Data.txt'),
      `Hum is now called Groat. Your wallet (same keys, same recovery phrase) was copied to:\n  ${dir}\non ${new Date().toString()}.\n\nGroat started a fresh chain with nothing carried over, so the Hum chain in this folder is only an\narchive now. Everything here is left as it was.\n`);
    log(`Copied your wallet from Hum to ${dir} (same keys and recovery phrase; the old Hum folder was left as it is)`);
    for (const other of old.slice(1)) log(`Another older Hum wallet is in ${other}: add it with Wallet -> Backup & restore -> Restore a wallet (choose its wallet.json)`);
  }
  const readme = join(dir, 'READ ME - keep this folder.txt');
  const native = (s: string) => s.replace(/\n/g, process.platform === 'win32' ? '\r\n' : '\n');
  if (!existsSync(readme)) writeFileSync(readme, native(README));
  else try {
    // Written before there were seals: add to it, in case the owner has put notes of their own in it.
    if (!readFileSync(readme, 'utf8').includes('seals.json')) appendFileSync(readme, native("\nAlso in this folder: seals.json, the codes of what you sealed. Your 24 words can't bring these back. A wallet password locks this file too.\n"));
  } catch { /* only a note */ }
  mkdirSync(join(dir, 'backups'), { recursive: true });
}
