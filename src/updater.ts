// "Update Groat" on the PC dashboard. This Groat, which you already trust, fetches a new version itself and checks it
// before a single file is unpacked: signed with two different keys, a higher number, the exact size and fingerprint,
// and three days old by this PC's own record. It never installs anything by itself, and nothing here can be skipped.
import { chmodSync, cpSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { POCKET_HOME } from './config.ts';
import { readJsonSafe, writeFileAtomic } from './safefile.ts';
import { checkNumber, checkZip, KEY_LIST, KEY_NAMES, NEEDED, nextKeys, NO_KEYS, RELEASE_KEYS, sha256, signers, spoken, usableKeys, verifyRelease, WAIT_MS, ZIPS, type Release, type ReleaseKey } from './release.ts';
import { describeCopy, leftBehind, onlyPins, readCurrent, runs, sameFolder, tidyVersions, versionsDir, writeCurrent, type Copy, type Current } from './versions.ts';
import { readZip, type Entry } from './zip.ts';

const HOME = 'https://github.com/WhatFlix/hum/releases';
/** Every release on that page, test versions too, with GitHub's own fingerprint of each file in it. */
const HOME_LIST = 'https://api.github.com/repos/WhatFlix/hum/releases';
/** The list is read a few releases at a time, so that nobody can make a part too big to read by writing long texts in it. */
const PAGE = 10, MAX_PAGES = 20;
/** How many releases that a PC hasn't checked yet it checks in one look. */
const MAX_CHECKS = 20;
/** The phone wallet's home counts as changed if it's still so this much later: the owner may just be putting a new one there. */
const HOME_WAIT = 30 * 60_000;
/** No second change of version while one is under way. If it never came, it may be tried again after this long. */
const CHANGE_WAIT = 5 * 60_000;
const FOLDER = 'Groat';
/** All that belongs on a signed release. */
const BELONGS = /^(Groat\.zip|Groat-Windows\.zip|(RELEASE|KEYS\.\d+)(\.[abr]\.sig)?)$/;

/** What this PC wrote down about releases (Groat Data/updates.json). */
interface Record_ {
  /** Every release seen on the page, whoever put it there: a fingerprint of its files, and whether you've said you know about it. */
  pages: Page[];
  /** The name of the newest one. */
  latest?: string;
  /** Whether the full list was ever read. Older releases on the first one are no news. */
  listed?: boolean;
  /** The full list can't be read: looks in a row, and whether that's odd by itself or may just be a fault that passes. */
  unread?: { looks: number; odd: boolean; at: number; known: boolean };
  /** The newest signed release: when this PC first saw exactly this one. */
  first?: { number: number; version: string; hash: string; at: number };
  /** The highest release ever installed here. */
  highest?: { number: number; hash: string };
  checked?: number;
  /** Files at the phone wallet's home that aren't this Groat's own (see checkHome): when that was first and last so. */
  home?: { number: number; at: number; last: number };
}
/**
 * `changed`: other files appeared under a name that was there before. `extra`: files on a signed release that nobody signed.
 * `unchecked`: a fault got in the way, so whether it's signed isn't known yet. `assumed`: no news because of its name alone, so
 * with keys it's still checked once. `wrong`: what that found.
 */
interface Page { tag: string; mark: string; at: number; known: boolean; changed: boolean; extra?: string; unchecked?: boolean; assumed?: boolean; wrong?: string }
interface Listed { tag: string; mark: string; digests: Record<string, string> }
type Found = { state: 'none' } | { state: 'bad'; why: string; red?: boolean; unsigned?: boolean; signed?: boolean; odd?: boolean } | { state: 'current'; release: Release } | { state: 'new'; release: Release; hash: string; tag: string; newKeys: boolean };
/** Something on the way failed, and may work next time. It says nothing about the release. */
class Unreachable extends Error {}
/** The page, or what's on it, can't be what the owner made. */
class Odd extends Error {}

export interface UpdaterOptions {
  data: string;
  own?: Copy;
  keys?: readonly ReleaseKey[];
  /** The number of that list of keys. */
  keyList?: number;
  base?: string;
  now?: () => number;
  platform?: string;
  /** Starts the unpacked copy in place of this one. Null if Groat doesn't run in the background, so nothing could. */
  start?: () => ((folder: string) => void) | null;
  /** The files that belong at the phone wallet's permanent home, as this Groat has them. */
  site?: () => Map<string, Buffer>;
  log?: (text: string) => void;
}

const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
/** The only kind of name Groat's releases have. */
const isTag = (t: string) => /^v?\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(t);
/** Any other name, made safe to show and to log. */
const plain = (t: string) => t.replace(/[^\x21-\x7e]/g, '?').slice(0, 100);
const parts = (v: string) => v.replace(/^v/, '').split('.').map(Number);
const older = (a: string, b: string) => { const x = parts(a), y = parts(b), i = x.findIndex((n, j) => n !== y[j]); return i >= 0 && x[i] < y[i]; };
const isHash = (h: unknown): h is string => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h);

export class Updater {
  private o: Required<UpdaterOptions>;
  /** What the last look said about the newest release, and which one that was. */
  private found: (Found & { tag: string | null }) | null = null;
  private problem = '';
  private busy: Promise<unknown> | null = null;
  private step = '';
  private told = '';
  private timer?: NodeJS.Timeout;
  private watching = false;
  private changing: number | null = null; // when a change to another copy began

  constructor(o: UpdaterOptions) {
    this.o = { own: describeCopy(), keys: RELEASE_KEYS, keyList: KEY_LIST, base: process.env.GROAT_RELEASES || HOME, now: Date.now, platform: process.platform, start: () => null, site: () => new Map(), log: console.log, ...o };
    const u = new URL(this.o.base);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && u.hostname === '127.0.0.1')) throw new Error('releases only come over https');
    this.adopt();
  }

  // ---- this PC's own record ----

  private get file() { return join(this.o.data, 'updates.json'); }
  private get set() { return usableKeys(this.o.keys).length > 0; }
  /** The one name that the release of this version has. Any other spelling of it is somebody else's. */
  private get ownTag() { return `v${this.o.own.version}`; }
  private read(): Record_ {
    const v: any = readJsonSafe<any>(this.file, {}).value ?? {};
    const r: Record_ = { pages: [] };
    for (const p of Array.isArray(v.pages) ? v.pages : []) if (typeof p?.tag === 'string' && typeof p.mark === 'string' && isCount(p.at)) {
      const own = !this.set && p.known !== true && p.changed !== true && !p.extra && !p.wrong && p.tag === this.ownTag; // without keys, the one that runs here is no news
      r.pages.push({ tag: plain(p.tag), mark: p.mark, at: p.at, known: p.known === true || own, changed: p.changed === true, ...(typeof p.extra === 'string' ? { extra: plain(p.extra) } : {}),
        ...(p.unchecked === true ? { unchecked: true } : {}), ...(p.assumed === true || own ? { assumed: true } : {}), ...(typeof p.wrong === 'string' ? { wrong: p.wrong } : {}) });
    }
    if (typeof v.latest === 'string') r.latest = plain(v.latest);
    if (v.listed === true) r.listed = true;
    if (isCount(v.unread?.looks) && isCount(v.unread.at)) r.unread = { looks: v.unread.looks, odd: v.unread.odd === true, at: v.unread.at, known: v.unread.known === true };
    if (isCount(v.first?.number) && isHash(v.first.hash) && isCount(v.first.at)) r.first = { number: v.first.number, version: String(v.first.version), hash: v.first.hash, at: v.first.at };
    if (isCount(v.highest?.number) && isHash(v.highest.hash)) r.highest = { number: v.highest.number, hash: v.highest.hash };
    if (isCount(v.checked)) r.checked = v.checked;
    if (v.home?.number === this.o.own.number && isCount(v.home.at) && isCount(v.home.last)) r.home = { number: v.home.number, at: v.home.at, last: v.home.last };
    return r;
  }
  private write(r: Record_) { writeFileAtomic(this.file, JSON.stringify(r, null, 2)); }

  /** A copy installed by hand that's newer than all the others: older Start buttons should open it too. */
  private adopt() {
    const c = readCurrent(this.o.data);
    if (c && c.stage !== 'trial' && this.o.own.number > c.highest) try {
      const { folder, number, version } = c;
      writeCurrent({ ...this.o.own, highest: this.o.own.number, previous: { folder, number, version }, stage: 'new' }, this.o.data);
    } catch { /* the next start does it */ }
  }

  // ---- fetching ----

  /** One request. Whatever goes wrong on the way to the page is a fault that may pass. */
  private async ask(url: string, signal: AbortSignal): Promise<Response> {
    try { return await fetch(url, { redirect: 'manual', signal }); } catch { throw new Unreachable("couldn't reach the release page"); }
  }

  /** Fetches at most `max` bytes, following https redirects only. Null if there's no such file. */
  private async get(url: string, max: number, timeout = 60_000): Promise<Buffer | null> {
    const local = new URL(this.o.base).protocol === 'http:' ? new URL(this.o.base).origin : null;
    const signal = AbortSignal.timeout(timeout);
    for (let i = 0; i < 6; i++) {
      const u = new URL(url);
      if (u.protocol !== 'https:' && u.origin !== local) throw new Error('the release page sent this PC to an unsafe address');
      const res = await this.ask(url, signal);
      if (res.status >= 300 && res.status < 400) { url = new URL(res.headers.get('location') ?? '', url).href; await res.body?.cancel(); continue; }
      if (res.status === 404) { await res.body?.cancel(); return null; }
      if (!res.ok || !res.body) throw new Unreachable(`the release page answered with an error (${res.status})`);
      const parts: Buffer[] = [];
      let size = 0;
      try {
        for await (const part of res.body as any) { // leaving this loop early stops the download
          if ((size += part.length) > max) break;
          parts.push(Buffer.from(part));
        }
      } catch { throw new Unreachable('the connection to the release page broke off'); }
      if (size > max) throw new Odd('the download is bigger than it should be');
      return Buffer.concat(parts);
    }
    throw new Error('the release page keeps sending this PC somewhere else');
  }

  /** The name of the newest release on the page, whatever it is. Everything else is then fetched from that one release. */
  private async newestTag(): Promise<string | null> {
    const res = await this.ask(`${this.o.base}/latest`, AbortSignal.timeout(60_000));
    await res.body?.cancel();
    if (res.status === 404) return null;
    const to = res.headers.get('location');
    if (res.status < 300 || res.status > 399 || !to) throw new Unreachable(`the release page answered with an error (${res.status})`);
    // Read as it was sent: tidied up as a web address first, "tag/.." would look like the page of a project with no releases.
    const at = to.startsWith('/') ? new URL(this.o.base).origin + to : to, from = (start: string) => at.toLowerCase().startsWith(start.toLowerCase());
    if (from(this.o.base) && /^\/?$/.test(at.slice(this.o.base.length))) return null; // no releases yet
    const tag = `${this.o.base}/tag/`;
    return (from(tag) && at.slice(tag.length)) || at; // a whole address: the page has moved, which is odd too
  }

  /** Part of GitHub's list, and what each release in it holds. Null if there's no such thing. */
  private async readList(path: string): Promise<Listed[] | null> {
    const data = await this.get((this.o.base === HOME ? HOME_LIST : `${this.o.base}/list`) + path, 20_000_000);
    try {
      return data && [JSON.parse(data.toString('utf8'))].flat().map((x: any): Listed => ({
        tag: plain(String(x.tag_name)),
        mark: sha256(x.assets.map((a: any) => JSON.stringify([a.name, a.size, a.digest ?? [a.id, a.updated_at]])).sort().join('\n')),
        digests: Object.fromEntries(x.assets.map((a: any) => [a.name, String(a.digest ?? '').replace(/^sha256:/, '')])),
      }));
    } catch { throw new Unreachable("GitHub's list of releases isn't one"); }
  }

  /** Every release on the page. `trouble`: why some may be missing. */
  private async listAll(): Promise<{ all: Listed[]; trouble?: Error }> {
    const all: Listed[] = [];
    try {
      for (let page = 1; page <= MAX_PAGES; page++) {
        const some = await this.readList(`?per_page=${PAGE}&page=${page}`);
        if (!some) throw new Unreachable("GitHub's list of releases isn't there");
        all.push(...some);
        if (some.length < PAGE) return { all };
      }
      throw new Odd('there are far too many releases');
    } catch (e) { return { all, trouble: e as Error }; }
  }

  /**
   * Is this release signed, and does it hold only what was signed? First everything is fetched, and a fault on the way ends
   * it there (Unreachable): only what really arrived is judged. `red`: a signature is there, and it's wrong.
   */
  private async judge(tag: string, listed?: Listed): Promise<{ bytes: Buffer; release: Release; newKeys: boolean; clean: boolean; extra: string } | Extract<Found, { state: 'bad' }>> {
    const grab = async (name: string, max: number) => {
      const data = await this.get(`${this.o.base}/download/${tag}/${name}`, max), want = listed?.digests[name];
      // Changed between GitHub's list and now, or GitHub's own copies aren't all the same yet: that settles by itself.
      if (isHash(want) && (!data || sha256(data) !== want)) throw new Unreachable('the release page changed while Groat was looking');
      return data;
    };
    const signed = async (name: string, bytes: Buffer) => ({ bytes, by: (await Promise.all(KEY_NAMES.map(async (key) => ({ key, data: await grab(`${name}.${key}.sig`, 200) })))).filter((s) => s.data) as { key: string; data: Buffer }[] });
    const file = await grab('RELEASE', 2_000);
    if (!file) return { state: 'bad', why: 'nobody signed it', unsigned: true };
    const main = await signed('RELEASE', file), lists: Awaited<ReturnType<typeof signed>>[] = [];
    for (let next; lists.length < 50 && (next = await grab(`KEYS.${this.o.keyList + lists.length + 1}`, 1_000));) lists.push(await signed(`KEYS.${this.o.keyList + lists.length + 1}`, next));

    let keys = this.o.keys, at = main;
    try {
      // From the list of keys this Groat knows to the newest one, a step at a time.
      for (const [i, list] of lists.entries()) { at = list; keys = nextKeys(list.bytes, list.by.map((s) => s.data), keys, this.o.keyList + i + 1); }
      at = main;
      const release = verifyRelease(main.bytes, main.by.map((s) => s.data), keys), digests = listed?.digests ?? {};
      for (const z of ZIPS) if (isHash(digests[z]) && digests[z] !== release.zips[z].sha256) return { state: 'bad', why: `the ${z} beside it isn't the one that was signed`, red: true, signed: true };
      if (tag.replace(/^v/, '') !== release.version) return { state: 'bad', why: `it's called ${tag}, but what was signed in it is ${release.version}`, signed: true };
      return { bytes: main.bytes, release, newKeys: lists.length > 0, clean: ZIPS.every((z) => isHash(digests[z])), extra: plain(Object.keys(digests).filter((n) => !BELONGS.test(n)).sort().join(',')) };
    } catch (e) {
      const by = (s: { key: string; data: Buffer }) => signers(at.bytes, [s.data], keys).includes(s.key);
      return { state: 'bad', why: (e as Error).message, red: signers(at.bytes, at.by.map((s) => s.data), keys).length < NEEDED && !at.by.every(by) };
    }
  }

  // ---- looking ----

  /** Looks at the release page and writes down what it saw. */
  look(): Promise<void> {
    return this.only('Looking for a new version…', () => this.lookNow());
  }

  private async lookNow() {
    try {
      const sent = await this.newestTag(), tag = sent && plain(sent), { all, trouble } = await this.listAll();
      // Whatever happens to the list, the newest one's files are always compared.
      if (tag && isTag(sent!) && !all.some((x) => x.tag === tag)) all.push(...await this.readList(`/tags/${tag}`).catch(() => null) ?? []);
      const r = this.note(this.read(), tag, all, trouble);
      this.write(r); // first of all: what follows can fail, and a thief can make it fail
      const { set } = this;
      let found: Found | null, fault: Error | undefined;
      try {
        found = !tag ? { state: 'none' } : !isTag(sent!) ? { state: 'bad', why: `its name is ${tag}, and Groat's releases are never called that` }
          : set ? await this.check(r, tag, all) : { state: 'none' };
        if (found.state === 'bad' && found.odd) fault = new Odd(found.why);
      } catch (e) {
        fault = e as Error;
        found = this.found?.tag === tag ? this.found : null; // what an earlier look said about another release says nothing about this one
      }
      const now = this.o.now();
      if (found?.state === 'new') {
        // A changed RELEASE file starts the three days again. So does a clock that was ahead and has been put right.
        if (r.first?.hash !== found.hash || r.first.at > now) r.first = { number: found.release.number, version: found.release.version, hash: found.hash, at: now };
      }
      this.found = found && { ...found, tag };
      this.write(r);
      // Only the newest signed release knows what belongs there: an older one would take the owner's new page for a thief's.
      if (r.first && r.first.number > this.o.own.number) delete r.home;
      else if (set && found && this.o.own.number > 0) await this.checkHome(r);
      // The others that are new on the list: signed ones are the owner's, so they're no news, also if this PC missed them. If there
      // are many, those that a fault kept from being checked go first, and those that are only assumed to be known go last.
      const rank = (p: Page) => (p.known ? 0 : p.unchecked ? 2 : 1);
      if (set) for (const p of r.pages.filter((p) => (!p.known || (p.assumed && (!tag || isTag(sent!)))) && p.tag !== tag && isTag(p.tag) && all.some((x) => x.tag === p.tag)).sort((p, q) => rank(p) - rank(q)).slice(-MAX_CHECKS)) await this.check(r, p.tag, all).catch(() => {});
      this.write(r);
      if (fault) throw fault;
      this.problem = trouble ? `couldn't read the full list of releases (${trouble.message})` : '';
    } catch (e: any) {
      this.problem = String(e?.message ?? e);
      throw new Error(this.problem);
    } finally {
      this.plan();
      const { page, bad, red, next, unread, home } = this.status();
      const TELL = "If you make Groat's releases and didn't do this, tell everyone now";
      const news = [home ? "WARNING: the phone wallet's page on the internet was changed. Don't type a PIN or your words there; phone the owner" : '', bad ? `WARNING: the newest release on the release page ${red ? 'is not a genuine Groat' : "can't be installed"} (${bad}). Don't open it; phone the owner` : '',
        next ? `A new release is on the release page: ${next.tag}, signed with Groat's keys. ${TELL}` : '',
        page && !page.known ? `${page.extra ? `Files that nobody signed (${page.extra}) are in a release` : page.changed ? 'The files were changed in a release that was already' : page.wrong ? `Something is wrong with a release (${page.wrong})` : 'A new release is'} on the release page: ${page.tag}. ${TELL}` : '',
        unread ? `GitHub's full list of releases can't be read (${this.problem}). ${TELL}` : ''].filter(Boolean).join('\n');
      if (news && news !== this.told) this.o.log(news);
      this.told = news;
    }
  }

  /**
   * Compares the phone wallet's permanent home with the page that came with this Groat, whose files two keys signed. Nobody
   * signs that page itself: whoever takes over the GitHub account can change it, and take the coins of anyone who types
   * a PIN there. That can't be stopped from here, but every PC can say so.
   */
  private async checkHome(r: Record_) {
    const base = this.o.base === HOME ? POCKET_HOME : `${this.o.base}/wallet/`, text = (b: Buffer) => b.toString('latin1').replaceAll('\r\n', '\n');
    let files: Map<string, Buffer>;
    try { files = this.o.site(); } catch { return; }
    const same = await Promise.all([...files].map(([name, want]) => this.get(base + name, 2 * want.length + 1000).then((got) => got && text(got) === text(want), (e) => (e instanceof Odd ? false : null))));
    const now = this.o.now();
    if (same.includes(false)) r.home = { number: this.o.own.number, at: Math.min(r.home?.at ?? now, now), last: now };
    else if (same.length && !same.includes(null)) delete r.home; // (a file that didn't come says nothing)
  }

  /** Judges one release, and writes down in `r` what that says about its page. */
  private async check(r: Record_, tag: string, all: Listed[]): Promise<Found> {
    const p = r.pages.find((q) => q.tag === tag)!;
    try {
      const j = await this.judge(tag, all.find((x) => x.tag === tag)).catch((e): Extract<Found, { state: 'bad' }> => { if (e instanceof Odd) return { state: 'bad', why: e.message, odd: true }; throw e; });
      delete p.unchecked;
      if ('state' in j) {
        // It was assumed to be fine, and isn't. (The newest one has a notice of its own.) An older one may be from before signing, or
        // signed with keys that were replaced since: that's no news.
        if (p.assumed && tag !== r.latest) {
          delete p.assumed;
          if (tag === this.ownTag || j.signed || j.odd) Object.assign(p, { known: false, wrong: j.why, at: this.o.now() });
        }
        return j;
      }
      const { bytes, release, newKeys, clean, extra } = j, hash = sha256(bytes);
      if (extra && p.extra !== extra) Object.assign(p, { extra, known: false, at: this.o.now() });
      if (!extra) delete p.extra;
      if (clean) { delete p.assumed; delete p.wrong; }
      if (clean && !extra) p.known = true; // signed, zips and all
      else if (!clean) p.unchecked = true;
      const { highest } = r;
      if (release.number <= this.o.own.number) return { state: 'current', release };
      // The one this PC went back from may be installed again. Any other must have a higher number than every one before it.
      if (!(highest && release.number === highest.number && hash === highest.hash)) try { checkNumber(release.number, Math.max(this.o.own.number, highest?.number ?? 0)); } catch (e) { return { state: 'bad', why: (e as Error).message }; }
      return { state: 'new', release, hash, tag, newKeys };
    } catch (e) {
      if (e instanceof Unreachable) p.unchecked = true; else delete p.unchecked;
      this.write(r);
      throw e;
    }
  }

  /** Writes down every release on the page, and marks what this PC hasn't seen before: a new name, or other files under an old one. */
  private note(r: Record_, tag: string | null, list: Listed[], trouble?: Error): Record_ {
    const now = this.o.now(), all = [...list];
    if (tag && !all.some((x) => x.tag === tag)) all.push({ tag, mark: '', digests: {} });
    for (const x of all) {
      const p = r.pages.find((q) => q.tag === x.tag);
      if (!p) {
        const assumed = x.tag === this.ownTag || (!r.listed && x.tag !== tag && isTag(x.tag) && older(x.tag, this.o.own.version));
        r.pages.push({ tag: x.tag, mark: x.mark, at: now, known: assumed, changed: false, ...(assumed ? { assumed } : {}) });
      } else if (p.mark && x.mark && p.mark !== x.mark) { Object.assign(p, { mark: x.mark, at: now, known: false, changed: true }); delete p.assumed; delete p.wrong; }
      else p.mark ||= x.mark;
    }
    // One that's gone from the page, or that there are no keys for, isn't going to be checked later.
    for (const p of r.pages) if (!this.set || (!trouble && !all.some((x) => x.tag === p.tag))) delete p.unchecked;
    // Too big, or endless: someone made it so. Any other fault only counts if it's there twice, and wasn't always there.
    const odd = trouble instanceof Odd, unread = trouble && { looks: (r.unread?.looks ?? 0) + 1, odd, at: r.unread?.at ?? now, known: !!r.unread?.known && (r.unread.odd || !odd) };
    return { ...r, checked: now, latest: tag ?? undefined, listed: r.listed || !trouble, unread };
  }

  /** You know about this: stops the notice for exactly the release you saw, or the one about the list, or, with no name, the one about a change that failed. */
  known(tag?: unknown, at?: unknown) {
    const r = this.read(), p = r.pages.find((q) => q.tag === tag && q.at === at);
    if (p) { p.known = true; this.write(r); }
    if (tag === '' && r.unread?.at === at) { r.unread!.known = true; this.write(r); }
    const c = tag === undefined ? readCurrent(this.o.data) : null;
    if (c?.trouble) { delete c.trouble; writeCurrent(c, this.o.data); }
  }

  status() {
    const r = this.read(), c = readCurrent(this.o.data), f = this.found, { set } = this, news = r.pages.filter((p) => !p.known);
    const page = news.find((p) => p.changed || p.extra || p.wrong) ?? news.find((p) => p.tag !== r.latest) ?? news[0] ?? r.pages.find((p) => p.tag === r.latest), u = r.unread;
    const back = c?.previous && sameFolder(c.folder, this.o.own.folder) && runs(c.previous.folder) ? { version: c.previous.version, newer: c.previous.number > this.o.own.number, ...(leftBehind(c.previous.folder, c.folder, this.o.data) ? { behind: true } : {}), ...(onlyPins(c.previous.folder) ? { pins: true } : {}) } : null;
    const readyAt = f?.state === 'new' && r.first?.hash === f.hash ? r.first.at + WAIT_MS : null, ready = readyAt !== null && this.o.now() >= readyAt;
    return {
      set, why: set ? null : NO_KEYS, version: this.o.own.version, number: this.o.own.number, checked: r.checked ?? null, latest: r.latest ?? null,
      page: page ? { tag: page.tag, at: page.at, known: page.known, changed: page.changed, ...(page.extra ? { extra: page.extra } : {}), ...(page.unchecked ? { unchecked: true } : {}), ...(page.wrong ? { wrong: page.wrong } : {}), ...(news.length > 1 ? { more: news.length - 1 } : {}) } : null,
      unread: u && !u.known && (u.odd || (r.listed && u.looks > 1)) ? { odd: u.odd, at: u.at } : null,
      home: !!r.home && r.home.last - r.home.at >= HOME_WAIT, // the phone wallet's home isn't what it should be
      problem: this.problem || null, step: this.step || (this.underWay ? 'Changing over…' : null), trouble: c?.trouble ?? null, back,
      state: f?.state ?? 'unknown', judged: f?.tag ?? null, // which release `state`, `bad` and `next` are about
      bad: f?.state === 'bad' ? f.why : null, red: f?.state === 'bad' && !!f.red, unsigned: f?.state === 'bad' && !!f.unsigned, folder: this.o.own.folder,
      // What a friend downloads is the newest release, so these are the numbers to read out. Not while it waits its three days.
      aloud: (f?.state === 'current' && f.release.number === this.o.own.number) || (f?.state === 'new' && ready) ? { version: f.release.version, zips: ZIPS.map((name) => ({ name, fingerprint: spoken(f.release.zips[name].sha256) })) } : null,
      next: f?.state === 'new' ? { tag: f.tag, newKeys: f.newKeys, version: f.release.version, number: f.release.number, hash: f.hash, fingerprint: spoken(f.hash), readyAt, ready } : null,
    };
  }

  // ---- installing ----

  /** Installs the release you agreed to: exactly that one, checked again from the start. */
  install(hash: unknown): Promise<{ folder: string; version: string }> {
    return this.only('Checking the new version…', async () => {
      if (!this.set) throw new Error(NO_KEYS);
      this.notTwice();
      const start = this.o.start();
      if (!start) throw new Error('Groat has to be running in the background for this. Stop it, open it with "Start Groat", and try again');
      await this.lookNow();
      const f = this.found!;
      if (f.state === 'bad') throw new Error(`this is not a real Groat update (${f.why}). Don't open it; phone the owner`);
      if (f.state !== 'new') throw new Error('there is no newer version');
      if (f.hash !== hash) throw new Error('the release has changed since you looked, so nothing was installed. Phone the owner before you try again');
      const r = this.read(), left = r.first!.at + WAIT_MS - this.o.now();
      if (left > 0) throw new Error(`this PC first saw this version less than three days ago: wait ${Math.ceil(left / 3_600_000)} more hours`);
      const name = ZIPS[this.o.platform === 'win32' ? 1 : 0], want = f.release.zips[name];
      this.step = `Downloading Groat ${f.release.version}…`;
      const zip = await this.get(`${this.o.base}/download/${f.tag}/${name}`, want.size, 60 * 60_000);
      if (!zip) throw new Error('the new version is missing from the release page');
      checkZip(zip, want); // before anything looks inside
      this.step = 'Unpacking…';
      const folder = this.unpack(await readZip(zip, FOLDER), f.release);
      this.write({ ...this.read(), highest: { number: f.release.number, hash: f.hash } });
      this.step = `Starting Groat ${f.release.version}…`;
      start(folder);
      this.changing = this.o.now();
      return { folder, version: f.release.version };
    });
  }

  /** Changes to the copy that was kept. */
  back(): Promise<void> {
    return this.only('Changing version…', async () => {
      this.notTwice();
      const c = readCurrent(this.o.data), start = this.o.start();
      if (!c?.previous || !sameFolder(c.folder, this.o.own.folder) || !runs(c.previous.folder)) throw new Error('there is no other version to go to');
      if (!start) throw new Error('Groat has to be running in the background for this. Stop it, open it with "Start Groat", and try again');
      start(c.previous.folder);
      this.changing = this.o.now();
    });
  }

  private get underWay() { return this.changing !== null && Math.abs(this.o.now() - this.changing) < CHANGE_WAIT; }
  /** A second press, perhaps in another tab, would unpack over the very folder the new version is starting from. */
  private notTwice() { if (this.underWay) throw new Error('Groat is already changing over. Give it a few minutes'); }

  /** Writes a checked zip's files into a new folder of their own. */
  private unpack(files: Entry[], release: Release): string {
    const get = (name: string) => files.find((e) => e.name === name)?.data;
    let about: any = {};
    try { about = JSON.parse(get('package.json')!.toString('utf8')); } catch { /* refused below */ }
    if (about.name !== 'groat' || about.version !== release.version || about.release !== release.number || !get('src/daemon.ts') || !get('src/server.ts')) throw new Error("the new version isn't what its RELEASE file says it is");
    if (this.o.platform === 'win32' && !get('runtime/node.exe')) throw new Error('the new version came without its built-in Node.js');
    const needs = /^>=(\d+)\.(\d+)/.exec(about.engines?.node ?? ''), [major, minor] = process.versions.node.split('.').map(Number);
    if (!get('runtime/node.exe') && needs && (major < Number(needs[1]) || (major === Number(needs[1]) && minor < Number(needs[2])))) throw new Error(`the new version needs Node.js ${needs[1]}.${needs[2]} or newer: install it from nodejs.org first`);
    const dir = versionsDir(this.o.data);
    mkdirSync(dir, { recursive: true });
    if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is a link, not a folder`);
    tidyVersions(this.o.data);
    const work = mkdtempSync(join(dir, '.new-'));
    try {
      // Your own starting addresses come along: they're how this PC finds its friends.
      let seeds: unknown[] = [];
      for (const text of [get('seeds.json')?.toString('utf8'), read(join(this.o.own.folder, 'seeds.json'))]) try { seeds.push(...JSON.parse(text ?? '[]')); } catch { /* none */ }
      seeds = [...new Set(seeds.filter((s) => typeof s === 'string' && s.length < 100))].slice(0, 50);
      for (const f of files) {
        const p = join(work, ...f.name.split('/')), data = f.name === 'seeds.json' ? Buffer.from(JSON.stringify(seeds, null, 2) + '\n') : f.data;
        mkdirSync(dirname(p), { recursive: true });
        const fd = openSync(p, 'wx', f.exec ? 0o755 : 0o644);
        try {
          for (let at = 0; at < data.length;) at += writeSync(fd, data, at);
          fsyncSync(fd);
        } finally { closeSync(fd); }
        if (f.exec && process.platform !== 'win32') chmodSync(p, 0o755);
        // Antivirus sometimes takes a file away: better to find out now than after the change.
        if (!readFileSync(p).equals(data)) throw new Error(`${f.name} didn't arrive on the disk in one piece`);
      }
      try { this.takeGpuAlong(work); } catch { /* mining then uses the processor, and START HERE says what to do */ }
      const folder = join(dir, `${release.number}-${release.version}`);
      if (existsSync(folder)) rmSync(folder, { recursive: true, force: true });
      for (let tries = 0; ; tries++) {
        try { renameSync(work, folder); break; } catch (e: any) { // antivirus still has something in it open
          if (tries >= 40 || !['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) throw e;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
        }
      }
      return folder;
    } catch (e) {
      try { rmSync(work, { recursive: true, force: true }); } catch { /* the next update removes it */ }
      throw e;
    }
  }

  /** The zips hold the graphics-card library for Windows only. If you added the one for this system yourself, it comes along. */
  private takeGpuAlong(work: string) {
    const [from, to] = [this.o.own.folder, work].map((f) => join(f, 'node_modules', 'webgpu'));
    const versionOf = (dir: string) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
    if (!existsSync(from) || !existsSync(to) || versionOf(from) !== versionOf(to)) return;
    for (const name of readdirSync(join(from, 'dist'))) if (name.startsWith(process.platform) && !existsSync(join(to, 'dist', name))) cpSync(join(from, 'dist', name), join(to, 'dist', name), { recursive: true });
  }

  /** One thing at a time. */
  private async only<T>(step: string, job: () => Promise<T>): Promise<T> {
    while (this.busy) await this.busy.catch(() => {});
    this.step = step;
    const run = job();
    this.busy = run;
    try { return await run; } finally { this.busy = null; this.step = ''; }
  }

  /** Looks once a few minutes after starting, and then twice a day. If anything couldn't be read, again after an hour. */
  watch() { this.watching = true; this.plan(5 * 60_000); }
  /** Every look, also one you asked for, decides when the next one is. */
  private plan(ms = this.problem || this.read().home || this.read().pages.some((p) => !p.known && p.unchecked) ? 3_600_000 : 12 * 3_600_000) {
    if (!this.watching) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.look().catch(() => { /* the reason is in `problem` */ }); }, ms);
    this.timer.unref();
  }
}

const read = (file: string) => { try { return readFileSync(file, 'utf8'); } catch { return undefined; } };
