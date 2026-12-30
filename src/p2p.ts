// Peer-to-peer networking, safe to expose to the internet. Nodes talk JSON over HTTP on a
// separate port (7778 by default) that exposes only public chain data, never the wallet.
//
//   GET  /p2p/status        height, tip, total work, genesis (to spot other chains)
//   GET  /p2p/peers         peers we know, so nodes can discover each other
//   POST /p2p/locate        given a peer's block locator, the last block we share
//   GET  /p2p/blocks        full blocks from a height, for syncing
//   POST /p2p/block         announce a newly mined block
//   POST /p2p/tx            announce a new transaction
//   GET  /p2p/reach?port=N  "can you reach me?": dials the asker's own IP back (never anywhere else)
//
// Most home PCs can't be dialled from outside, so nobody could fetch anything from them. These let such a PC do it all
// over connections it opens itself (nodes that have them say `takes: 1` in their status):
//   POST /p2p/branch        hands over blocks the other node is missing
//   GET  /p2p/next?tip=H    answers with the status as soon as the tip isn't H any more (or after 20 s)
//   GET  /p2p/waiting       ids of the payments waiting to confirm
//   POST /p2p/waiting       those payments, by id
//
// Every request carries x-groat-chain (requests for another chain are refused), x-groat-node
// (random node id, to detect connecting to ourselves) and x-groat-port (the sender's P2P port,
// so it can be dialled back).
//
// Internet hardening (see netguard.ts):
//   - per-IP rate limits, connection caps, request size caps and timeouts, capped replies
//   - misbehaviour points: invalid blocks or bad signatures get an IP banned for a day
//   - addresses learned from the network are only dialled if they are public IPs on ports >= 1024,
//     so nobody can use your node to reach your router or other devices at home
//   - at most 2 peers per network (/24), and junk peers are evicted, so one attacker can't take
//     every slot (an "eclipse" attack)
//   - syncing checks every block's proof of work in batches before downloading more, so a peer
//     that lies about having a longer chain wastes at most one batch of our time before it's banned
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readJsonSafe, writeFileAtomic } from './safefile.ts';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { CHAIN_ID, MAX_FUTURE_DRIFT, MAX_PEERS, MAX_TARGET, MAX_TXS_PER_BLOCK } from './config.ts';
import { Chain, FUTURE_BLOCK, retargetBits, SAVE_FAILED } from './chain.ts';
import { bitsToTarget, meetsTarget, powHashAsync, workForBits, type Block, type BlockHeader } from './block.ts';
import { normalizeTx, txId, type Tx } from './tx.ts';
import { BanList, callerIp, cleanIp, dialable, isLoopback, isPrivateIp, isPublicIp, RateLimiter, senderKey, splitHostPort, subnetKey } from './netguard.ts';

export interface PeerState {
  address: string;
  height: number;
  tipHash: string;
  lastSeen: number;
  failures: number;
  nextTry: number;
  inbound: boolean;
  /** added by you (dashboard, --peers or seeds.json): never evicted */
  manual: boolean;
  /** the height its next rules start at, as it reported (null: it runs a version from before the upgrade) */
  upgradeHeight?: number | null;
  /** seconds its clock is ahead of ours (negative: behind), from its last answer */
  clock?: number;
  /** payments it has answered about since we last connected: no need to tell it again */
  heard?: Set<string>;
  /** when it refused waiting payments we told it about again */
  refused?: number[];
  /** rounds in a row that it stopped answering while we synced from it, and when it may have another go */
  stalls?: number;
  syncAfter?: number;
  /** when it last answered something we asked: only such peers are passed on to others */
  answered?: number;
  /** it has /p2p/branch, /p2p/next and /p2p/waiting */
  takes?: boolean;
  /** it says it's an always-on node for anyone to join through (public-node.ts) */
  isPublic?: boolean;
  /** checks in a row that found it behind us; when we may hand it blocks again; and whether we are */
  behind?: number;
  /** checks in a row that found it behind us on the same block */
  stuck?: number;
  giveAfter?: number;
  giving?: boolean;
  /** times we've handed it a lot of blocks, or blocks it then didn't have */
  gives?: number;
  /** uploads to it that broke off in a row, and how many blocks to send at once since */
  lost?: number;
  giveSize?: number;
  /** the tip it reported at the last check */
  tipBefore?: string;
  /** its nodeId, new each time it starts */
  nodeId?: string;
  /** we have a /p2p/next request open with it */
  watching?: boolean;
  /** the digest of its waiting payments that we last looked at */
  looked?: string;
}

interface Options {
  host: string;
  port: number;
  dataDir: string;
  seeds: string[];
  /** An always-on node for anyone to join through: tells peers so. */
  isPublic?: boolean;
  /** Extra public pages on this port (the pocket wallet, see pocket.ts). Returns true if it answered. */
  pages?: { handle(req: IncomingMessage, res: ServerResponse, url: URL, ctx: { punish(points: number, reason: string): void }): boolean };
}

const PEER_RE = /^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\]):\d{1,5}$/;
const SYNC_BATCH = 500;
/** Headers per request when weighing a competing branch before downloading it (about 250 bytes each). */
const HEADER_BATCH = 2_000;
const MAX_SYNC_BLOCKS = 5_000; // per sync round when simply catching up; the next tick carries on
/** A competing branch is downloaded until it outweighs ours, up to these limits (so a long split still heals). */
const MAX_BRANCH_BLOCKS = 100_000;
const MAX_SYNC_BYTES = 256_000_000;
const PER_SUBNET = 2;
const SYNC_DEADLINE = 5 * 60_000; // a sync round that takes longer than this is abandoned
/** checkBatch's answer for a block dated ahead of our clock: not proof of a bad peer, just try again later. */
const LATER = 'dated ahead of our clock';
/** checkBatch's answer for a reply that doesn't start where the last one ended: the peer switched branch meanwhile. */
const MOVED = 'does not follow on from the last batch';
/** Shortest time between two requests for blocks: 1.3.0 and older answer about 1.5 a second for long, then refuse. */
const BLOCKS_PACE = 700;
/** A peer that says "slow down" is asked again after a second or so, up to this many times in a row. */
const BUSY_RETRIES = 10;
const PER_IP_CONNECTIONS = 8;
const PER_NET_CONNECTIONS = 24;
/** Requests one sender may have open at once. Visitors through the tunnel all share its connections, so they're counted here. */
const PER_IP_REQUESTS = 16;
/** Blocks taken from a competing branch whose headers can't be checked first (a peer from before 1.0). */
const MAX_BLIND_BLOCKS = 500;
/** A block that doesn't build on our tip must be at most this many times easier than our tip to make us look at its branch. */
const STRAY_BLOCK_EASE = 64n;
/** Request body caps by route: everything but a block is small. */
// A full block (64 payments of about 7.5 KB) is about 0.5 MB: twice that is plenty.
const BODY_LIMIT: Record<string, number> = { '/p2p/block': 1_000_000, '/p2p/tx': 32_000, '/p2p/locate': 16_000, '/p2p/branch': 6_000_000, '/p2p/waiting': 16_000 };
const REPLY_LIMIT = { blocks: 8_000_000, other: 1_000_000 };
/** Rate-limit cost of each route (bucket: 30/s, burst 120). Sending blocks is the expensive one. */
const COST: Record<string, number> = {
  // 8, plus up to 12 more for a big reply (see BIG_REPLY): 5,000 near-empty blocks in one go must fit in the burst
  '/p2p/blocks': 8, '/p2p/headers': 5, '/p2p/block': 5, '/p2p/locate': 2, '/p2p/reach': 30,
  '/p2p/branch': 10, '/p2p/waiting': 3, '/seal': 3,
  // phone mining: a found block costs the node a proof-of-work check; work is fetched every few seconds
  '/wallet/api/found': 10, '/wallet/api/work': 2,
  // reads up to 50 payments, which may have to come back from the disk
  '/wallet/api/account': 3,
};

/** Blocks handed over at once: a batch when only adding to a chain, more when a competing branch must be whole to win. */
const MAX_HANDED = 5_000;
const MAX_HANDED_BYTES = 3_500_000;
/** Senders whose handed-over blocks may be on their way in at the same time (they're held in memory), and of those, per network. */
const MAX_HANDING = 8;
const HANDING_PER_NET = 2;
/** Once all places are taken, whoever is slowest and below this rate (bytes a second) gives way to someone new. */
const HANDING_RATE = 25_000;
/** Below this it isn't a slow line but nothing at all: cut off after HANDING_GRACE, also when there's room. */
const HANDING_DRIP = 1_000;
const HANDING_GRACE = 5_000;
/** How long /p2p/next waits, how many may wait at once, and how many of those one sender may have. */
const NEXT_WAIT = 20_000;
const MAX_WAITERS = 64;
const WAITERS_PER_IP = 3;
/** Nodes we keep a /p2p/next request open with. */
const MAX_WATCHED = 8;
/** Waiting payments fetched at a time (about 7.5 KB each). */
const FETCH_TXS = 50;

const BIG_REPLY = 12 / 4_000_000; // extra cost per byte of blocks sent

export function normalizePeer(address: unknown): string | null {
  const a = String(address ?? '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!PEER_RE.test(a)) return null;
  const { host, port } = splitHostPort(a);
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

/** Payments waiting to be passed on to a peer. */
interface Line { busy: boolean; waiting: { tx: Tx; again: boolean }[] }

export class P2P {
  private readonly lines = new Map<string, Line>();
  private readonly active = new Map<string, number>(); // requests being answered, per sender
  readonly nodeId = randomBytes(8).toString('hex');
  readonly peers = new Map<string, PeerState>();
  readonly bans = new BanList();
  private readonly limiter = new RateLimiter(30, 120);
  private readonly chain: Chain;
  private readonly opts: Options;
  private readonly peersFile: string;
  private readonly seen = new Set<string>(); // recently relayed block/tx ids
  private readonly selfAddresses = new Set<string>();
  private server?: Server;
  private syncing = false;
  private readonly handing = new Map<string, { net: string; since: number; got: number; done: boolean; drop: () => void }>(); // who is handing us blocks
  private readonly waiters = new Map<string, number>(); // /p2p/next requests being held, per sender
  /** When a block from each peer last made us sync (a flood of such blocks mustn't keep restarting it). */
  private readonly syncTriggered = new Map<string, number>();
  /** Peers whose branch we refused (too deep to follow), by the tip we refused, so it's logged once, not every round. */
  private refusedBranch = new Map<string, string>();
  private ticks = 0;
  /** "Open to the internet" switch: when off, connections from outside your home network are refused. */
  allowInternet = false;
  private stableV6: string[] = [];
  /** Our public IP as peers on the internet see it (learned from their replies, no outside service). */
  publicIp: string | null = null;
  /** What peers say our public IP is, by the peer's network. One peer alone can't decide it (it could lie). */
  private ipVotes = new Map<string, string>();
  private reachBusy = false;
  /** Last answer to "can peers on the internet reach us?" */
  reach: { reachable: boolean; checkedBy: string; at: number } | null = null;
  log: (msg: string) => void = (m) => console.log(`[p2p] ${m}`);

  constructor(chain: Chain, opts: Options) {
    this.chain = chain;
    this.opts = opts;
    this.peersFile = join(opts.dataDir, 'peers.json');
    this.bans.onBan = (ip, reason) => {
      this.log(`banned ${ip} for 24 hours: ${reason}`);
      for (const p of [...this.peers.values()]) if (!p.manual && splitHostPort(p.address).host === ip) this.peers.delete(p.address);
    };
  }

  get enabled() {
    return this.opts.port > 0;
  }

  get port() {
    return this.opts.port;
  }

  /** LAN addresses another PC can use to connect to this node. */
  publicAddresses(): string[] {
    if (!this.enabled) return [];
    if (!['0.0.0.0', '::'].includes(this.opts.host)) return [`${this.opts.host}:${this.opts.port}`];
    const out: string[] = [];
    for (const list of Object.values(networkInterfaces())) {
      for (const n of list ?? []) if (n.family === 'IPv4' && !n.internal) out.push(`${n.address}:${this.opts.port}`);
    }
    return out;
  }

  /**
   * Public IPv6 addresses people on the internet can dial (as "[addr]:port"). Many providers (Starlink,
   * mobile networks) share one IPv4 address between customers, but give every device its own IPv6 address.
   * Only stable addresses are listed: Windows also makes short-lived "temporary" ones for privacy.
   */
  ipv6Addresses(): string[] {
    if (!this.enabled || this.opts.host !== '::') return [];
    const all: string[] = [];
    for (const list of Object.values(networkInterfaces())) {
      for (const n of list ?? []) if (n.family === 'IPv6' && !n.internal && isPublicIp(n.address)) all.push(n.address);
    }
    const stable = all.filter((a) => this.stableV6.includes(a));
    return (stable.length ? stable : process.platform === 'win32' ? [] : all).map((a) => `[${a}]:${this.opts.port}`);
  }

  /** Resolves once this PC's stable IPv6 addresses are known (a moment after start on Windows). */
  v6Ready: Promise<void> = Promise.resolve();

  private refreshStableV6(): Promise<void> {
    if (process.platform !== 'win32') return Promise.resolve();
    return new Promise((done) => execFile('powershell.exe', ['-NoProfile', '-Command',
      "Get-NetIPAddress -AddressFamily IPv6 -PrefixOrigin RouterAdvertisement -SuffixOrigin Link -ErrorAction SilentlyContinue | ForEach-Object IPAddress"],
      { windowsHide: true, timeout: 15_000 }, (err, out) => {
        if (!err) this.stableV6 = String(out).split(/\s+/).filter(Boolean).map((a) => a.toLowerCase());
        done();
      }));
  }

  start() {
    if (!this.enabled) return;
    if (existsSync(this.peersFile)) {
      try {
        for (const e of readJsonSafe<any[]>(this.peersFile, []).value) {
          // older files were a plain list of addresses (all added by you)
          const entry = typeof e === 'string' ? { address: e, manual: true } : e;
          const a = this.addPeer(entry.address, entry.manual ? { source: 'manual' } : { source: 'network', sourceIp: '127.0.0.1' });
          if (a && entry.public) this.peers.get(a)!.isPublic = true;
        }
      } catch { /* corrupt file: start without saved peers */ }
    }
    for (const s of this.opts.seeds) this.addPeer(s, { source: 'manual' });
    this.v6Ready = this.refreshStableV6();
    setInterval(() => this.refreshStableV6(), 10 * 60_000).unref();
    this.server = createServer({ connectionsCheckingInterval: 2_000, headersTimeout: 10_000, requestTimeout: 180_000 /* a big hand-over from a slow line; others get less, see readJson */, keepAliveTimeout: 5_000 }, (req, res) => this.answer(req, res));
    // Slow or idle connections are dropped instead of piling up.
    this.server.maxConnections = 128;
    this.server.maxRequestsPerSocket = 100; // so nobody keeps a slot for good
    this.server.setTimeout(30_000); // nothing moving either way, such as a reply nobody reads
    // One sender can't take most of the connection slots, and in "home only" mode strangers are dropped
    // before they can even send headers.
    const open = new Map<string, number>();
    const near = new Map<string, number>(); // the same per network (/24, or /48 for IPv6), which one person can own
    this.server.on('connection', (socket) => {
      const ip = cleanIp(socket.remoteAddress ?? '');
      if (!this.allowInternet && isPublicIp(ip)) { socket.destroy(); return; }
      const key = senderKey(ip);
      const net = subnetKey(ip);
      const n = (open.get(key) ?? 0) + 1, k = (near.get(net) ?? 0) + 1;
      if (!isLoopback(ip) && (n > PER_IP_CONNECTIONS || (isPublicIp(ip) && k > PER_NET_CONNECTIONS))) { socket.destroy(); return; }
      open.set(key, n);
      near.set(net, k);
      const less = (map: Map<string, number>, id: string) => { const m = (map.get(id) ?? 1) - 1; if (m > 0) map.set(id, m); else map.delete(id); };
      socket.once('close', () => { less(open, key); less(near, net); });
    });
    let host = this.opts.host;
    const listen = () => this.server!.listen(this.opts.port, host);
    this.server.on('listening', () => this.log(`listening on ${host}:${this.opts.port}`));
    this.server.on('error', (e: NodeJS.ErrnoException) => {
      // '::' takes IPv4 and IPv6, but a computer with IPv6 switched off refuses it: IPv4 alone still works there.
      if (host === '::' && (e.code === 'EAFNOSUPPORT' || e.code === 'EADDRNOTAVAIL')) { host = '0.0.0.0'; listen(); return; }
      this.log(`cannot listen on ${host}:${this.opts.port}: ${e.message}`);
    });
    listen();
    setInterval(() => this.tick(), 5_000);
    setTimeout(() => this.tick(), 500);
  }

  /**
   * Remembers a peer. `source` says who told us about it: you (manual) or the network, in which
   * case only safe addresses are accepted (see dialable) and the peer may be evicted later.
   */
  addPeer(address: unknown, opts: { source: 'manual' | 'network'; sourceIp?: string; inbound?: boolean }): string | null {
    const a = normalizePeer(address);
    if (!a || this.selfAddresses.has(a)) return null;
    const known = this.peers.get(a);
    if (known) {
      if (opts.source === 'manual' && !known.manual) { known.manual = true; this.savePeers(); }
      return a;
    }
    if (!dialable(a, opts.source, opts.sourceIp)) return null;
    const host = splitHostPort(a).host;
    if (opts.source === 'network') {
      if (this.bans.isBanned(host)) return null;
      if (isPublicIp(host)) {
        const net = subnetKey(host);
        const same = [...this.peers.values()].filter((p) => !p.manual && subnetKey(splitHostPort(p.address).host) === net).length;
        if (same >= PER_SUBNET) return null;
      }
    }
    if (this.peers.size >= MAX_PEERS && !this.evictOne()) return null;
    this.peers.set(a, { address: a, height: 0, tipHash: '', lastSeen: 0, failures: 0, nextTry: 0, inbound: !!opts.inbound, manual: opts.source === 'manual' });
    this.savePeers();
    return a;
  }

  /** Makes room by dropping the least useful peer we learned from the network. */
  private evictOne(): boolean {
    const victims = [...this.peers.values()].filter((p) => !p.manual)
      .sort((x, y) => y.failures - x.failures || x.lastSeen - y.lastSeen);
    if (!victims.length) return false;
    this.peers.delete(victims[0].address);
    return true;
  }

  removePeer(address: string) {
    this.peers.delete(address);
    this.savePeers();
  }

  private savePeers() {
    try {
      writeFileAtomic(this.peersFile, JSON.stringify([...this.peers.values()].map((p) => ({ address: p.address, manual: p.manual, ...(p.isPublic ? { public: true } : {}) })), null, 2));
    } catch { /* not fatal */ }
  }

  list() {
    const now = Date.now();
    return [...this.peers.values()].map((p) => ({
      address: p.address,
      height: p.height,
      connected: now - p.lastSeen < 20_000 && p.failures === 0,
      lastSeen: p.lastSeen,
      inbound: p.inbound,
      manual: p.manual,
      /** false: it will be left behind at the upgrade; null: not heard from yet */
      ready: p.upgradeHeight === undefined ? null : p.upgradeHeight === this.chain.upgradeHeight,
      banned: this.bans.isBanned(splitHostPort(p.address).host),
    }));
  }

  // ---- outgoing -----------------------------------------------------------------

  private async request(address: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(`http://${address}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        'x-groat-chain': CHAIN_ID,
        'x-groat-node': this.nodeId,
        'x-groat-port': String(this.opts.port),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(path.startsWith('/p2p/blocks') ? 30_000 : path === '/p2p/block' ? 30_000 : path === '/p2p/branch' ? 240_000 : path.startsWith('/p2p/next') ? NEXT_WAIT + 5_000 : path.startsWith('/p2p/headers') ? 15_000 : 5_000),
    });
    const said = Date.parse(res.headers.get('date') ?? '');
    const known = this.peers.get(address);
    if (known && said) known.clock = (said - Date.now()) / 1000;
    // Never trust a peer to send a sensible amount of data.
    const json: any = await readCapped(res, path.startsWith('/p2p/blocks') ? REPLY_LIMIT.blocks : REPLY_LIMIT.other);
    if (res.status === 409 && json?.error === 'self') {
      this.selfAddresses.add(address); // we dialled our own node; never add it again
      this.removePeer(address);
      throw new Error('connected to self');
    }
    if (!res.ok) throw Object.assign(new Error(json?.error ?? `HTTP ${res.status}`), { status: res.status });
    return json;
  }

  /** request(), for a long download: a peer that asks us to slow down is waited for, not blamed. */
  private async patiently(address: string, path: string, deadline: number, body?: unknown): Promise<any> {
    for (let tries = 0; ; tries++) {
      try {
        return await this.request(address, path, body);
      } catch (e: any) {
        if (e?.status !== 429 || tries >= BUSY_RETRIES || Date.now() > deadline) throw e;
        await new Promise((r) => setTimeout(r, 1_500));
      }
    }
  }

  /** Seconds our clock is ahead of the PCs we're connected to (their middle answer; negative = behind), or 0 if it's near enough. */
  clockAhead(): number {
    const off = [...this.peers.values()].filter((p) => p.clock !== undefined && Date.now() - p.lastSeen < 60_000).map((p) => -p.clock!).sort((a, b) => a - b);
    const mid = off.length ? off[Math.floor((off.length - 1) / 2)] : 0;
    return Math.abs(mid) > 60 ? Math.round(mid) : 0;
  }

  private usable(p: PeerState) {
    return p.nextTry <= Date.now() && !this.bans.isBanned(splitHostPort(p.address).host);
  }

  private markFailure(p: PeerState) {
    p.failures++;
    p.nextTry = Date.now() + Math.min(5 * 60_000, 2_000 * 2 ** Math.min(p.failures, 8));
  }

  private markAlive(p: PeerState, status: any) {
    if (p.failures) p.heard = undefined; // it may have restarted and forgotten what it was waiting to confirm
    p.failures = 0;
    p.nextTry = 0;
    p.lastSeen = p.answered = Date.now();
    p.takes = status?.takes === 1;
    if (p.isPublic !== (status?.public === true)) {
      p.isPublic = status?.public === true;
      if (p.manual) this.savePeers(); // so friends are still sent there while it's away
    }
    if (typeof status?.nodeId === 'string' && status.nodeId !== p.nodeId) {
      if (p.nodeId) p.heard = p.looked = undefined; // it restarted: waiting payments are forgotten
      p.nodeId = status.nodeId.slice(0, 64);
    }
    if (Number.isSafeInteger(status?.height)) p.height = status.height;
    p.upgradeHeight = Number.isSafeInteger(status?.upgradeHeight) ? status.upgradeHeight : null;
    if (typeof status?.tipHash === 'string') p.tipHash = status.tipHash.slice(0, 64);
  }

  /** Punishes a peer we dialled (by its IP). Peers you added yourself are only warned about, never banned outright. */
  private punishPeer(p: PeerState, points: number, reason: string) {
    if (p.manual) this.log(`${p.address}: ${reason}`);
    this.bans.punish(splitHostPort(p.address).host, p.manual ? Math.min(points, 50) : points, reason);
  }

  broadcastBlock(block: Block, except?: string) {
    this.remember(block.hash);
    this.relay('/p2p/block', { block }, except);
  }

  broadcastTx(tx: Tx, except?: string) {
    this.remember(txId(tx));
    this.relay('/p2p/tx', { tx }, except);
  }

  private relay(path: string, body: unknown, except?: string) {
    if (!this.enabled) return;
    for (const p of this.peers.values()) {
      if (p.address === except || !this.usable(p)) continue;
      if (path === '/p2p/block') void this.send(p, path, body); // at once: a late block is a wasted one
      else {
        this.tell(p, [(body as { tx: Tx }).tx]);
      }
    }
  }

  private tell(p: PeerState, txs: Tx[], again = false) {
    const line = this.lines.get(p.address) ?? { busy: false, waiting: [] };
    this.lines.set(p.address, line);
    for (const tx of txs) if (line.waiting.length < 500) line.waiting.push({ tx, again }); // the rest follow later: see announceWaiting
    void this.pump(p, line);
  }

  /**
   * Tells a peer about waiting payments it hasn't answered about: ones made while it was away, or that it lost by
   * restarting. Without this they'd wait here for good, and so would every later payment from the same wallet.
   */
  private announceWaiting(p: PeerState) {
    if (this.ticks % 720 === 0) p.heard = undefined; // every hour, in case it restarted without our noticing
    if (this.lines.has(p.address)) return; // still being told
    if (p.height < this.chain.height - 5) return; // it's still catching up: it can't judge them yet, and old versions would blame us
    const news = [...this.chain.mempool].filter(([id]) => !p.heard?.has(id)).map(([, tx]) => tx);
    if (news.length && this.patience(p)) this.tell(p, news, true);
  }

  /** Versions up to 1.3.0 count refused payments against their sender: never offer them enough to be banned. */
  private patience(p: PeerState): boolean {
    p.refused = p.refused?.filter((t) => t > Date.now() - 3_600_000);
    return (p.refused?.length ?? 0) < 20;
  }

  private async send(p: PeerState, path: string, body: unknown): Promise<'taken' | 'busy' | 'refused' | 'lost'> {
    try {
      await this.request(p.address, path, body);
      p.lastSeen = Date.now();
      return 'taken';
    } catch (e: any) {
      if (e?.status) { p.lastSeen = Date.now(); return e.status === 429 ? 'busy' : 'refused'; } // it's there, and may know better
      if (this.usable(p)) this.markFailure(p); // several lost at once count as one failure
      return 'lost';
    }
  }

  /**
   * Passes payments on one at a time: a wallet's payments only fit in the order they were made, and a peer drops the
   * connections of anyone who opens many at once.
   */
  private async pump(p: PeerState, line: Line) {
    if (line.busy) return;
    line.busy = true;
    for (let tries = 0; line.waiting.length;) {
      const { tx, again } = line.waiting[0];
      if (again && !this.patience(p)) { line.waiting.shift(); continue; }
      const r = await this.send(p, '/p2p/tx', { tx });
      if (r === 'lost') break;
      if (r === 'busy' && again) { line.waiting = line.waiting.filter((w) => !w.again); continue; } // the rest another time
      if (r === 'busy' && ++tries < 10) { await new Promise((f) => setTimeout(f, 1_500)); continue; }
      tries = 0;
      line.waiting.shift();
      if (again && r === 'refused') (p.refused ??= []).push(Date.now());
      p.heard ??= new Set();
      if (p.heard.size > 10_000) p.heard.clear();
      if (r === 'taken' || p.height >= this.chain.height - 5) p.heard.add(txId(tx)); // one that's catching up can't judge yet
      if (again) await new Promise((f) => setTimeout(f, 50)); // well within what a peer allows, or it would blame us
    }
    this.lines.delete(p.address);
  }

  private remember(id: string) {
    this.seen.add(id);
    if (this.seen.size > 5_000) this.seen.delete(this.seen.values().next().value!);
  }

  /** Every 5s: ping peers, sync from anyone with more work, swap peer lists now and then, drop dead peers. */
  private async tick() {
    this.ticks++;
    const now = Date.now();
    for (const p of [...this.peers.values()]) {
      // Learned peers that haven't answered for half an hour are forgotten.
      if (!p.manual && p.failures >= 6 && now - p.lastSeen > 30 * 60_000) this.peers.delete(p.address);
    }
    const peers = [...this.peers.values()].filter((p) => this.usable(p));
    await Promise.all(
      peers.map(async (p) => {
        try {
          const st = await this.request(p.address, '/p2p/status');
          if (st.chainId !== CHAIN_ID || st.genesis !== this.chain.blocks[0].hash) {
            this.log(`${p.address} is on a different chain (other genesis or rules) — removing`);
            this.removePeer(p.address);
            return;
          }
          this.markAlive(p, st);
          if (typeof st.yourIp === 'string' && isPublicIp(splitHostPort(p.address).host)) this.voteIp(splitHostPort(p.address).host, st.yourIp);
          if (typeof st.work === 'string' && /^\d{1,80}$/.test(st.work) && BigInt(st.work) > this.chain.totalWork) await this.syncFrom(p);
          this.announceWaiting(p);
          if (p.takes) {
            void this.watch(p);
            await this.fetchWaiting(p, st.waiting);
            this.noticeBehind(p, st);
          }
          if (this.ticks % 12 === 1) {
            const list = await this.request(p.address, '/p2p/peers');
            if (Array.isArray(list)) for (const a of list.slice(0, 32)) this.addPeer(a, { source: 'network', sourceIp: splitHostPort(p.address).host });
          }
        } catch {
          this.markFailure(p);
        }
      }),
    );
    // Once per tick, not once per peer: many simultaneous checks look like flooding and get us banned.
    if (this.ticks % 120 === 2 || (!this.reach && this.ticks % 12 === 2)) void this.checkReach();
  }

  private voteIp(peerHost: string, ip: string) {
    const mine = cleanIp(ip);
    if (!isPublicIp(mine)) return;
    this.ipVotes.set(subnetKey(peerHost), mine);
    if (this.ipVotes.size > 64) this.ipVotes.delete(this.ipVotes.keys().next().value!);
    const count = new Map<string, number>();
    for (const v of this.ipVotes.values()) count.set(v, (count.get(v) ?? 0) + 1);
    const best = [...count.entries()].sort((x, y) => y[1] - x[1])[0];
    if (best && best[1] >= 2) this.publicIp = best[0];
  }

  /** Asks a peer on the internet to dial us back. Only an outside peer can tell us this. */
  async checkReach(): Promise<P2P['reach']> {
    if (this.reachBusy) return this.reach;
    this.reachBusy = true;
    try {
      return await this.checkReachOnce();
    } finally {
      this.reachBusy = false;
    }
  }

  private async checkReachOnce(): Promise<P2P['reach']> {
    const now = Date.now();
    const outside = [...this.peers.values()].filter((p) => now - p.lastSeen < 60_000 && isPublicIp(splitHostPort(p.address).host));
    for (const p of outside) {
      try {
        const r = await this.request(p.address, `/p2p/reach?port=${this.opts.port}`);
        if (typeof r?.reachable === 'boolean') {
          this.reach = { reachable: r.reachable, checkedBy: p.address, at: Date.now() };
          if (typeof r.ip === 'string') this.voteIp(splitHostPort(p.address).host, r.ip);
          return this.reach;
        }
      } catch { /* try another peer */ }
    }
    return this.reach;
  }

  /**
   * Fetches the headers of a peer's branch after block `fork` and adds up their work, checking each one's link and
   * exact difficulty. 'heavier' as soon as it outweighs our chain; 'unknown' if the peer is too old to send headers.
   */
  private async weighBranch(p: PeerState, fork: number, peerHeight: number): Promise<'heavier' | 'later' | 'moved' | 'unknown' | { invalid: string } | { work: bigint }> {
    const headers: BlockHeader[] = [];
    const headerAt = (h: number) => (h <= fork ? this.chain.blocks[h].header : headers[h - fork - 1]);
    let prevHash = this.chain.blocks[fork].hash;
    let work = this.chain.work[fork];
    const ours = this.chain.totalWork;
    const deadline = Date.now() + SYNC_DEADLINE;
    while (fork + headers.length < peerHeight && headers.length < MAX_BRANCH_BLOCKS && Date.now() < deadline) {
      const from = fork + 1 + headers.length;
      let raw: any;
      try {
        raw = await this.patiently(p.address, `/p2p/headers?from=${from}&limit=${HEADER_BATCH}`, deadline);
      } catch (e: any) {
        if (headers.length === 0 && e?.message === 'not found') return 'unknown';
        throw e;
      }
      if (!Array.isArray(raw) || raw.length === 0) break;
      // Nodes send all they have, up to the limit. One that sends a few at a time would keep us from everyone else.
      const short = raw.length < Math.min(HEADER_BATCH, peerHeight - from + 1);
      const limit = Math.floor(Date.now() / 1000) + MAX_FUTURE_DRIFT;
      for (const [i, r] of raw.slice(0, HEADER_BATCH).entries()) {
        const hash = Chain.hashOf({ header: r });
        const height = fork + 1 + headers.length;
        if (!hash) return { invalid: 'sent a malformed header' };
        if (r.prevHash !== prevHash && i === 0) return 'moved'; // it switched branch since we asked where we split
        if (r.prevHash !== prevHash) return { invalid: 'sent headers that do not link up' };
        const { version, merkleRoot, time, bits, nonce } = r;
        const header: BlockHeader = { version, prevHash, merkleRoot, time, bits, nonce };
        if (bits !== retargetBits(height, headerAt, this.chain.upgradeHeight)) return { invalid: `sent a header with the wrong difficulty (block ${height})` };
        if (time > limit) return work > ours ? 'heavier' : 'later';
        headers.push(header);
        work += workForBits(bits);
        if (work > ours) return 'heavier';
        prevHash = hash;
      }
      if (short) return 'moved';
    }
    return { work };
  }

  /**
   * Download the peer's branch from where our chains split and switch to it if it has more work.
   * Each batch is checked (links + proof of work, in parallel) before the next is requested.
   */
  async syncFrom(p: PeerState) {
    if (this.syncing || Date.now() < (p.syncAfter ?? 0)) return;
    this.syncing = true;
    let there = false;
    try {
      const st = await this.request(p.address, '/p2p/status');
      there = true;
      const claimed = BigInt(st.work);
      const startWork = this.chain.totalWork;
      if (claimed <= startWork) return;
      // Our own chain may grow while we ask (we mined a block, or got one from someone else). Then a branch that no longer
      // beats ours is nobody's fault: a peer is only blamed for delivering less than it said it had.
      const fair = (work: bigint) => work >= claimed || this.chain.totalWork !== startWork;
      const fork = await this.splitFrom(p, st);
      if (fork > this.chain.height) throw new Error('bad locate reply');
      // Don't download a branch we could never switch to.
      const refusal = this.chain.reorgRefusal(fork);
      if (refusal) {
        if (refusal.invalid) this.punishPeer(p, 100, refusal.error);
        else {
          if (this.refusedBranch.get(p.address) !== st.tipHash) this.log(`${p.address}: ${refusal.error}`);
          if (this.refusedBranch.size > 200) this.refusedBranch.clear();
          this.refusedBranch.set(p.address, st.tipHash);
          this.markFailure(p);
        }
        return;
      }
      // A branch that would undo our blocks is weighed from its headers first: cheap to fetch, and every header's
      // difficulty is checked exactly against the rules, so a lighter branch is turned away before we download
      // its blocks or spend a moment checking their proof of work.
      let blind = false;
      const ours = this.chain.blocks[fork + 1]?.hash;
      if (fork < this.chain.height) {
        const weighed = await this.weighBranch(p, fork, st.height);
        if (typeof weighed === 'object' && 'work' in weighed) {
          if (fair(weighed.work)) return;
          this.punishPeer(p, 20, 'claimed more work than its branch has');
          return;
        }
        if (weighed === 'moved') return this.movedOn(p);
        if (weighed === 'later') {
          this.markFailure(p); // dated ahead of our clock: try again shortly, no blame
          return;
        }
        if (typeof weighed === 'object') {
          this.punishPeer(p, 100, weighed.invalid);
          return;
        }
        blind = weighed === 'unknown'; // an older node without headers
      }
      const blocks: any[] = [];
      let prevHash = this.chain.blocks[fork].hash;
      const deadline = Date.now() + SYNC_DEADLINE;
      // Each block's difficulty must be exactly what the rules give, from the blocks before it on its own branch.
      const headerAt = (h: number) => (h <= fork ? this.chain.blocks[h].header : blocks[h - fork - 1].header);
      let later = false;
      let branchWork = this.chain.work[fork];
      let bytes = 0;
      let from = fork + 1;
      let lastAsked = 0;
      let dropped = false;
      const heavier = () => branchWork > this.chain.totalWork;
      // Catching up: stop at MAX_SYNC_BLOCKS and carry on next round. A competing branch must be compared
      // whole, so keep going until it outweighs ours, within hard limits on blocks and memory.
      while (from <= st.height && (blocks.length < MAX_SYNC_BLOCKS || !heavier()) && blocks.length < MAX_BRANCH_BLOCKS && bytes < MAX_SYNC_BYTES) {
        if (Date.now() > deadline) {
          // A peer dripping a block at a time would otherwise hold up syncing from everyone else.
          // (A very long competing branch can honestly take longer: give up on it without blame. A slow line that
          // did bring plenty keeps what it brought.)
          if (heavier() && blocks.length >= SYNC_BATCH) break;
          if (blocks.length < MAX_SYNC_BLOCKS) this.punishPeer(p, 20, 'sent its chain too slowly');
          else this.markFailure(p);
          return;
        }
        await new Promise((r) => setTimeout(r, Math.max(0, lastAsked + BLOCKS_PACE - Date.now())));
        lastAsked = Date.now();
        let raw: any;
        try {
          raw = await this.patiently(p.address, `/p2p/blocks?from=${from}&limit=${SYNC_BATCH}`, Math.min(deadline, Date.now() + 60_000));
        } catch (e) {
          if (!blocks.length || !heavier()) throw e;
          dropped = true; // keep what has been downloaded and checked
          break;
        }
        if (!Array.isArray(raw) || raw.length === 0) break;
        const firstHeight = fork + 1 + blocks.length;
        const checked = await checkBatch(raw.slice(0, SYNC_BATCH), prevHash, (headers) => {
          const at = (h: number) => (h < firstHeight ? headerAt(h) : headers[h - firstHeight]);
          const limit = Math.floor(Date.now() / 1000) + MAX_FUTURE_DRIFT;
          for (const [i, hd] of headers.entries()) {
            if (hd.bits !== retargetBits(firstHeight + i, at, this.chain.upgradeHeight)) return `wrong difficulty at block ${firstHeight + i}`;
            if (hd.time > limit) return LATER;
          }
          return null;
        });
        if ('problem' in checked) {
          if (checked.problem === LATER) {
            later = true;
            break;
          }
          if (checked.problem === MOVED) {
            if (blocks.length && heavier()) break;
            return this.movedOn(p);
          }
          this.punishPeer(p, 100, `sent an invalid block while syncing (${checked.problem})`);
          return;
        }
        if (!blocks.length && ours && checked.blocks[0]?.hash === ours) {
          this.punishPeer(p, 20, 'sent our own blocks as its branch'); // it said we split before them
          this.markFailure(p);
          return;
        }
        for (const b of checked.blocks) {
          blocks.push(b);
          branchWork += workForBits(b.header.bits);
        }
        bytes += checked.bytes;
        prevHash = Chain.hashOf(blocks.at(-1))!;
        from += checked.blocks.length;
        if (blind && !heavier() && blocks.length >= MAX_BLIND_BLOCKS) {
          this.punishPeer(p, 20, 'has a long competing branch but no headers to check it by');
          this.markFailure(p);
          return;
        }
      }
      if (later && !heavier()) {
        this.markFailure(p); // its newest blocks are dated ahead of our clock: try again shortly, no blame
        return;
      }
      if (blocks.length === 0) {
        if (later) this.markFailure(p);
        else this.punishPeer(p, 20, 'claimed a longer chain but sent no blocks');
        return;
      }
      const before = this.chain.height;
      if (!heavier()) {
        if (fair(branchWork)) return;
        if (from > st.height) this.punishPeer(p, 20, 'claimed more work than it delivered');
        else if (blocks.length >= MAX_BRANCH_BLOCKS || bytes >= MAX_SYNC_BYTES) {
          this.log(`${p.address} has a competing branch too big to compare in one go (${blocks.length} blocks); not switching`);
          this.markFailure(p); // our own limits stopped it: no blame
        } else {
          this.log(`${p.address} has a competing branch too long to compare in one go (${blocks.length} blocks); not switching`);
          this.punishPeer(p, 20, 'sent a long branch that never outweighed ours');
          this.markFailure(p);
        }
        return;
      }
      const fresh = this.stillNew(blocks);
      if (!fresh) return; // someone else brought them, or our chain moved on, while we were downloading: nobody's fault
      const r = this.chain.tryReorg(fresh, true);
      if (r.error) {
        if (r.invalid) this.punishPeer(p, 100, r.error);
        else if (r.later) this.markFailure(p); // dated ahead of our clock: try again shortly, no blame
        else if (/more work/.test(r.error) && !fair(branchWork)) this.punishPeer(p, 20, 'claimed more work than it delivered');
        return;
      }
      if (dropped && blocks.length < SYNC_BATCH) {
        // Hardly anything arrived. Let others go first, or a peer could hold us back by handing over a block at a time.
        p.stalls = (p.stalls ?? 0) + 1;
        p.syncAfter = Date.now() + Math.min(600_000, 15_000 * 2 ** p.stalls);
        this.punishPeer(p, 10, 'stalled while we synced from it');
      } else {
        p.stalls = 0;
        this.markAlive(p, st);
      }
      const reorg = r.disconnected ? `, replaced our last ${r.disconnected} block(s)` : '';
      const back = r.restored?.length ? `, ${r.restored.length} tx back in mempool` : '';
      this.log(`synced from ${p.address}: height ${before} → ${this.chain.height}${reorg}${back}`);
      this.broadcastBlock(this.chain.tip, p.address);
      for (const tx of r.restored ?? []) this.broadcastTx(tx);
    } catch {
      // It said it had more work, then didn't answer in time (or sent nonsense). Honest nodes rarely do this;
      // one that keeps doing it is holding up syncing from everyone else, and is soon banned.
      // One that didn't answer at all may just be a PC nobody can dial.
      if (there) this.punishPeer(p, 10, 'stalled while we synced from it');
      else { // but don't keep trying it at the expense of others
        p.stalls = (p.stalls ?? 0) + 1;
        p.syncAfter = Date.now() + Math.min(600_000, 5_000 * 2 ** p.stalls);
      }
      this.markFailure(p);
    } finally {
      this.syncing = false;
    }
  }

  // ---- for a PC nobody can dial ---------------------------------------------------

  /**
   * A peer that can dial us fetches what it's missing within seconds. One that stays behind can't, so it's handed over.
   * One block behind is normal while a new block travels, but not on the same block for several checks.
   */
  private noticeBehind(p: PeerState, st: any) {
    const less = typeof st.work === 'string' && /^\d{1,80}$/.test(st.work) && BigInt(st.work) < this.chain.totalWork;
    p.stuck = less && st.tipHash === p.tipBefore ? (p.stuck ?? 0) + 1 : 0;
    p.tipBefore = String(st.tipHash).slice(0, 64);
    p.behind = less && st.tipHash !== this.chain.tip.header.prevHash ? (p.behind ?? 0) + 1 : 0;
    if (p.behind >= 2 || p.stuck >= 2) void this.handOver(p);
  }

  /**
   * The last block we share with a peer. Its first answer is only rough far below our tip, as our list there has
   * gaps, so the gap it falls in is asked about again until none is left.
   */
  private async splitFrom(p: PeerState, st: any): Promise<number> {
    const { heightOf, blocks } = this.chain;
    const tip = heightOf.get(st.tipHash);
    if (tip !== undefined) return tip; // it's simply behind
    const ask = async (list: string[]) => {
      const { height } = await this.request(p.address, '/p2p/locate', { locator: list });
      if (!Number.isSafeInteger(height) || height < 0) throw new Error('bad locate reply');
      return height as number;
    };
    const list = this.chain.locator();
    const heights = list.map((h) => heightOf.get(h) ?? 0);
    let low = await ask(list);
    if (!heights.includes(low)) return low;
    let high = Math.min(...heights.filter((h) => h > low), this.chain.height + 1); // the lowest one it doesn't have
    for (let i = 0; i < 6 && high - low > 1; i++) {
      const step = Math.ceil((high - low) / 60);
      const between: number[] = [];
      for (let h = high - 1; h > low; h -= step) between.push(h);
      if (!blocks[high - 1]) break; // our own chain changed meanwhile: what we have will do
      const got = await ask([...between, low].map((h) => blocks[h].hash));
      if (got !== low && !between.includes(got)) break;
      high = Math.min(high, ...between.filter((h) => h > got));
      low = got;
    }
    return low;
  }

  /** Sends a peer the blocks it's missing, a batch at a time, until it has our chain. */
  async handOver(p: PeerState) {
    if (p.giving || Date.now() < (p.giveAfter ?? 0)) return;
    p.giving = true;
    const deadline = Date.now() + SYNC_DEADLINE;
    let given = 0;
    let has = -1; // the height it must share with us after what it last took
    let busy = 0;
    try {
      while (Date.now() < deadline) {
        const st = await this.request(p.address, '/p2p/status');
        const theirs = BigInt(st.work);
        if (theirs >= this.chain.totalWork) break;
        const fork = await this.splitFrom(p, st);
        if (fork >= this.chain.height) break;
        // It said it took them, but doesn't have them. It may have switched branch; or it wants us to send them for ever.
        if (fork < has) { p.gives = (p.gives ?? 0) + 1; break; }
        const blocks: Block[] = [];
        let bytes = 0;
        // A competing branch only counts once it has more work than theirs, so that much has to go in one piece.
        for (let h = fork + 1; h <= this.chain.height && blocks.length < MAX_HANDED && bytes < MAX_HANDED_BYTES; h++) {
          if (blocks.length >= (p.giveSize ?? SYNC_BATCH) && this.chain.work[h - 1] > theirs) break;
          blocks.push(this.chain.blocks[h]);
          bytes += 500 + (this.chain.txCountAt(h) - 1) * 7_200; // the reward isn't signed, so it's small
        }
        if (this.chain.work[fork + blocks.length] <= theirs) {
          this.log(`${p.address} is on another branch, too long to hand ours over in one go. Open this PC to the internet so it can fetch it`);
          p.giveAfter = Date.now() + 10 * 60_000;
          return;
        }
        try {
          await this.request(p.address, '/p2p/branch', { blocks });
        } catch (e: any) {
          if (e?.status !== 429 || ++busy > BUSY_RETRIES) throw e;
          await new Promise((r) => setTimeout(r, 1_500)); // then look again: someone else may have brought them by now
          continue;
        }
        given += blocks.length;
        p.lost = 0;
        if (p.giveSize) p.giveSize = Math.min(SYNC_BATCH, p.giveSize * 2);
        has = fork + blocks.length;
        await new Promise((r) => setTimeout(r, 100));
      }
      p.behind = p.stuck = 0;
      // Needing a lot of blocks happens once. A peer that keeps needing them waits longer each time.
      if (given >= SYNC_BATCH) p.gives = (p.gives ?? 0) + 1;
      p.giveAfter = Date.now() + Math.min(3_600_000, 10_000 * 2 ** Math.min(p.gives ?? 0, 10));
      if (given) this.log(`handed ${given} block(s) to ${p.address}, which can't fetch them from here`);
    } catch (e: any) {
      if (!e?.status) { // it broke off, perhaps because our line is slow: send less at once, and less often
        p.lost = (p.lost ?? 0) + 1;
        p.giveSize = Math.max(10, Math.floor((p.giveSize ?? SYNC_BATCH) / 2));
      }
      p.giveAfter = Date.now() + Math.min(600_000, 15_000 * 2 ** Math.min(p.lost ?? 0, 10)); // e.g. it's busy with someone else's
      if (e?.status && e.status !== 429 && e.status !== 409) this.log(`${p.address} didn't take our blocks: ${e.message}`);
    } finally {
      p.giving = false;
    }
  }

  /** A place for someone about to hand us blocks. False if there's none: they'd fill our memory. */
  private makeRoom(req: IncomingMessage, res: ServerResponse, ip: string): boolean {
    const key = senderKey(ip), net = subnetKey(ip);
    const all = [...this.handing.values()];
    if (this.handing.has(key) || (isPublicIp(ip) && all.filter((h) => h.net === net).length >= HANDING_PER_NET)) return false;
    if (all.length >= MAX_HANDING) {
      // The slowest gives way, so slow senders can't keep everyone else out. (Everyone gets a second to begin.)
      const rate = (h: { since: number; got: number }) => (h.got * 1000) / (Date.now() - h.since);
      const slow = all.filter((h) => !h.done && Date.now() - h.since > 1_000).sort((a, b) => rate(a) - rate(b))[0];
      if (!slow || rate(slow) >= HANDING_RATE) return false;
      slow.drop();
    }
    const place = { net, since: Date.now(), got: 0, done: false, drop: () => { leave(); req.socket.destroy(); } };
    const pace = setInterval(() => {
      const ms = Date.now() - place.since;
      if (place.done || ms < HANDING_GRACE || place.got >= (HANDING_DRIP * ms) / 1000) return;
      this.bans.punish(ip, 2, 'handed blocks over too slowly');
      place.drop();
    }, 1_000);
    const leave = () => { clearInterval(pace); if (this.handing.get(key) === place) this.handing.delete(key); };
    this.handing.set(key, place);
    res.once('close', leave);
    return true;
  }

  /** Keeps a request open with a peer, which it answers the moment it has a new block. Not needed if peers can dial us. */
  private async watch(p: PeerState) {
    if (p.watching || this.reach?.reachable || [...this.peers.values()].filter((x) => x.watching).length >= MAX_WATCHED) return;
    p.watching = true;
    try {
      while (this.peers.get(p.address) === p && this.usable(p) && !this.reach?.reachable) {
        const st = await this.request(p.address, `/p2p/next?tip=${this.chain.tip.hash}`);
        this.markAlive(p, st);
        const more = typeof st.work === 'string' && /^\d{1,80}$/.test(st.work) && BigInt(st.work) > this.chain.totalWork;
        if (more) await this.syncFrom(p);
        // Never a busy loop, whatever it answers; and if we still differ (it's behind, or we're syncing), give it a moment.
        await new Promise((r) => setTimeout(r, p.tipHash === this.chain.tip.hash ? 100 : 1_000));
      }
    } catch { /* the regular check every 5 seconds carries on, and starts this again */ } finally {
      p.watching = false;
    }
  }

  /** A short summary that changes when the waiting payments do. */
  private waitingDigest(): string {
    let last = '';
    for (const id of this.chain.mempool.keys()) last = id;
    return last && `${this.chain.mempool.size}:${last.slice(0, 16)}`;
  }

  /** Fetches payments waiting at a peer that we don't have: it can't send them if it can't dial us. */
  async fetchWaiting(p: PeerState, digest: unknown) {
    if (this.ticks % 12 === 0) p.looked = undefined; // one that didn't fit yet may fit now
    if (typeof digest !== 'string' || !digest || digest === p.looked || digest === this.waitingDigest()) return;
    if (p.height > this.chain.height + 5) return; // we're still catching up: we can't judge them yet
    p.looked = digest.slice(0, 100);
    const ids = await this.request(p.address, '/p2p/waiting');
    if (!Array.isArray(ids)) return;
    const missing = ids.slice(0, 10_000).filter((id) => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id) && !this.chain.mempool.has(id) && !this.chain.txIndex.has(id)).slice(0, 500);
    for (let i = 0; i < missing.length; i += FETCH_TXS) {
      const asked = new Set(missing.slice(i, i + FETCH_TXS));
      const txs = await this.request(p.address, '/p2p/waiting', { ids: [...asked] });
      if (!Array.isArray(txs)) return;
      for (const tx of txs.slice(0, FETCH_TXS)) {
        let id = '';
        try { id = txId(tx); } catch { /* malformed */ }
        if (!asked.has(id)) return this.punishPeer(p, 20, 'sent payments we did not ask for');
        const r = this.chain.submitTx(tx);
        if ('error' in r) {
          if (/signature|malformed|invalid|public key/i.test(r.error)) return this.punishPeer(p, 50, `bad transaction: ${r.error}`);
          continue;
        }
        (p.heard ??= new Set()).add(id); // it has this one
        this.broadcastTx(this.chain.mempool.get(r.txid)!, p.address);
      }
    }
  }

  /** Blocks handed to us by a node we can't dial. Checked exactly as if we had fetched them. */
  /**
   * What's left to add of blocks that were checked a while ago. Another node may have brought some of them meanwhile,
   * even past a checkpoint, and then the rest must be judged from where it now joins our chain. Null if it can't any more.
   */
  private stillNew(blocks: any[]): any[] | null {
    let known = 0;
    while (known < blocks.length && this.chain.heightOf.has(Chain.hashOf(blocks[known]) ?? '')) known++;
    const left = blocks.slice(known);
    if (!left.length) return left;
    const fork = this.chain.heightOf.get(left[0].header.prevHash);
    return fork === undefined || this.chain.reorgRefusal(fork) ? null : left;
  }

  private async takeBranch(raw: unknown, ip: string, sender?: string): Promise<{ status: number; body: unknown }> {
    const no = (status: number, error: string) => ({ status, body: { error } });
    if (!Array.isArray(raw) || !raw.length || raw.length > MAX_HANDED || !Chain.hashOf(raw[0])) {
      this.bans.punish(ip, 20, 'handed over something that is not blocks');
      return no(400, 'not a list of blocks');
    }
    // Nothing here waits for a sync from someone else: blocks are checked on their own, and the switch itself is one
    // step that looks at the work again. So a slow peer we're syncing from can't keep these out.
    {
      const chain = this.chain;
      // Another PC may have brought some of them already.
      let known = 0;
      while (known < raw.length && chain.heightOf.has(Chain.hashOf(raw[known]) ?? '')) known++;
      raw = (raw as unknown[]).slice(known);
      const blocks = raw as any[];
      if (!blocks.length) return { status: 200, body: { status: 'known', height: chain.height } };
      const prevHash = blocks[0]?.header?.prevHash;
      const fork = chain.heightOf.get(prevHash);
      if (fork === undefined) return no(409, 'these blocks do not follow on from ours');
      const refusal = chain.reorgRefusal(fork);
      if (refusal) {
        if (refusal.invalid) this.bans.punish(ip, 100, refusal.error);
        return no(409, refusal.error);
      }
      const LIGHT = 'no more work than our chain';
      const checked = await checkBatch(blocks, prevHash, (headers) => {
        const at = (h: number) => (h <= fork ? chain.blocks[h].header : headers[h - fork - 1]);
        const limit = Math.floor(Date.now() / 1000) + MAX_FUTURE_DRIFT;
        let work = chain.work[fork];
        for (const [i, hd] of headers.entries()) {
          if (hd.bits !== retargetBits(fork + 1 + i, at, chain.upgradeHeight)) return `wrong difficulty at block ${fork + 1 + i}`;
          if (hd.time > limit) return LATER;
          work += workForBits(hd.bits);
        }
        return work > chain.totalWork ? null : LIGHT;
      });
      if ('problem' in checked) {
        // Both can happen to an honest node: our chain grew meanwhile, or its clock is a little ahead of ours.
        if (checked.problem === LIGHT || checked.problem === LATER) return no(409, checked.problem);
        this.bans.punish(ip, 100, `handed over an invalid block (${checked.problem})`);
        return no(400, checked.problem);
      }
      const before = chain.height;
      const fresh = this.stillNew(checked.blocks);
      if (!fresh) return no(409, 'our chain changed meanwhile');
      if (!fresh.length) return { status: 200, body: { status: 'known', height: chain.height } };
      const r = chain.tryReorg(fresh, true);
      if (r.error) {
        if (r.invalid) this.bans.punish(ip, 100, r.error);
        return no(r.invalid ? 400 : r.later ? 503 : 409, r.error);
      }
      this.log(`handed over by ${sender ?? ip}: height ${before} → ${chain.height}${r.disconnected ? `, replaced our last ${r.disconnected} block(s)` : ''}`);
      this.broadcastBlock(chain.tip, sender);
      for (const tx of r.restored ?? []) this.broadcastTx(tx);
      return { status: 200, body: { status: 'accepted', height: chain.height } };
    }
  }

  /** Resolves when our tip isn't `tip` any more, the asker leaves, or time is up. */
  private async tipChange(tip: string, res: ServerResponse) {
    for (const until = Date.now() + NEXT_WAIT; this.chain.tip.hash === tip && !res.destroyed && Date.now() < until;) await new Promise((r) => setTimeout(r, 100));
  }

  /** Nodes heard from in the last minute, whichever side opened the connection. */
  connections(): number {
    return [...this.peers.values()].filter((p) => Date.now() - p.lastSeen < 60_000).length;
  }

  /**
   * An always-on public node that you added yourself: friends join through it instead of through us. Also while it's
   * away for a moment, or your home address would end up in a friend's package after all.
   */
  publicNode(): { address: string; connected: boolean } | null {
    const all = [...this.peers.values()].filter((p) => {
      const { host } = splitHostPort(p.address);
      return p.manual && p.isPublic && !isPrivateIp(host) && !isLoopback(host);
    }).map((p) => ({ address: p.address, connected: !p.failures && Date.now() - p.lastSeen < 60_000 }));
    return all.find((p) => p.connected) ?? all[0] ?? null;
  }

  private status(ip: string) {
    const chain = this.chain;
    return {
      chainId: CHAIN_ID, genesis: chain.blocks[0].hash, height: chain.height,
      tipHash: chain.tip.hash, work: chain.totalWork.toString(), nodeId: this.nodeId, yourIp: ip,
      upgradeHeight: chain.upgradeHeight, takes: 1, waiting: this.waitingDigest(), ...(this.opts.isPublic ? { public: true } : {}),
    };
  }

  /** The peer switched to another branch while we were downloading: ask again shortly. A little blame, so nobody can keep doing it. */
  private movedOn(p: PeerState) {
    this.punishPeer(p, 2, 'switched to another branch while we synced from it');
    p.stalls = (p.stalls ?? 0) + 1;
    p.syncAfter = Date.now() + Math.min(600_000, 2_500 * 2 ** p.stalls);
    this.markFailure(p);
  }

  // ---- incoming -----------------------------------------------------------------

  private answer(req: IncomingMessage, res: ServerResponse) {
    void this.handle(req, res).catch((e) => { if (res.headersSent) res.destroy(); else reply(res, 500, { error: String(e?.message ?? e) }); });
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const ip = callerIp(req);
    // "Home only": strangers can't even open a conversation. (Peers you dial yourself still work: we pull from them.)
    if (!this.allowInternet && isPublicIp(ip)) {
      req.socket.destroy();
      return;
    }
    // So the phone wallet's page can read a refusal, and say so instead of "can't reach your node".
    // Only for what that page uses: other pages have no business reading this node's peers.
    const url = new URL(req.url ?? '/', 'http://p2p');
    const forPages = url.pathname === '/p2p/tx' || url.pathname.startsWith('/wallet/api/');
    if (forPages) res.setHeader('access-control-allow-origin', '*');
    if (this.bans.isBanned(ip)) return reply(res, 403, { error: 'banned' }, true);
    // A web page can make its visitor's browser send things here. Whoever shares that visitor's address (perhaps a node)
    // mustn't be banned for it, so browsers get no points; they pay in speed instead, and can't hand over blocks.
    const browser = req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined;
    const blame = (points: number, reason: string) => { if (browser) this.limiter.charge(ip, points); else this.bans.punish(ip, points, reason); };
    const chainHeader = req.headers['x-groat-chain'];
    if (!this.limiter.take(ip, COST[url.pathname] ?? 1)) {
      // Only nodes say which chain they're on. Without that it may be a browser fetching pictures for a web page.
      if (!browser && chainHeader) this.bans.punish(ip, 1, 'too many requests');
      return reply(res, 429, { error: 'slow down' }, true);
    }
    // The phone wallet's permanent home is a web page on another address: let browsers read the public wallet API
    // and hand over signed payments. Nothing on this port uses cookies or logins, so any page may ask.
    if (forPages) {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST',
          'access-control-allow-headers': 'content-type', 'access-control-max-age': '600',
        });
        return void res.end();
      }
    }
    const busy = (this.active.get(ip) ?? 0) + 1;
    if (busy > PER_IP_REQUESTS) return reply(res, 429, { error: 'slow down' }, true);
    this.active.set(ip, busy);
    res.once('close', () => { const n = (this.active.get(ip) ?? 1) - 1; if (n > 0) this.active.set(ip, n); else this.active.delete(ip); });
    if (browser && ['/p2p/block', '/p2p/locate', '/p2p/branch', '/p2p/next', '/p2p/waiting'].includes(url.pathname)) return reply(res, 403, { error: 'for nodes only' }, true);
    if (this.opts.pages?.handle(req, res, url, { punish: blame })) return;
    if (req.headers['x-groat-node'] === this.nodeId) return reply(res, 409, { error: 'self' });
    // Old nodes don't send x-groat-chain; anything else must match.
    if (chainHeader !== undefined && chainHeader !== CHAIN_ID) return reply(res, 400, { error: `this node runs ${CHAIN_ID}` }, true);

    // Handed-over blocks are big: turned away before they're read if there's no room for them now.
    if (url.pathname === '/p2p/branch') {
      if (chainHeader !== CHAIN_ID) return reply(res, 400, { error: 'for nodes only' }, true);
      if (!this.makeRoom(req, res, ip)) return reply(res, 429, { error: 'slow down' }, true);
    }
    let body: any;
    if (req.method === 'POST') {
      const limit = BODY_LIMIT[url.pathname];
      if (!limit) return reply(res, 404, { error: 'not found' }, true);
      let cut = false;
      const hand = url.pathname === '/p2p/branch' ? this.handing.get(senderKey(ip)) : undefined;
      body = await readJson(req, limit, (n) => { if (hand) hand.got += n; }).catch((e) => { cut = e?.code === 'ECONNRESET'; return null; });
      if (cut) return; // the sender's connection dropped half-way: nobody's fault
      if (hand) {
        hand.done = true;
        this.limiter.charge(ip, hand.got / 100_000); // reading it held everyone else up for a moment
        req.socket.setTimeout(150_000); // checking the proof of work of thousands of blocks takes a small server a while
      }
      if (body === null) {
        blame(20, 'oversized or malformed request');
        return reply(res, 400, { error: 'bad request' }, true);
      }
    }
    const sender = chainHeader === CHAIN_ID ? this.registerInbound(req, ip) : undefined;
    const chain = this.chain;

    switch (`${req.method} ${url.pathname}`) {
      case 'GET /p2p/status':
        return reply(res, 200, this.status(ip));
      case 'GET /p2p/next': {
        const key = senderKey(ip);
        const mine = this.waiters.get(key) ?? 0;
        const all = [...this.waiters.values()].reduce((s, n) => s + n, 0);
        if (mine >= WAITERS_PER_IP || all >= MAX_WAITERS) return reply(res, 429, { error: 'slow down' });
        this.waiters.set(key, mine + 1);
        try { await this.tipChange(String(url.searchParams.get('tip')), res); } finally {
          const n = (this.waiters.get(key) ?? 1) - 1;
          if (n > 0) this.waiters.set(key, n); else this.waiters.delete(key);
        }
        return reply(res, 200, this.status(ip));
      }
      case 'GET /p2p/waiting':
        return reply(res, 200, [...chain.mempool.keys()]);
      case 'POST /p2p/waiting': {
        const ids: unknown[] = Array.isArray(body?.ids) ? body.ids.slice(0, FETCH_TXS) : [];
        const txs = ids.map((id) => chain.mempool.get(String(id))).filter((tx) => tx !== undefined);
        this.limiter.charge(ip, txs.length * 7_200 * BIG_REPLY);
        return reply(res, 200, txs);
      }
      case 'POST /p2p/branch': {
        const r = await this.takeBranch(body?.blocks, ip, sender);
        return reply(res, r.status, r.body);
      }
      case 'GET /p2p/reach': {
        // Dial the asker's own address back: tells it whether the internet can reach it.
        // Only ever the IP this request came from, so nobody can aim us at someone else.
        const port = Number(url.searchParams.get('port'));
        if (!Number.isInteger(port) || port < 1024 || port > 65535) return reply(res, 400, { error: 'bad port' });
        const target = ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`;
        let reachable = false;
        try {
          const r = await fetch(`http://${target}/p2p/status`, { headers: { 'x-groat-chain': CHAIN_ID }, redirect: 'error', signal: AbortSignal.timeout(5_000) });
          reachable = (await readCapped(r, 10_000))?.chainId === CHAIN_ID;
        } catch { /* not reachable */ }
        return reply(res, 200, { ip, port, reachable });
      }
      case 'GET /p2p/peers': {
        // Share peers that answered us recently: one that only ever calls us can't be dialled, so its address is
        // no use to anyone (and is somebody's home). Home-network addresses only go to home-network askers.
        const now = Date.now();
        const local = isPrivateIp(ip) || isLoopback(ip);
        return reply(res, 200, [...this.peers.values()]
          .filter((p) => now - (p.answered ?? 0) < 60_000 && (local || isPublicIp(splitHostPort(p.address).host)))
          .map((p) => p.address).slice(0, 32));
      }
      case 'POST /p2p/locate':
        return reply(res, 200, { height: chain.locate(body?.locator) });
      case 'GET /p2p/blocks': {
        const from = Math.max(0, Math.floor(Number(url.searchParams.get('from'))) || 0);
        const limit = Math.min(SYNC_BATCH, Math.max(1, Number(url.searchParams.get('limit')) || SYNC_BATCH));
        // Cap each reply at ~4 MB: full post-quantum blocks are up to ~0.5 MB each.
        const out: Block[] = [];
        let bytes = 0;
        let payments = 0;
        for (let h = from; h < chain.blocks.length && out.length < limit && bytes < 4_000_000; h++) {
          out.push(chain.blocks[h]);
          bytes += 300 + chain.txCountAt(h) * 7_200;
          payments += chain.txCountAt(h) - 1; // the reward isn't signed, so it's small
        }
        this.limiter.charge(ip, payments * 7_200 * BIG_REPLY); // paid after the fact: only the size tells the cost
        return reply(res, 200, out);
      }
      case 'GET /p2p/headers': {
        // Lets a node weigh our branch before downloading it (see syncFrom).
        const from = Math.max(1, Math.floor(Number(url.searchParams.get('from'))) || 1);
        const limit = Math.min(HEADER_BATCH, Math.max(1, Number(url.searchParams.get('limit')) || HEADER_BATCH));
        const out: BlockHeader[] = [];
        for (let h = from; h <= chain.height && out.length < limit; h++) out.push(chain.blocks[h].header);
        return reply(res, 200, out);
      }
      case 'POST /p2p/block': {
        const block = body?.block;
        const hash = Chain.hashOf(block);
        if (!hash) {
          this.bans.punish(ip, 50, 'malformed block');
          return reply(res, 400, { error: 'malformed block' });
        }
        if (this.seen.has(hash) || chain.heightOf.has(hash)) return reply(res, 200, { status: 'known' });
        if (block.header.prevHash === chain.tip.hash) {
          // Remembered only once valid: the id doesn't cover the block's contents, so a broken copy sent
          // first must not make us ignore the real block.
          let err: string | null;
          try { err = chain.addBlock(block); } catch (e: any) { err = `malformed block (${e?.message ?? e})`; }
          if (!err) this.remember(hash);
          if (err === SAVE_FAILED) return reply(res, 503, { error: err }); // our disk, not the sender's fault
          if (err) {
            // Dated ahead of our clock: whoever passed it on may have a clock a second faster than ours, and it did cost real
            // work, so nobody is blamed and it's fetched once it's due. Anything else is deliberate.
            if (err !== FUTURE_BLOCK) this.bans.punish(ip, 100, `invalid block: ${err}`);
            return reply(res, 400, { error: err });
          }
          this.log(`block #${chain.height} from ${sender ?? ip}`);
          this.broadcastBlock(chain.tip, sender);
          return reply(res, 200, { status: 'accepted' });
        }
        // Doesn't build on our tip: we're behind or on a fork. Pull the peer's chain, but only for a block with
        // real proof of work (checked off the main thread), and not more than once per peer every 30 seconds.
        // "Real" is ours to judge: the difficulty is the sender's own claim, and one easier than the rules ever
        // allow would let every hash through for free.
        if (bitsToTarget(block.header.bits) > MAX_TARGET || bitsToTarget(block.header.bits) === 0n) {
          this.bans.punish(ip, 50, 'block with an impossible difficulty');
          return reply(res, 400, { error: 'impossible difficulty' });
        }
        // Far easier than our own chain: it can't be the tip of a chain that beats ours any time soon. It's ignored without
        // blame (the regular check every 5 seconds still finds a chain that really has more work).
        if (workForBits(block.header.bits) * STRAY_BLOCK_EASE < workForBits(chain.tip.header.bits)) return reply(res, 200, { status: 'ignored' });
        if (!meetsTarget((await powHashAsync(block.header)).toString('hex'), block.header.bits)) {
          this.bans.punish(ip, 50, 'block without valid proof of work');
          return reply(res, 400, { error: 'block does not meet its target' });
        }
        this.remember(hash);
        const p = sender ? this.peers.get(sender) : undefined;
        // (One that has never answered us can't be asked. If it has a better chain, it hands that over.)
        if (p?.answered && Date.now() - (this.syncTriggered.get(p.address) ?? 0) > 30_000) {
          this.syncTriggered.set(p.address, Date.now());
          if (this.syncTriggered.size > 500) this.syncTriggered.delete(this.syncTriggered.keys().next().value!);
          void this.syncFrom(p);
        }
        return reply(res, 200, { status: 'syncing' });
      }
      case 'POST /p2p/tx': {
        let id = '';
        try { id = body?.tx ? txId(body.tx) : ''; } catch { /* malformed */ }
        if (!id) {
          blame(50, 'malformed transaction');
          return reply(res, 400, { error: 'malformed transaction' });
        }
        // One we took and later dropped (its coins were spent elsewhere) may be good again, so it's looked at afresh.
        const dropped = this.seen.has(id) && !chain.mempool.has(id) && !chain.txIndex.has(id);
        if (this.seen.has(id) && !dropped) return reply(res, 200, { status: 'known' });
        const r = chain.submitTx(body.tx);
        // Remembered only once accepted: the id doesn't cover the signature, so a copy with a broken
        // signature sent first must not make us ignore the real payment.
        if (!('error' in r)) this.remember(id);
        if ('error' in r) {
          // Bad signatures are deliberate; "already spent" or "mempool full" happen to honest nodes too, and anyone could
          // set two nodes against each other by sending them payments that clash.
          if (!dropped) blame(/signature|malformed|invalid|public key/i.test(r.error) ? 50 : 0, `bad transaction: ${r.error}`);
          return reply(res, 400, r);
        }
        this.broadcastTx(chain.mempool.get(r.txid)!, sender);
        return reply(res, 200, { status: 'accepted' });
      }
      default:
        return reply(res, 404, { error: 'not found' }, true);
    }
  }

  /** Learns the dial-back address of whoever is talking to us (same rules as gossip). */
  private registerInbound(req: IncomingMessage, ip: string): string | undefined {
    const port = Number(req.headers['x-groat-port']);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !ip) return undefined;
    const address = ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`;
    const known = this.peers.get(address);
    if (known) {
      // Heard from it. Its back-off stays: otherwise a peer that stalls our syncing could reset it with any request.
      known.lastSeen = Date.now();
      return address;
    }
    return this.addPeer(address, { source: 'network', sourceIp: ip, inbound: true }) ?? undefined;
  }
}

/** Links each block to the one before and checks its proof of work (in parallel). Returns a problem or null. */
/**
 * Checks a batch of synced blocks: each links to the last, carries a real difficulty, and meets its proof of
 * work. Returns copies holding only the fields a block has (so a peer can't pad blocks with junk that fills
 * our memory while the rest downloads), and roughly how many bytes they hold.
 */
export async function checkBatch(
  batch: any[], prevHash: string, checkHeaders?: (headers: BlockHeader[]) => string | null,
): Promise<{ blocks: Block[]; bytes: number } | { problem: string }> {
  const blocks: Block[] = [];
  let bytes = 0;
  for (const raw of batch) {
    const hash = Chain.hashOf(raw);
    if (!hash) return { problem: 'malformed block' };
    if (raw.header.prevHash !== prevHash) return { problem: blocks.length ? 'blocks out of order' : MOVED };
    // Without this, "difficulty" bits above the easiest allowed target make every hash pass for free.
    if (bitsToTarget(raw.header.bits) > MAX_TARGET) return { problem: 'difficulty below the minimum' };
    if (!Array.isArray(raw.txs) || raw.txs.length < 1 || raw.txs.length > MAX_TXS_PER_BLOCK) return { problem: 'bad transaction count' };
    const { version, merkleRoot, time, bits, nonce } = raw.header;
    const txs = raw.txs.map(normalizeTx);
    for (const t of txs) bytes += 120 + (t.from?.length ?? 0) + (t.to?.length ?? 0) + (t.memo?.length ?? 0) + (t.sig?.length ?? 0) + (t.step?.length ?? 0);
    blocks.push({ height: 0, hash, header: { version, prevHash, merkleRoot, time, bits, nonce }, txs });
    prevHash = hash;
  }
  // Cheap checks first (difficulty, clock): a bad batch is turned away before any proof of work is computed.
  const problem = checkHeaders?.(blocks.map((b) => b.header));
  if (problem) return { problem };
  // One block first, then a few at a time, so made-up ones are turned away for the price of a hash or a few.
  const pow: Buffer[] = [];
  while (pow.length < blocks.length) {
    const some = blocks.slice(pow.length, pow.length ? pow.length + 32 : 1);
    const hashes = await Promise.all(some.map((b) => powHashAsync(b.header)));
    if (hashes.some((h, i) => !meetsTarget(h.toString('hex'), some[i].header.bits))) return { problem: 'proof of work does not meet the target' };
    pow.push(...hashes);
  }
  return { blocks, bytes };
}

function reply(res: ServerResponse, status: number, body: unknown, close = false) {
  const text = JSON.stringify(body); // first: it may read old payments from disk, and that can fail
  res.writeHead(status, { 'content-type': 'application/json', ...(close ? { connection: 'close' } : {}) });
  res.end(text);
}

async function readJson(req: IncomingMessage, limit: number, onData: (bytes: number) => void = () => {}): Promise<any> {
  if (Number(req.headers['content-length'] ?? 0) > limit) throw new Error('body too large');
  const chunks: Buffer[] = [];
  let size = 0;
  const late = limit > 1_000_000 ? undefined : setTimeout(() => req.socket.destroy(), 60_000);
  try {
    for await (const c of req) {
      size += c.length;
      onData(c.length);
      if (size > limit) throw new Error('body too large');
      chunks.push(c);
    }
  } finally {
    clearTimeout(late);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

/** Reads a peer's reply, giving up past `limit` bytes. */
async function readCapped(res: Response, limit: number): Promise<any> {
  if (Number(res.headers.get('content-length') ?? 0) > limit) throw new Error('reply too large');
  const reader = res.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error('reply too large');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
}
