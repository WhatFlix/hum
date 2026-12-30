// Making and signing a Groat release. Three keys are kept in three places; two of them must sign (see release.ts).
//
//   npm run release -- new-key <file>          make a signing key, on a computer that stays offline
//   npm run release -- new-list                after putting the public keys in src/release.ts: write them down as a list
//   npm run release -- new-list --start-again  after two keys are lost: begin with three new keys, on list 1
//   npm run release -- build                   build the zips and the RELEASE file from the last commit
//   npm run release -- compare <folder>        on another computer: build it all again, and compare
//   npm run release -- sign <folder> <key>     on the offline computer: see what it is, then sign it (or a list of keys, keys/KEYS.2)
//   npm run release -- verify <folder>         before publishing: is everything there, and signed by two?
//   npm run release -- libraries               after changing a library: write libraries.sha256 again
//
// The steps in plain words are in README.md, "Making a release". Signing needs no libraries: Node.js and this folder are enough.
import { execFileSync, execSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomInt, scryptSync, sign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { COIN_NAME } from './config.ts';
import { commitOf, committedFiles, libraryFiles, LIBRARY_LIST, listMatchesLock, makeLibraryList, readList, sameAsCommit, writeList } from './files.ts';
import { checkZip, formatKeyList, formatRelease, KEY_LIST, KEY_NAMES, NEEDED, nextKeys, parseKeyList, parseRelease, RELEASE_KEYS, sha256, signers, spoken, usableKeys, NO_KEYS, ZIPS, type Release } from './release.ts';
import { readZip, writeZip, type Entry } from './zip.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// ---- keys ----

interface KeyFile { format: 'groat-release-key-1'; name: string; public: string; salt: string; iv: string; tag: string; data: string }
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
export const MIN_PASSPHRASE = 16;
/** Folders that programs copy to the internet: the ones Groat knows by name. */
const SYNCED = /onedrive|dropbox|google ?drive|^my drive$|^shared drives$|icloud|mobile documents|cloudstorage|^box( sync)?$|nextcloud|owncloud|pcloud|^mega(sync)?$|proton ?drive|syncthing|^sync$|yandex|creative cloud files|seafile|koofr|tresorit/i;

/** Why a signing key mustn't be saved here, or null. */
export function badKeyPlace(file: string): string | null {
  const real = (p: string): string => { try { return realpathSync.native(p); } catch { const up = dirname(p); return up === p ? p : join(real(up), basename(p)); } }; // sees through links
  const at = real(resolve(file));
  const inside = (dir: string) => (at + sep).toLowerCase().startsWith(real(dir).toLowerCase() + sep);
  if (inside(root)) return `it's inside the ${COIN_NAME} program folder, which gets published and passed on`;
  if (inside(join(homedir(), 'Groat Data'))) return 'Groat Data gets backed up and copied';
  for (let d = dirname(at); ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return "it's inside a folder that git publishes";
    if (SYNCED.test(basename(d))) return 'that folder is copied to the internet';
    if (dirname(d) === d) return null;
  }
}

/** The key file that's already in this folder, or null: one stick, one key. */
export function keyBeside(file: string): string | null {
  let names: string[] = [];
  try { names = readdirSync(dirname(resolve(file))); } catch { /* no such folder */ }
  return names.find((n) => { const p = join(dirname(resolve(file)), n); try { return statSync(p).isFile() && statSync(p).size < 5_000 && readFileSync(p, 'utf8').includes('"groat-release-key-1"'); } catch { return false; } }) ?? null;
}

/** A passphrase nobody can guess (99 bits), without letters and digits that look alike. */
export const madeUp = () => Array.from({ length: 5 }, () => Array.from({ length: 4 }, () => 'abcdefghjkmnpqrstuvwxyz23456789'[randomInt(31)]).join('')).join('-');

export function makeKeyFile(name: string, passphrase: string): KeyFile {
  if (!KEY_NAMES.includes(name)) throw new Error(`the key's name must be one of: ${KEY_NAMES.join(', ')}`);
  if (passphrase.length < MIN_PASSPHRASE) throw new Error(`use at least ${MIN_PASSPHRASE} characters: four or five words that don't belong together`);
  if (new Set(passphrase.toLowerCase()).size < 8 || /passw|groat|qwert|abcde|12345/i.test(passphrase)) throw new Error("that passphrase is too easy to guess: use four or five words that don't belong together");
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const salt = randomBytes(16), iv = randomBytes(12), pub = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const c = createCipheriv('aes-256-gcm', scryptSync(passphrase.normalize('NFKC'), salt, 32, SCRYPT), iv).setAAD(Buffer.from(`${name} ${pub}`));
  const data = Buffer.concat([c.update(privateKey.export({ format: 'der', type: 'pkcs8' })), c.final()]);
  return { format: 'groat-release-key-1', name, public: pub, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export function openKeyFile(text: string, passphrase: string): { name: string; public: string; key: KeyObject } {
  let f: KeyFile;
  try { f = JSON.parse(text); } catch { throw new Error("that isn't a signing key"); }
  if (f?.format !== 'groat-release-key-1' || !KEY_NAMES.includes(f.name)) throw new Error("that isn't a signing key");
  let key: KeyObject;
  try {
    const d = createDecipheriv('aes-256-gcm', scryptSync(passphrase.normalize('NFKC'), Buffer.from(f.salt, 'base64'), 32, SCRYPT), Buffer.from(f.iv, 'base64'), { authTagLength: 16 })
      .setAAD(Buffer.from(`${f.name} ${f.public}`)).setAuthTag(Buffer.from(f.tag, 'base64'));
    key = createPrivateKey({ key: Buffer.concat([d.update(Buffer.from(f.data, 'base64')), d.final()]), format: 'der', type: 'pkcs8' });
  } catch { throw new Error('wrong passphrase, or the key file is damaged'); }
  if (createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64') !== f.public) throw new Error('the key file is damaged');
  return { name: f.name, public: f.public, key };
}

// ---- lists of keys ----

const LOST = 'Are two of the old keys lost? Then nothing can be signed with them any more: see "If two keys are gone" in README.md';

/**
 * Every list of keys after the first, with its signatures, as they go on each release. They're kept in keys/, beside src.
 * Throws unless they lead, one signed step at a time, from the first list to the keys in src/release.ts.
 */
export function keyLists(dir = join(root, 'keys'), pinned = RELEASE_KEYS, last = KEY_LIST): Entry[] {
  if (!usableKeys(pinned).length) return [];
  const out: Entry[] = [], get = (name: string) => { try { return readFileSync(join(dir, name)); } catch { throw new Error(`keys/${name} is missing: see "Replacing a key" in README.md`); } };
  let keys = parseKeyList(get('KEYS.1')).keys;
  for (let n = 2; n <= last; n++) {
    const data = get(`KEYS.${n}`), sigs = KEY_NAMES.map((k) => `KEYS.${n}.${k}.sig`).filter((f) => existsSync(join(dir, f))).map((name) => ({ name, data: get(name) }));
    try { keys = nextKeys(data, sigs.map((s) => s.data), keys, n); } catch (e) { throw new Error(`keys/KEYS.${n}: ${(e as Error).message}. ${LOST}`); }
    out.push({ name: `KEYS.${n}`, data }, ...sigs);
  }
  if (!formatKeyList(last, pinned).equals(get(`KEYS.${last}`))) throw new Error(`the keys in src/release.ts aren't the ones in keys/KEYS.${last}. Replaced one? Raise KEY_LIST by one, and run: npm run release -- new-list`);
  return out;
}

// ---- building ----

export interface BuildOptions {
  root?: string;
  /** A fresh node_modules folder to use, instead of downloading one. */
  libraries?: string;
  /** A folder with SHASUMS256.txt and node.exe from nodejs.org, instead of downloading them. */
  nodeFiles?: string;
}

/** The libraries as npm serves them now. npm itself checks each against package-lock.json; none of their scripts run. */
function freshLibraries(lock: Buffer, about: Buffer): Entry[] {
  const dir = mkdtempSync(join(tmpdir(), 'groat-libraries-'));
  try {
    writeFileSync(join(dir, 'package.json'), about);
    writeFileSync(join(dir, 'package-lock.json'), lock);
    execSync('npm ci --ignore-scripts --no-audit --no-fund', { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] });
    return libraryFiles(join(dir, 'node_modules'));
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
}

async function nodeDownloads(from?: string) {
  const get = async (path: string, local: string) => {
    if (from) return readFileSync(join(from, local));
    const res = await fetch(`https://nodejs.org/dist/${process.version}/${path}`, { signal: AbortSignal.timeout(20 * 60_000) });
    if (!res.ok) throw new Error(`nodejs.org answered with an error (${res.status}) for ${path}`);
    return Buffer.from(await res.arrayBuffer());
  };
  const list = (await get('SHASUMS256.txt', 'SHASUMS256.txt')).toString('utf8').split(/\r?\n/);
  const hashOf = (name: string) => {
    const line = list.find((l) => l.slice(64) === `  ${name}` && /^[0-9a-f]{64}/.test(l));
    if (!line) throw new Error(`nodejs.org's list has no ${name}`);
    return line.slice(0, 64);
  };
  const exe = await get('win-x64/node.exe', 'node.exe');
  if (sha256(exe) !== hashOf('win-x64/node.exe')) throw new Error("node.exe doesn't match nodejs.org's list");
  return { exe, x64: hashOf(`node-${process.version}-linux-x64.tar.xz`), arm64: hashOf(`node-${process.version}-linux-arm64.tar.xz`) };
}

/** Builds both zips and the RELEASE file from the last commit. Same commit and same Node.js: same result, on any computer. */
export async function build(o: BuildOptions = {}) {
  const { packageEntries, runtimeEntries } = await import('./share.ts');
  const from = o.root ?? root;
  if (!existsSync(join(from, '.git'))) throw new Error('releases are built from a copy made with git');
  if (!sameAsCommit(from)) throw new Error('some files were changed since the last commit: commit them, or undo the changes, first');
  const program = committedFiles(from), get = (name: string) => program.find((f) => f.name === name)?.data;
  const about = JSON.parse(get('package.json')!.toString('utf8')), lock = get('package-lock.json')!, list = get(LIBRARY_LIST);
  if (!Number.isSafeInteger(about.release) || about.release < 1) throw new Error('package.json needs a "release" number');
  if (!list || !listMatchesLock(list, lock)) throw new Error('the list of libraries is out of date: run npm run release -- libraries, and commit libraries.sha256');
  const libraries = o.libraries ? libraryFiles(o.libraries) : freshLibraries(lock, get('package.json')!);
  const want = readList(list), have = readList(writeList(libraries));
  const wrong = [...new Set([...want.keys(), ...have.keys()])].filter((n) => want.get(n) !== have.get(n));
  if (wrong.length) throw new Error(`these library files aren't the ones in libraries.sha256: ${wrong.slice(0, 5).join(', ')}${wrong.length > 5 ? ` and ${wrong.length - 5} more` : ''}`);
  const node = await nodeDownloads(o.nodeFiles);
  const seeds = JSON.parse(execFileSync('git', ['-C', from, 'show', 'HEAD:seeds.json'], { windowsHide: true }).toString());
  const files = [...program, ...libraries];
  const zips = {
    'Groat.zip': await writeZip(packageEntries(files, seeds), COIN_NAME),
    'Groat-Windows.zip': await writeZip(packageEntries([...files, ...runtimeEntries(node.exe, get('licenses/node.txt')!, process.version)], seeds), COIN_NAME),
  };
  const file = (z: (typeof ZIPS)[number]) => ({ size: zips[z].length, sha256: sha256(zips[z]) });
  const release: Release = {
    number: about.release, version: about.version, commit: commitOf(from),
    zips: { 'Groat.zip': file('Groat.zip'), 'Groat-Windows.zip': file('Groat-Windows.zip') },
    node: { version: process.versions.node, x64: node.x64, arm64: node.arm64 },
  };
  return { release, bytes: formatRelease(release), zips };
}

/** Whether two zips hold exactly the same files. Two kinds of computer can squeeze the same files a little differently. */
async function sameFiles(a: Buffer, b: Buffer): Promise<string[]> {
  const list = async (z: Buffer) => new Map((await readZip(z, COIN_NAME)).map((e) => [e.name, `${sha256(e.data)} ${!!e.exec}`]));
  const x = await list(a), y = await list(b);
  return [...new Set([...x.keys(), ...y.keys()])].filter((n) => x.get(n) !== y.get(n));
}

/** Builds the release again from this copy's own source. Returns what differs from the one in `folder`: nothing, if it's right. */
export async function compare(folder: string, o: BuildOptions = {}): Promise<{ bytes: Buffer; release: Release; differences: string[] }> {
  const bytes = readFileSync(join(folder, 'RELEASE')), theirs = parseRelease(bytes);
  if (commitOf(o.root ?? root) !== theirs.commit) throw new Error(`this copy holds other source than the release was built from. First run: git fetch   and then: git checkout ${theirs.commit}`);
  if (process.versions.node !== theirs.node.version) throw new Error(`the release was built with Node.js ${theirs.node.version}, and this is ${process.versions.node}. Install that version from nodejs.org, and run this again`);
  const mine = await build(o), differences: string[] = [];
  for (const k of ['number', 'version'] as const) if (mine.release[k] !== theirs[k]) differences.push(`the ${k}: yours is ${mine.release[k]}, theirs ${theirs[k]}`);
  for (const k of ['x64', 'arm64'] as const) if (mine.release.node[k] !== theirs.node[k]) differences.push(`the fingerprint of Node.js for servers (${k})`);
  for (const z of ZIPS) {
    if (mine.release.zips[z].sha256 === theirs.zips[z].sha256 && mine.release.zips[z].size === theirs.zips[z].size) continue;
    try {
      if (!existsSync(join(folder, z))) throw new Error('put their zip beside the RELEASE file to see which files differ');
      const zip = readFileSync(join(folder, z));
      checkZip(zip, theirs.zips[z]);
      differences.push(...(await sameFiles(mine.zips[z], zip)).map((n) => `${n} in ${z}`));
    } catch (e) { differences.push(`${z}: ${(e as Error).message}`); }
  }
  return { bytes, release: theirs, differences };
}

export function describe(r: Release): string {
  const line = (a: string, b: string) => `  ${a.padEnd(22)}${b}`;
  return ['', line('Version', r.version), line('Release number', String(r.number)), line('Built from', r.commit),
    ...ZIPS.flatMap((z) => [line(z, `${r.zips[z].size.toLocaleString('en-GB')} bytes`), `    ${spoken(r.zips[z].sha256)}`]),
    line('Node.js for servers', r.node.version), `    x64    ${spoken(r.node.x64)}`, `    arm64  ${spoken(r.node.arm64)}`, ''].join('\n');
}
/** The first 16 letters and digits of the RELEASE file's own fingerprint: what a signer types from the other screen. */
export const checkCode = (bytes: Buffer) => spoken(sha256(bytes)).slice(0, 19);

// ---- the commands ----

/** Questions at the keyboard. Passphrases aren't shown. */
function keyboard() {
  let hide = false;
  const output = new Writable({ write(chunk, _enc, done) { if (!hide) process.stdout.write(chunk); done(); } });
  const rl = createInterface({ input: process.stdin, output, terminal: !!process.stdin.isTTY });
  const lines = rl[Symbol.asyncIterator]();
  return {
    async ask(question: string, secret = false): Promise<string> {
      process.stdout.write(question);
      hide = secret;
      const { value, done } = await lines.next();
      hide = false;
      if (secret) process.stdout.write('\n');
      if (done) throw new Error('stopped');
      return secret ? value : value.trim();
    },
    close: () => rl.close(),
  };
}

const releaseFolder = (p: string | undefined) => {
  if (!p) throw new Error('say which folder the release is in');
  const at = resolve(p);
  return statSync(at).isDirectory() ? at : dirname(at);
};

async function newKey(path: string | undefined) {
  if (!path) throw new Error('say where to save it, for example on a USB stick:  npm run release -- new-key E:\\groat-key.json');
  const file = resolve(path), why = badKeyPlace(file);
  if (why) throw new Error(`don't keep the key there: ${why}`);
  if (existsSync(file)) throw new Error(`${file} already exists, and a key is never written over`);
  const other = keyBeside(file);
  if (other) throw new Error(`there is already a signing key here (${other}). Use another USB stick: whoever finds this one must not have two`);
  const kb = keyboard();
  try {
    console.log(`\nMake each key on a computer that is NOT connected to the internet and never mines Groat: an old laptop is ideal. One key per USB stick.\nIt will be saved in ${dirname(file)}. Does any program copy that folder to the internet? Then stop now (Ctrl+C): Groat only knows the common ones.\n`);
    const name = (await kb.ask(`Which key is this? a = the first USB stick, b = the second one, r = the spare for the sealed envelope: `)).toLowerCase();
    if (!KEY_NAMES.includes(name)) throw new Error('that has to be a, b or r');
    const typed = await kb.ask(`Choose a passphrase (at least ${MIN_PASSPHRASE} characters; four or five words that don't belong together), or just press Enter to get one: `, true), pass = typed || madeUp();
    if (!typed) console.log(`\nYour passphrase, to write on paper now:   ${pass}\n`);
    if (await kb.ask('The same again: ', true) !== pass) throw new Error('those were not the same');
    const key = makeKeyFile(name, pass);
    writeFileSync(file, JSON.stringify(key, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    openKeyFile(readFileSync(file, 'utf8'), pass);
    console.log(`\nSaved: ${file}\nNever send this file to anyone or copy it to another computer. Write the passphrase on paper, and keep the paper away from the key.
\nThis part is public. It goes in RELEASE_KEYS in src/release.ts, just like this:\n
  { name: '${name}', key: '${key.public}' },

When all three are there: npm run release -- new-list\n`);
  } finally { kb.close(); }
}

/** Two keys are lost, so no list can follow the ones there are. Puts those away and begins at list 1, with the new keys in src/release.ts. */
async function startAgain() {
  const dir = join(root, 'keys'), code = join(root, 'src', 'release.ts');
  formatKeyList(1, RELEASE_KEYS); // refuses unless all three are there, and different
  const lists = existsSync(dir) ? readdirSync(dir).map((f) => Number(/^KEYS\.([1-9]\d{0,8})$/.exec(f)?.[1] ?? 0)).filter(Boolean).sort((a, b) => a - b) : [];
  if (!lists.length) throw new Error('there is no list of keys yet, so there is nothing to start again. Run: npm run release -- new-list');
  // The newest list may be one that could never be signed. The one before it counts just as much.
  for (const n of lists) {
    const old = parseKeyList(readFileSync(join(dir, `KEYS.${n}`))).keys, still = RELEASE_KEYS.filter((k) => old.some((o) => o.key === k.key)).length;
    if (still === KEY_NAMES.length && lists.length === 1) throw new Error('the keys in src/release.ts are still the old ones. First make three new keys, and put their public lines there');
    if (still >= NEEDED && still < KEY_NAMES.length) throw new Error(`you still have ${still} of the keys on keys/KEYS.${n}, and that's enough: see "Replacing a key" in README.md. Every Groat then follows by itself`);
  }
  console.log(`\nThis begins again with the three keys that are in src/release.ts now. Do it only if two of the old keys are really lost.\n
What it means:
  - No ${COIN_NAME} that's out there can follow. Each one will say, in red, that the next release is NOT a real ${COIN_NAME}. Phone everyone before you publish it.
  - Everyone has to install the next version by hand, on a call, as the first time. Their coins, words and settings stay.
  - On each server, the new keys have to be put in /etc/groat/release-keys by hand.
  - Whoever may have found the old keys can still sign for every ${COIN_NAME} that isn't replaced yet.\n`);
  const kb = keyboard();
  try { if (await kb.ask('Type START AGAIN to go on: ') !== 'START AGAIN') throw new Error('nothing was changed'); } finally { kb.close(); }
  let to = join(root, 'keys-lost');
  for (let n = 2; existsSync(to); n++) to = join(root, `keys-lost-${n}`);
  const text = readFileSync(code, 'utf8'), next = text.replace(/^(export const KEY_LIST = )\d+;/m, '$11;');
  if (!/^export const KEY_LIST = 1;/m.test(next)) throw new Error('KEY_LIST is missing in src/release.ts');
  if (next !== text) writeFileSync(code, next);
  renameSync(dir, to); // last: cut off before this, it can simply be run again
  console.log(`\nThe old lists are in ${basename(to)} now, and KEY_LIST in src/release.ts is 1.`);
  newList(1);
}

function newList(number = KEY_LIST) {
  const bytes = formatKeyList(number, RELEASE_KEYS), dir = join(root, 'keys'), file = join(dir, `KEYS.${number}`); // refuses unless all three are there, and different
  if (existsSync(file) && !readFileSync(file).equals(bytes)) throw new Error(`keys/KEYS.${number} holds other keys, and a list is never changed. Replaced one key? Raise KEY_LIST in src/release.ts by one, and run this again. ${LOST}`);
  if (number > 1 && !existsSync(join(dir, `KEYS.${number - 1}`))) throw new Error(`keys/KEYS.${number - 1}, the list before this one, is missing`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, bytes);
  console.log(`\nWrote keys/KEYS.${number}. In server/setup.sh, this is the whole PINNED_KEYS part:\n
PINNED_KEYS='list ${number}\n${RELEASE_KEYS.map((k) => `${k.name} ${k.key}`).join('\n')}'\n`);
  if (number > 1) console.log(`  CHECK CODE            ${checkCode(bytes)}\n\nNow sign keys/KEYS.${number} on your offline computer with two keys from the list BEFORE it, for example:\n  npm run release -- sign keys/KEYS.${number} E:\\groat-key.json\n${LOST}.`);
  console.log('Then commit the keys folder. It holds nothing secret.');
}

/** Signs a release, or a new list of keys. */
async function signFile(target: string | undefined, keyPath: string | undefined) {
  const n = Number(/^KEYS\.([1-9]\d{0,8})$/.exec(basename(target ?? ''))?.[1] ?? 0), folder = releaseFolder(target), name = n ? `KEYS.${n}` : 'RELEASE';
  if (!keyPath) throw new Error('say which key to sign with:  npm run release -- sign <folder> <key file>');
  const keyText = readFileSync(resolve(keyPath), 'utf8'), bytes = readFileSync(join(folder, name));
  let number: number, may: readonly { key: string }[];
  if (n) {
    const next = parseKeyList(bytes);
    may = parseKeyList(readFileSync(join(folder, `KEYS.${n - 1}`))).keys; // the ones that may hand over
    number = next.list;
    console.log(`\nYou are about to sign a NEW LIST OF SIGNING KEYS, number ${number}. From then on, these keys decide what is a genuine Groat:\n`);
    for (const k of next.keys) console.log(`  ${k.name}  ${k.key}  ${may.some((o) => o.key === k.key) ? '(as before)' : '<- NEW'}`);
  } else {
    const release = parseRelease(bytes);
    may = usableKeys().length ? RELEASE_KEYS : [];
    number = release.number;
    console.log(`\nYou are about to sign this as a genuine Groat release:\n${describe(release)}`);
    for (const z of ZIPS) {
      if (!existsSync(join(folder, z))) { console.log(`  ${z} isn't here, so only its fingerprint above can be checked.`); continue; }
      checkZip(readFileSync(join(folder, z)), release.zips[z]);
      console.log(`  ${z} here is that very file.`);
    }
  }
  const kb = keyboard();
  try {
    console.log(`\nLook at the screen where you ran ${n ? '"new-list"' : '"compare" (or "build")'}. Never take these from a message.`);
    if (await kb.ask(`Type the ${n ? 'list' : 'release'} number from that screen: `) !== String(number)) throw new Error("that isn't the number in this file. Nothing was signed");
    const code = (await kb.ask('Type the check code from that screen: ')).toUpperCase().replace(/[^0-9A-F]/g, '');
    if (code !== checkCode(bytes).replace(/ /g, '')) throw new Error("this isn't the file you made or compared. Nothing was signed. Don't try again until you know why: something may have changed it on the way");
    const { name: by, public: pub, key } = openKeyFile(keyText, await kb.ask('Passphrase: ', true));
    if (may.length && !may.some((k) => k.key === pub)) throw new Error(n ? "this key isn't on the list before this one, so it can't hand over" : "Groat doesn't know this key, so signing with it does nothing");
    const file = join(folder, `${name}.${by}.sig`);
    writeFileSync(file, sign(null, bytes, key));
    console.log(`\nSigned: ${file}\nIt takes two different keys. Take this USB stick out before you put the other one in, and put it back where it lives.`);
  } finally { kb.close(); }
}

function verifyFolder(folderArg: string | undefined) {
  const folder = releaseFolder(folderArg);
  if (!usableKeys().length) throw new Error(`${NO_KEYS}. Put at least two public keys in src/release.ts first`);
  const bytes = readFileSync(join(folder, 'RELEASE')), release = parseRelease(bytes);
  console.log(describe(release));
  for (const z of ZIPS) { checkZip(readFileSync(join(folder, z)), release.zips[z]); console.log(`  ${z}: right`); }
  const by = signers(bytes, KEY_NAMES.map((k) => join(folder, `RELEASE.${k}.sig`)).filter(existsSync).map((f) => readFileSync(f)));
  console.log(`  Signed by: ${by.join(', ') || 'nobody'}`);
  if (by.length < NEEDED) throw new Error(`it needs ${NEEDED} different signatures. Don't publish it yet`);
  for (const f of keyLists()) if (!existsSync(join(folder, f.name)) || !readFileSync(join(folder, f.name)).equals(f.data)) throw new Error(`${f.name} from the keys folder has to be in there too, for Groats that only know older keys`);
  console.log(`\nReady to publish. Add every file in this folder to the release while it is still a draft, and name it v${release.version}. Then publish it.
Is this the first version with new signing keys, to be installed by hand? Publish it BEFORE anyone installs it: until then, their Groat finds a release it can't check, and warns about it.`);
}

async function main() {
  const { values: v, positionals: [cmd, a, b] } = parseArgs({ allowPositionals: true, options: { 'start-again': { type: 'boolean' }, out: { type: 'string' }, libraries: { type: 'string' }, 'node-files': { type: 'string' } } });
  const o: BuildOptions = { libraries: v.libraries, nodeFiles: v['node-files'] };
  switch (cmd) {
    case 'new-key': return newKey(a);
    case 'new-list': return v['start-again'] ? startAgain() : newList();
    case 'sign': return signFile(a, b);
    case 'verify': return verifyFolder(a);
    case 'libraries': {
      const lock = readFileSync(join(root, 'package-lock.json'));
      const files = v.libraries ? libraryFiles(v.libraries) : freshLibraries(lock, readFileSync(join(root, 'package.json')));
      writeFileSync(join(root, LIBRARY_LIST), makeLibraryList(files, lock));
      return console.log(`Wrote ${LIBRARY_LIST}: ${files.length} files. Look at what changed (git diff) before you commit it.`);
    }
    case 'build': {
      console.log('Building. This downloads the libraries and Node.js again, and takes a few minutes.');
      const lists = keyLists(), r = await build(o), folder = resolve(v.out ?? join(homedir(), 'Groat releases', `${r.release.number}-${r.release.version}`));
      if (existsSync(join(folder, 'RELEASE')) && !readFileSync(join(folder, 'RELEASE')).equals(r.bytes)) throw new Error(`${folder} already holds another release: move it away first`);
      mkdirSync(folder, { recursive: true });
      for (const z of ZIPS) writeFileSync(join(folder, z), r.zips[z]);
      writeFileSync(join(folder, 'RELEASE'), r.bytes);
      for (const f of lists) writeFileSync(join(folder, f.name), f.data);
      return console.log(`${describe(r.release)}\n  CHECK CODE            ${checkCode(r.bytes)}\n\nSaved in ${folder}\nNow compare it on another computer, one that didn't build it, and then sign it with two of the three keys.`);
    }
    case 'compare': {
      const folder = releaseFolder(a);
      console.log('Building the same release from your own copy of the source. This takes a few minutes.');
      const r = await compare(folder, o);
      console.log(describe(r.release));
      if (r.differences.length) throw new Error(`DO NOT SIGN. It isn't what you get from the source:\n  - ${r.differences.slice(0, 20).join('\n  - ')}\nOne of the two computers may have a virus: find out which before you go on`);
      return console.log(`  THE SAME. This is what the source makes.\n  CHECK CODE            ${checkCode(r.bytes)}\n\nTake the folder to your offline computer and sign it there. You'll type this check code.`);
    }
    default: console.log('usage: npm run release -- new-key <file> | new-list [--start-again] | build | compare <folder> | sign <folder or keys/KEYS.n> <key file> | verify <folder> | libraries');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch((e) => { console.error(`\n${e?.message ?? e}.`); process.exit(1); });
}
