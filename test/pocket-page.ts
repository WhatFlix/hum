// Runs the pocket wallet's real page scripts against a small stand-in for a phone's browser: enough of the
// page, storage, workers and Screen Wake Lock to press its buttons and see what it does.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildPocketSite } from '../src/pocket.ts';
import { tempDir } from './helpers.ts';

const touched = { now: false }; // whether you've touched the page since its last step in the history

class El extends EventTarget {
  tag: string; kids: (El | string)[] = []; attrs: Record<string, string> = {}; style: Record<string, string> = {}; dataset = {};
  className = ''; value = ''; disabled = false; clientWidth = 300; clientHeight = 48; width = 0; height = 0;
  constructor(tag: string) { super(); this.tag = tag; }
  classList = {
    list: () => this.className.split(' ').filter(Boolean),
    contains: (c: string) => this.classList.list().includes(c),
    add: (c: string) => { this.classList.toggle(c, true); },
    remove: (c: string) => { this.classList.toggle(c, false); },
    toggle: (c: string, on = !this.classList.contains(c)) => { this.className = [...this.classList.list().filter((x) => x !== c), ...(on ? [c] : [])].join(' '); },
  };
  setAttribute(k: string, v: unknown) { this.attrs[k] = String(v); }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  append(...k: (El | string)[]) { this.kids.push(...k); }
  replaceChildren(...k: (El | string)[]) { this.kids = k; }
  get children() { return this.kids.filter((k) => k instanceof El) as El[]; }
  get textContent(): string { return this.kids.map((k) => (typeof k === 'string' ? k : k.textContent)).join(''); }
  set textContent(v: string) { this.kids = [String(v)]; }
  all(): El[] { return this.children.flatMap((c) => [c, ...c.all()]); }
  querySelector(sel: string) { return this.all().find((e) => e.classList.contains(sel.slice(1))) ?? null; }
  focus() {}
  getBoundingClientRect() { return { top: 380, bottom: 420, left: 0, right: 300, width: 300, height: 40 }; }
  click() { touched.now = true; this.dispatchEvent(new Event('click')); }
  getContext() { return ctx; }
}
const ctx: any = new Proxy({}, { get: (_t, k) => (/^create\w+Gradient$/.test(String(k)) ? () => ({ addColorStop() {} }) : () => {}), set: () => true });

export interface Phone {
  back(): Promise<void>; left(): boolean; steps(): number; account: Record<string, unknown>; slow: { send: Promise<void> | null; name: Promise<void> | null }; sent: unknown[]; refuse: string; body: El; locks: { held: number; asked: number; refuse: boolean }; workers: Set<unknown>; frames: Map<number, (t: number) => void>;
  button(text: string): El; tap(text: string): void; byId(id: string): El | null; settle(): Promise<void>; pool: any; doc: any; close(): void;
}

/** Opens the page with a wallet already on the phone. One phone per test file: the page's scripts load once. */
export async function openPhone(userAgent = 'Android', standalone?: boolean): Promise<Phone> {
  const out = join(tempDir(), 'site');
  buildPocketSite(out);
  const body = new El('body');
  for (const id of ['view', 'netBanner', 'toast', 'menuBtn', 'coinName', 'loading', 'scanFile']) { const e = new El('div'); e.setAttribute('id', id); body.append(e); }
  const byId = (id: string) => body.all().find((e) => e.attrs.id === id) ?? null;
  const store = new Map<string, string>([['groat.pocket.v1', JSON.stringify({ v: 1, address: 'groat' + 'b'.repeat(72), ct: 'x' })]]);
  const locks = { held: 0, asked: 0, refuse: false };
  const workers = new Set<unknown>();
  const frames = new Map<number, (t: number) => void>();
  const timers: NodeJS.Timeout[] = [];
  const doc: any = new EventTarget();
  Object.assign(doc, { body, createElementNS: (_ns: string, t: string) => new El(t), hidden: false, title: '', documentElement: body, getElementById: byId, createElement: (t: string) => new El(t), querySelector: () => null });
  const listeners: [string, (e: unknown) => void][] = [];
  // The browser's history, as Chrome's back button treats it: a step the page added without a touch from you makes the
  // one before it a step to skip, and with none left to stop at, you leave the page.
  const steps: { state: any; skip?: boolean }[] = [{ state: null }];
  let at = 0;
  const land = () => { touched.now = false; for (const [type, f] of listeners) if (type === 'popstate') f({}); };
  const phone: Phone = {
    back: async () => { do at--; while (at >= 0 && steps[at].skip); if (at >= 0) land(); await phone.settle(); },
    left: () => { const gone = at < 0; if (gone) at = 0; return gone; },
    steps: () => at,
    account: { balance: 0, pending: [], history: [] },
    slow: { send: null, name: null },
    sent: [],
    refuse: '',
    body, locks, workers, frames, byId, doc,
    pool: { part: 0.02, pending: 0, owed: 0, sending: 0, paid: 0, payoutMin: 5_000_000 },
    button: (text) => { const b = body.all().find((e) => e.tag === 'button' && e.textContent.startsWith(text)); if (!b) throw new Error(`no button "${text}" on: ${byId('view')!.textContent}`); return b; },
    tap: (text) => phone.button(text).click(),
    settle: async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); },
    close: () => timers.forEach(clearInterval),
  };
  const every = globalThis.setInterval;
  let frame = 0;
  const answers: Record<string, () => unknown> = {
    info: () => ({ coin: 'Groat', ticker: 'GROAT', chainId: 'groat-1', addressPrefix: 'groat', blockTime: 5, height: 1 }),
    account: () => ({ address: 'groat' + 'b'.repeat(72), name: null, balance: 0, nonce: 0, height: 1, cards: [], ...phone.account }),
    name: () => ({ name: 'alice', address: 'groat' + 'a'.repeat(72) }),
    perks: () => ({ perks: [] }),
    work: () => ({ id: 'j', header: '00', target: 'ff', reward: 5e7, networkRate: 1000, pool: phone.pool }),
  };
  const fake: Record<string, unknown> = {
    window: globalThis, addEventListener: (type: string, f: (e: unknown) => void) => void listeners.push([type, f]),
    history: { 
      get state() { return steps[at].state; },
      pushState(state: unknown) { if (!touched.now) steps[at].skip = true; steps.splice(++at, Infinity, { state }); touched.now = false; },
      replaceState(state: unknown) { steps[at].state = state; },
      go(n: number) { setImmediate(() => { at += n; land(); }); },
    }, document: doc, Node: El, devicePixelRatio: 1, scrollY: 0, scrollTo() {},
    navigator: { userAgent, standalone, platform: 'x', maxTouchPoints: 5, hardwareConcurrency: 8, vibrate() {}, wakeLock: { request: async () => {
      locks.asked++;
      if (locks.refuse) throw new Error('battery saver');
      locks.held++;
      const lock: any = new EventTarget();
      let on = true;
      lock.release = async () => { if (!on) return; on = false; locks.held--; await null; lock.dispatchEvent(new Event('release')); };
      return lock;
    } } },
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, String(v)), removeItem: (k: string) => void store.delete(k) },
    location: { hash: '', host: 'node', pathname: '/wallet/', search: '', href: 'http://node/wallet/', origin: 'http://node' },
    matchMedia: () => ({ matches: false }),
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (f: (t: number) => void) => (frames.set(++frame, f), frame),
    cancelAnimationFrame: (n: number) => void frames.delete(n),
    Worker: class { constructor() { workers.add(this); } postMessage() {} terminate() { workers.delete(this); } },
    fetch: async (u: unknown, how?: { body?: string }) => { if (String(u).endsWith('/p2p/tx')) { phone.sent.push(how?.body); await phone.slow.send; } if (String(u).includes('/api/name')) await phone.slow.name; if (String(u).endsWith('/p2p/tx') && phone.refuse) { if (phone.refuse === 'drop') throw new TypeError('Failed to fetch'); return phone.refuse === '504' ? { ok: false, status: 504, json: async () => { throw new Error('not JSON'); } } : { ok: false, status: 400, json: async () => ({ error: phone.refuse }) }; } const kind = /\/wallet\/api\/(\w+)/.exec(String(u))?.[1] ?? ''; const asked = /[?&]a=([^&]+)/.exec(String(u))?.[1]; const body = kind === 'account' && asked ? { address: decodeURIComponent(asked), name: null, balance: 0, nonce: 0, height: 1, cards: [], ...phone.account, address: decodeURIComponent(asked) } : answers[kind]?.() ?? {}; return { ok: true, status: 200, json: async () => body }; },
    setInterval: (f: () => void, ms: number) => { const t = every(f, ms); timers.push(t); return t; },
  };
  for (const [k, value] of Object.entries(fake)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  await import(pathToFileURL(join(out, 'app.js')).href);
  await phone.settle();
  return phone;
}
