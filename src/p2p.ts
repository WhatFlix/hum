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
//   - at most 2 peers per network (/24) and 4 per wider range (/16), at most half of all strangers from those who came to us,
//     only a few untried addresses from any one source, and nobody who has answered makes way for a newcomer who hasn't,
//     so one attacker can't take every slot (an "eclipse" attack)
//   - the peers that have answered us for longest ("anchors") are kept, also across restarts
//   - peers' chains are compared with ours, and the owner is told when they differ (never on a peer's word alone: only
//     when about half as much mining went into its chain as into ours, or more, twice in a row) or there's only one to compare with
//   - syncing checks every block's proof of work in batches before downloading more, so a peer
//     that lies about having a longer chain wastes at most one batch of our time before it's banned
//   - who may sync with us next is drawn at random, never queued for, and peers you added don't wait for strangers (see syncFrom);
//     the newest few blocks are fetched beside those turns, so nobody who holds one keeps us behind (see besides)
//   - a long branch is put together on disk from one peer alone, so nobody can spoil or wipe another's (see fetchLong)
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, truncateSync } from 'node:fs';
import { appendDurable, appendFrom, linesOf, readJsonSafe, removeQuietly, writeFileAtomic } from './safefile.ts';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { CHAIN_ID, MAX_FUTURE_DRIFT, MAX_PEERS, MAX_STRANGERS, MAX_TARGET, MAX_TXS_PER_BLOCK } from './config.ts';
import { blockLines, blockProblem, BRANCHES, Chain, earliestTime, FUTURE_BLOCK, retargetBits, SAVE_FAILED } from './chain.ts';
import { bitsToTarget, meetsTarget, powHashAsync, workForBits, type Block, type BlockHeader } from './block.ts';
import { normalizeTx, txId, type Tx } from './tx.ts';
import { BanList, callerIp, cleanIp, dialable, isLoopback, isPrivateIp, isPublicIp, rangeKey, RateLimiter, senderKey, splitHostPort, subnetKey } from './netguard.ts';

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
  /** the work it said it has, at its last answer */
  work?: bigint;
  /** turns in a row that brought nothing useful, and when it may have another (see syncFrom) */
  stalls?: number;
  syncAfter?: number;
  /** it has a turn, or a small catch-up beside the turns, under way; and when it may have the next small one (see besides) */
  asked?: boolean;
  smallAfter?: number;
  /** where its branch leaves our chain, if it's weighed and only waits for a place on the disk (see fill) */
  ready?: Branch;
  /** when it last answered something we asked: only such peers are passed on to others */
  answered?: number;
  /** when it first answered us (kept across restarts): the longest-serving ones are our anchors */
  since?: number;
  /** the wider network of whoever told us about it */
  from?: string;
  /** its chain differs from ours since block `fork`, well below both tips (checked, see compare); `at` and `seen`: when we first and last found that */
  split?: { fork: number; at: number; seen: number; height: number; heavier: boolean };
  /** how far we've got with weighing its branch */
  weighed?: Branch;
  /** the highest header of its branch that we checked, and when we last got further than that */
  weighedTo?: number;
  weighedAt?: number;
  comparing?: boolean;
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
  /** our address on the internet, as it sees it */
  seesUs?: string;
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
  /** Built-in starting addresses. One that the owner took off the list stays off (see forget). */
  seeds: string[];
  /** Addresses given on the command line. */
  peers?: string[];
  /** An always-on node for anyone to join through: tells peers so. */
  isPublic?: boolean;
  /** Called if the port can't be used. */
  deaf?: () => void;
  /** Extra public pages on this port (the pocket wallet, see pocket.ts). Returns true if it answered. */
  pages?: { handle(req: IncomingMessage, res: ServerResponse, url: URL, ctx: { punish(points: number, reason: string): void }): boolean };
}

const PEER_RE = /^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\]):\d{1,5}$/;
const SYNC_BATCH = 500;
/** Headers per request when weighing a competing branch before downloading it (about 250 bytes each). */
const HEADER_BATCH = 2_000;
const MAX_SYNC_BLOCKS = 5_000; // per turn when simply catching up
const MAX_SYNC_BYTES = 256_000_000;
/** A longer branch is put together with adopt, which doesn't hold it in memory. */
const MAX_BRANCH_BLOCKS = 20_000;
/** How long one turn may keep us from other peers: nothing new is asked after this, and no answer waited for beyond half as long again. */
const TURN = 30_000;
/** How long weighing a branch for the warning about a different chain may take. It carries on where it was the next time. */
const WEIGH_TURN = 60_000;
/** A turn shorter than this did no harm; and how long a peer sits out after a bad one, doubled each time, at most (friends, others). */
const QUICK = 5_000;
const MAX_REST = [60_000, 600_000];
/** Small catch-ups beside the turns (see besides): how many at once, one begun how often, how far ahead a peer may be, and blocks from each. */
const MAX_SMALL = 4;
const SMALL_PACE = 1_000;
const SMALL_BLOCKS = 60;
/** Headers of each batch, picked at random, whose proof of work is checked before the rest is believed. (With 8, one in fifty got by with a third unmined.) */
const HEADER_SAMPLE = 32;
/** Headers kept while going through a branch: more than any difficulty rule looks back. */
const KEEP_HEADERS = 64;
const PER_SUBNET = 2;
/** Learned peers per wider network (/16), and per PC at home (several nodes can run on one). */
const PER_RANGE = 4;
const PER_HOME_PC = 4;
/** Learned peers that came to us, rather than being told about by others: anybody can knock as often as they like. */
const MAX_CAME = MAX_STRANGERS / 2;
/** Addresses that never answered yet, from any one source: a liar can name thousands. */
const PER_SOURCE = 8;
/** Learned peers never dropped for a newcomer, and how long one may be away before it's forgotten. */
const ANCHORS = 8;
const FORGET_PROVEN = 7 * 24 * 3_600_000;
/** How far below both tips a peer's chain is compared with ours: ordinary forks are settled by then. */
const COMPARE_DEPTH = 12;
/** A peer's chain has to differ for this long before it's worth mentioning. */
const SPLIT_LASTS = 90_000;
/** And it's forgotten when it couldn't be checked again for this long (it's tried every 20 s). */
const SPLIT_KEPT = 2 * 60_000;
/** Blocks downloaded since the start stay on trial (see Chain.trialFrom) until we've been level with others for this long. */
const TRIAL = 3_600_000;
/** Turns a peer that claims more work may waste before that hour no longer waits for it: an honest one's line may drop in its first. */
const FAIR_TURNS = 3;
/** How long the trial waits for a peer that was just heard from, or for others to turn up after a start, a sleep or a dropped line. */
const LOOK_ROUND = TRIAL / 6;
/** The longest a peer that doesn't answer is left alone: shorter while that wait may end the trial, or one that is back would be asked too late. */
const RETRY_MOST = 5 * 60_000;
const RETRY_ON_TRIAL = LOOK_ROUND / 10;
const SYNC_DEADLINE = 5 * 60_000; // handing blocks over for longer than this is abandoned
/** Branches put together on disk at once, one per peer: from strangers, and from peers you added yourself. */
const MAX_LONG = 4;
const MAX_LONG_FRIENDS = 2;
/** What a peer has to bring a second (blocks and KB together) to keep a place that others want, and for how long it may bring nothing. */
const LONG_RATE = 50;
const LONG_GRACE = 30_000;
/** Blocks of a branch from before a restart that are checked at a time: what a damaged one costs at most. */
const KEPT_BATCH = 100;
const amount = (blocks: number, bytes: number) => blocks + bytes / 1000;
/** Beyond this much together, the branch that has got least far is dropped, until one is left. Forgotten when idle for LONG_IDLE. */
const MAX_LONG_BYTES = 4_000_000_000;
const LONG_IDLE = 3_600_000;
/** Disk space a download never touches, so that our own blocks and wallet can always be saved. */
const KEEP_FREE = 500_000_000;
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
const PER_RANGE_CONNECTIONS = 48;
/** Requests one sender may have open at once. Visitors through the tunnel all share its connections, so they're counted here. */
const PER_IP_REQUESTS = 16;
/** Blocks taken from a competing branch whose headers can't be checked first (a peer from before 1.0). */
const MAX_BLIND_BLOCKS = 500;
/** A block that doesn't build on our tip must be at most this many times easier than our tip to make us look at its branch. */
const STRAY_BLOCK_EASE = 64n;
/** Request body caps by route: everything but a block is small. */
// A full block (64 payments of about 7.5 KB) is about 0.5 MB: twice that is plenty.
const BODY_LIMIT: Record<string, number> = { '/p2p/block': 1_000_000, '/p2p/tx': 32_000, '/p2p/locate': 16_000, '/p2p/branch': 6_000_000, '/p2p/waiting': 16_000 };
const REPLY_LIMIT = { blocks: 8_000_000, small: 20_000, other: 1_000_000 };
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

/** How long an answer may take, in milliseconds. */
export const waitFor = (path: string, until = Infinity) => Math.max(1, Math.min(until - Date.now(),
  path.startsWith('/p2p/block') ? 30_000 : path === '/p2p/branch' ? 240_000 : path.startsWith('/p2p/next') ? NEXT_WAIT + 5_000 : path.startsWith('/p2p/headers') ? 15_000 : 5_000));

/** A branch that leaves our chain after block `root`, followed up to height `at`, without keeping its blocks. */
interface Branch { root: string; fork: number; at: number; tip: string; work: bigint; recent: BlockHeader[] }

/** A peer's branch being put together on disk (see fetchLong). From `due` on it's too slow to keep a place that others want. */
interface Long { p: PeerState; branch: Branch; file: string; bytes: number; due: number; used: number; run?: Promise<void> }

const workOf = (st: any): bigint | null => (typeof st?.work === 'string' && /^\d{1,80}$/.test(st.work) ? BigInt(st.work) : null);

/** Blocks on trial from a height on (see P2P.gather). Times in ms. */
interface Trial { from: number; level: number; ran: number }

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
  /** Whose turn is under way: one of a stranger, and one of a peer you added yourself (true). See syncFrom. */
  private readonly turns = new Set<boolean>();
  private readonly long = new Map<PeerState, Long>();
  private small = 0; // small catch-ups under way, and whether more are being given out (see besides)
  private drawing = false;
  private pace = BLOCKS_PACE; // (tests are in more of a hurry)
  private readonly handing = new Map<string, { net: string; since: number; got: number; done: boolean; drop: () => void }>(); // who is handing us blocks
  private readonly waiters = new Map<string, number>(); // /p2p/next requests being held, per sender
  /** When a block from each peer last made us sync (so that a flood of such blocks can't). */
  private readonly syncTriggered = new Map<string, number>();
  private ticks = 0;
  private readonly started = Date.now();
  /** "Open to the internet" switch: when off, connections from outside your home network are refused. */
  allowInternet = false;
  private stableV6: string[] = [];
  /** Addresses the owner took off the list. */
  readonly removed = new Set<string>();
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
      for (const p of [...this.peers.values()]) if (!p.manual && senderKey(splitHostPort(p.address).host) === ip) this.peers.delete(p.address);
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

  private firstPeers() {
    this.loadPeers();
    for (const s of this.opts.seeds) if (!this.removed.has(normalizePeer(s) ?? '')) this.addPeer(s, { source: 'manual' });
    for (const s of this.opts.peers ?? []) this.addPeer(s, { source: 'manual' });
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
    this.resumeTrial();
    this.firstPeers();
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
    const wide = new Map<string, number>(); // and per wider range (/16, or /32), where rented servers sit together
    this.server.on('connection', (socket) => {
      const ip = cleanIp(socket.remoteAddress ?? '');
      if (!this.allowInternet && isPublicIp(ip)) { socket.destroy(); return; }
      const key = senderKey(ip);
      const net = subnetKey(ip), range = rangeKey(ip);
      const n = (open.get(key) ?? 0) + 1, k = (near.get(net) ?? 0) + 1, r = (wide.get(range) ?? 0) + 1;
      if (!isLoopback(ip) && (n > PER_IP_CONNECTIONS || (isPublicIp(ip) && (k > PER_NET_CONNECTIONS || r > PER_RANGE_CONNECTIONS)))) { socket.destroy(); return; }
      open.set(key, n);
      near.set(net, k);
      wide.set(range, r);
      const less = (map: Map<string, number>, id: string) => { const m = (map.get(id) ?? 1) - 1; if (m > 0) map.set(id, m); else map.delete(id); };
      socket.once('close', () => { less(open, key); less(near, net); less(wide, range); });
    });
    let host = this.opts.host;
    const listen = () => this.server!.listen(this.opts.port, host);
    this.server.on('listening', () => this.log(`listening on ${host}:${this.opts.port}`));
    this.server.on('error', (e: NodeJS.ErrnoException) => {
      // '::' takes IPv4 and IPv6, but a computer with IPv6 switched off refuses it: IPv4 alone still works there.
      if (host === '::' && (e.code === 'EAFNOSUPPORT' || e.code === 'EADDRNOTAVAIL')) { host = '0.0.0.0'; listen(); return; }
      this.log(`cannot listen on ${host}:${this.opts.port}: ${e.message}`);
      this.opts.deaf?.();
    });
    listen();
    setInterval(() => this.tick(), 5_000);
    setTimeout(() => this.tick(), 500);
  }

  private loadPeers() {
    if (!existsSync(this.peersFile)) return;
    const now = Date.now();
    const time = (t: unknown) => (typeof t === 'number' && t > 0 && t <= now ? t : undefined);
    try {
      // older files were a plain list of addresses (all added by you)
      const saved = readJsonSafe<any[]>(this.peersFile, []).value.filter(Boolean).map((e) => (typeof e === 'string' ? { address: e, manual: true } : e));
      for (const e of saved) if (e.removed === true && typeof e.address === 'string') this.removed.add(e.address);
      // Longest-serving first: they get the places.
      for (const e of saved.filter((x) => !x.removed).sort((x, y) => (time(x.since) ?? now) - (time(y.since) ?? now))) {
        const a = this.addPeer(e.address, e.manual ? { source: 'manual' } : { source: 'network', sourceIp: '127.0.0.1', inbound: e.inbound === true }, false);
        const p = a && this.peers.get(a);
        if (!p) continue;
        if (e.public) p.isPublic = true;
        if (typeof e.from === 'string') p.from = e.from;
        p.since = time(e.since);
        p.answered = time(e.answered);
      }
    } catch { /* corrupt file: start without saved peers */ }
  }

  /**
   * Remembers a peer. `source` says who told us about it: you (manual) or the network, in which
   * case only safe addresses are accepted (see dialable) and the peer may be evicted later.
   */
  addPeer(address: unknown, opts: { source: 'manual' | 'network'; sourceIp?: string; inbound?: boolean }, save = true): string | null {
    const a = normalizePeer(address);
    if (!a || this.selfAddresses.has(a)) return null;
    if (opts.source === 'manual' && this.removed.delete(a) && save) this.savePeers();
    const known = this.peers.get(a);
    if (known) {
      if (opts.source === 'manual' && !known.manual) { known.manual = true; known.inbound = false; this.savePeers(); }
      return a;
    }
    if (!dialable(a, opts.source, opts.sourceIp)) return null;
    const host = splitHostPort(a).host;
    // From our own file (sourceIp 127.0.0.1) or a PC at home: no single source to be wary of.
    const told = opts.source === 'network' && !opts.inbound ? opts.sourceIp : undefined;
    const from = told && !isPrivateIp(told) && !isLoopback(told) ? rangeKey(told) : undefined;
    if (opts.source === 'network') {
      if (this.bans.isBanned(host)) return null;
      const learned = [...this.peers.values()].filter((p) => !p.manual);
      const like = (key: (ip: string) => string) => learned.filter((p) => key(splitHostPort(p.address).host) === key(host)).length;
      if (isPublicIp(host) ? like(subnetKey) >= PER_SUBNET || like(rangeKey) >= PER_RANGE : like(cleanIp) >= PER_HOME_PC) return null;
      if (from && learned.filter((p) => !p.since && p.from === from).length >= PER_SOURCE) return null;
      const stranger = (p: PeerState) => isPublicIp(splitHostPort(p.address).host);
      const full = (which: (p: PeerState) => boolean, most: number) => learned.filter(which).length >= most && !this.evictOne(which);
      if (isPublicIp(host) && ((opts.inbound && full((p) => p.inbound && stranger(p), MAX_CAME)) || full(stranger, MAX_STRANGERS))) return null;
    }
    if (this.peers.size >= MAX_PEERS && !this.evictOne(() => true, opts.source === 'manual')) return null;
    this.peers.set(a, { address: a, height: 0, tipHash: '', lastSeen: 0, failures: 0, nextTry: 0, inbound: !!opts.inbound, manual: opts.source === 'manual', ...(from ? { from } : {}) });
    if (save) this.savePeers();
    return a;
  }

  /** The learned peers that have been answering us for longest, one per wider network, unless away for a week. */
  private anchors(): Set<PeerState> {
    const ranges = new Set<string>();
    const out = new Set<PeerState>();
    for (const p of [...this.peers.values()].filter((x) => !x.manual && x.since && Date.now() - (x.answered ?? 0) < FORGET_PROVEN).sort((x, y) => x.since! - y.since!)) {
      const range = rangeKey(splitHostPort(p.address).host);
      if (ranges.has(range)) continue;
      ranges.add(range);
      out.add(p);
      if (out.size >= ANCHORS) break;
    }
    return out;
  }

  /**
   * Makes room by dropping a learned peer that has shown to be no use: one that never answered, or hasn't for a while.
   * One that works is only ever dropped for a peer you add yourself (`must`): the newest of them.
   */
  private evictOne(which: (p: PeerState) => boolean = () => true, must = false): boolean {
    const keep = this.anchors();
    const all = [...this.peers.values()].filter((p) => !p.manual && which(p));
    const spare = all.filter((p) => !keep.has(p));
    const oldest = (x: PeerState, y: PeerState) => (x.answered ?? 0) - (y.answered ?? 0);
    const newest = (x: PeerState, y: PeerState) => (y.since ?? Infinity) - (x.since ?? Infinity) || 0;
    const victim = spare.filter((p) => !p.since && p.failures).sort((x, y) => y.failures - x.failures)[0]
      ?? spare.filter((p) => p.since && p.failures > 2 && Date.now() - (p.answered ?? 0) > 30 * 60_000).sort(oldest)[0]
      ?? (must ? spare.sort(newest)[0] ?? all.sort(newest)[0] : undefined);
    if (!victim) return false;
    this.peers.delete(victim.address);
    return true;
  }

  removePeer(address: string) {
    this.peers.delete(address);
    this.savePeers();
  }

  /** The owner takes a peer off the list. A built-in starting address then stays off, until they add it again. */
  forget(address: string) {
    if (normalizePeer(address) === address) this.removed.add(address);
    if (this.removed.size > 200) this.removed.delete(this.removed.values().next().value!);
    this.removePeer(address);
  }

  private savePeers() {
    try {
      writeFileAtomic(this.peersFile, JSON.stringify([...[...this.peers.values()].map((p) => ({ address: p.address, manual: p.manual, ...(p.inbound ? { inbound: true } : {}), ...(p.from ? { from: p.from } : {}), ...(p.isPublic ? { public: true } : {}), ...(p.since ? { since: p.since, answered: p.answered } : {}) })), ...[...this.removed].map((address) => ({ address, removed: true }))], null, 2));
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

  private async request(address: string, path: string, body?: unknown, until = Infinity): Promise<any> {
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
      signal: AbortSignal.timeout(waitFor(path, until)),
    });
    const said = Date.parse(res.headers.get('date') ?? '');
    const known = this.peers.get(address);
    if (known && said) known.clock = (said - Date.now()) / 1000;
    // Never trust a peer to send a sensible amount of data.
    const json: any = await readCapped(res, path.startsWith('/p2p/blocks') ? REPLY_LIMIT.blocks : /^\/p2p\/(status|next|locate|reach)/.test(path) ? REPLY_LIMIT.small : REPLY_LIMIT.other);
    if (res.status === 409 && json?.error === 'self') {
      this.selfAddresses.add(address); // we dialled our own node; never add it again
      this.removePeer(address);
      throw new Error('connected to self');
    }
    if (!res.ok) throw Object.assign(new Error(json?.error ?? `HTTP ${res.status}`), { status: res.status });
    return json;
  }

  /** request(), for a download: a peer that asks us to slow down is waited for, not blamed. Over soon after `deadline`, whatever it does. */
  private async patiently(address: string, path: string, deadline: number, body?: unknown): Promise<any> {
    for (let tries = 0; ; tries++) {
      try {
        return await this.request(address, path, body, deadline + TURN / 2);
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
    p.nextTry = Date.now() + Math.min(this.chain.trialFrom === null ? RETRY_MOST : RETRY_ON_TRIAL, 2_000 * 2 ** Math.min(p.failures, 8));
  }

  private markAlive(p: PeerState, status: any) {
    if (p.failures) p.heard = undefined; // it may have restarted and forgotten what it was waiting to confirm
    p.failures = 0;
    p.nextTry = 0;
    p.lastSeen = p.answered = Date.now();
    if (!p.since) { p.since = p.answered; if (!p.manual) this.savePeers(); }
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
    if (!this.connections()) this.aloneAt = now;
    for (const p of [...this.peers.values()]) {
      // Learned peers that never answered in half an hour are forgotten, others after a week: our own line may be down.
      if (!p.manual && p.failures >= 6 && now - Math.max(p.lastSeen, this.started) > 30 * 60_000 && now - (p.answered ?? 0) > FORGET_PROVEN) this.peers.delete(p.address);
    }
    if (this.ticks % 120 === 0) this.savePeers();
    for (const l of this.long.values()) {
      if (this.useless(l) || (!l.run && now - l.used > LONG_IDLE)) this.drop(l);
    }
    this.gather(now);
    if (this.chain.trialFrom !== null && this.settled(now)) { this.chain.trialFrom = null; this.clearKept(); }
    this.keepTrial();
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
          if (typeof st.yourIp === 'string') this.voteIp(p, st.yourIp);
          await this.syncIfBetter(p, st);
          if (this.ticks % 12 === 3 || (p.split && this.ticks % 4 === 0)) await this.compare(p, st).catch(() => {});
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

  private async syncIfBetter(p: PeerState, st: any) {
    p.work = workOf(st) ?? 0n;
    const l = this.long.get(p);
    let mine = l && !l.run && p.work > this.chain.totalWork ? this.syncFrom(p) : undefined; // its line dropped: it carries on
    const next = this.turns.has(p.manual) ? undefined : this.pick(this.wanting(p.manual).filter((q) => !q.asked && !this.isReady(q)));
    const turn = next && this.syncFrom(next);
    if (next === p) mine = turn; // (nobody's own business waits for somebody else's turn)
    this.fill(p.manual);
    void this.besides();
    await mine;
  }

  /**
   * The newest blocks, beside the turns: otherwise a few liars who hold those one after another would keep a node that nobody
   * can dial some twenty blocks behind. Every second, for as long as a stranger says it's a little ahead of us, one such
   * stranger is drawn by lot and asked for a few blocks, if fewer than MAX_SMALL are being asked. That's over within 5 seconds,
   * and whoever brought nothing isn't asked again for another 5. (Friends have a turn that no stranger can hold.)
   */
  private async besides() {
    if (this.drawing) return;
    this.drawing = true;
    for (let some: PeerState[]; (some = this.near()).length; ) {
      await new Promise((r) => setTimeout(r, SMALL_PACE)); // (usually a turn has them by then)
      some = this.near();
      if (some.length && this.small < MAX_SMALL) void this.smallCatchUp(this.pick(some)!);
    }
    this.drawing = false;
  }
  private near(): PeerState[] {
    return this.wanting(false, 'smallAfter').filter((p) => !p.asked && p.height <= this.chain.height + SYNC_BATCH);
  }

  /** Up to SMALL_BLOCKS from a peer whose chain goes on from our tip or split off just below it. Checked like blocks handed to us. */
  private async smallCatchUp(p: PeerState) {
    const { chain } = this, until = Date.now() + QUICK;
    let got = false;
    this.small++;
    p.asked = true;
    try {
      const height = (await this.request(p.address, '/p2p/locate', { locator: chain.locator() }, until))?.height;
      if (Number.isSafeInteger(height) && height >= chain.height - COMPARE_DEPTH && height <= chain.height) {
        const raw = await this.request(p.address, `/p2p/blocks?from=${height + 1}&limit=${SMALL_BLOCKS}`, undefined, until);
        if (Array.isArray(raw) && raw.length) got = (await this.takeBranch(raw.slice(0, SMALL_BLOCKS), splitHostPort(p.address).host, p.address, true)).body.status === 'accepted';
      }
    } catch { /* its turn will tell */ } finally {
      this.small--;
      p.asked = false;
      if (!got) p.smallAfter = Date.now() + QUICK;
    }
  }

  /** Peers that say they have more work than we do and may have a go, among strangers or among those you added yourself. */
  private wanting(manual: boolean, after: 'syncAfter' | 'smallAfter' = 'syncAfter'): PeerState[] {
    return [...this.peers.values()].filter((p) => p.manual === manual && (p.work ?? 0n) > this.chain.totalWork && Date.now() >= (p[after] ?? 0) && this.usable(p) && !this.long.has(p));
  }
  private pick = <T>(list: T[]): T | undefined => list[Math.floor(Math.random() * list.length)];

  /** From now on, blocks from `from` on may give way to a heavier chain however deep that goes (see Chain.trialFrom). */
  private onTrial(from: number, before: Trial[] = []) {
    const { blocks, height } = this.chain, run = { from, level: 0, ran: 0 };
    this.trials = before.length ? [...before, run] : [run];
    this.trialMark = { at: Math.max(0, height - COMPARE_DEPTH), hash: blocks[Math.max(0, height - COMPARE_DEPTH)].hash };
    this.chain.trialFrom = this.trials[0].from;
    this.levelSince = Date.now();
    this.keptTrial = undefined;
    this.keepTrial();
  }
  /** Blocks still on trial when the node stopped are so again, or a restart or an update in that hour would make a false chain final. */
  private resumeTrial() {
    const v = readJsonSafe<any>(this.trialFile, null).value, { height } = this.chain, before: Trial[] = [];
    const time = (n: unknown) => (Number.isFinite(n) && (n as number) > 0 ? n as number : 0);
    for (const t of [v, ...(Array.isArray(v?.later) ? v.later : [])]) if (Number.isSafeInteger(t?.from) && t.from >= (before.at(-1)?.from ?? 0)) before.push({ from: Math.min(t.from, height), level: time(t.level), ran: time(t.ran) });
    // The newest two become one if there are very many, or if they gathered the same: the less of both counts.
    while (before.length > 50) before.splice(-2, 2, { ...before.at(-1)!, from: before.at(-2)!.from });
    this.onTrial(height, before);
  }
  /**
   * The blocks on trial, oldest first: those from each start on, and how long that part has been level with others, and
   * running with somebody to ask, over all starts together. So an hour here and there adds up, for who never runs Groat for
   * long. The newest part, of this run, needs its hour in one go (see settled).
   */
  private trials: Trial[] = [];
  /** A block a little below where this run began. If it's replaced, so are blocks that had gathered time: they begin again. */
  private trialMark = { at: 0, hash: '' };
  private gatheredAt = Date.now();
  private gather(now: number) {
    const { chain, trials } = this, ms = Math.min(15_000, Math.max(0, now - this.gatheredAt)); // (a PC that slept heard nobody)
    this.gatheredAt = now;
    if (chain.trialFrom === null || !trials.length) return;
    if (chain.blocks[this.trialMark.at]?.hash !== this.trialMark.hash) return this.onTrial(chain.trialFrom);
    const asked = this.heardLately(now), level = asked && !this.awaited(now) && !this.asking();
    if (now - this.progressAt < 15_000) trials.at(-1)!.level = 0;
    for (const t of trials) { if (asked) t.ran += ms; if (level) t.level += ms; }
    // What earlier runs gathered must not end anything before the others had time to turn up in this one.
    const met = now - this.aloneAt > LOOK_ROUND, capped = asked && !this.owed(now);
    let done = false;
    while (met && trials.length > 1 && ((level && trials[0].level > TRIAL) || (capped && trials[0].ran > 24 * TRIAL))) { trials.shift(); done = true; }
    if (done) chain.trialFrom = trials[0].from;
  }
  private get trialFile() { return join(this.opts.dataDir, 'on-trial.json'); }
  private keptTrial: string | undefined;
  /** Written when a part begins or ends, and once a minute for the time gathered. */
  private keepTrial() {
    const from = this.chain.trialFrom, parts = from === null ? '' : [from, ...this.trials.slice(1).map((t) => t.from)].join();
    if (parts === this.keptTrial && (from === null || this.ticks % 12)) return;
    try {
      // (parts that have gathered nothing since the one before are no parts)
      const [first, ...later] = this.trials.filter((t, i, all) => !i || t.ran !== all[i - 1].ran || t.level !== all[i - 1].level).map((t) => (t.ran ? t : { from: t.from }));
      if (from === null) rmSync(this.trialFile, { force: true }); else writeFileAtomic(this.trialFile, JSON.stringify({ ...first, from, ...(later.length ? { later } : {}) }));
      this.keptTrial = parts;
    } catch { /* not fatal: tried again in five seconds */ }
  }
  private levelSince = Date.now();
  /** When more than a handful of blocks last came in at once, and when we last had nobody to ask. */
  private progressAt = 0;
  private aloneAt = Date.now();

  /**
   * Nothing new to catch up with for an hour; or up for so long that the limit on undoing is as good. What a peer says
   * about its height doesn't count, only blocks that came with their proof of work: anybody can name a number. But the hour
   * doesn't run while somebody who says it has more work still waits for a fair turn or is being downloaded from (see
   * awaited), or enough liars before it in the draw could make our blocks final first. Liars who keep coming back as
   * somebody new, or are so many that one is always being asked, can so keep the trial open, for a day at most (of running
   * with somebody to ask). Only a chain whose headers show more real work than ours keeps it open beyond that (see owed). All
   * that gives them is time in which only a chain with more real work than ours could replace those blocks.
   */
  private settled(now: number): boolean {
    if (!this.heardLately(now) || this.awaited(now)) this.levelSince = now;
    this.levelSince = Math.max(this.levelSince, this.progressAt);
    return (now - this.levelSince > TRIAL && !this.asking()) || ((this.trials.at(-1)?.ran ?? 0) > 24 * TRIAL && this.heardLately(now) && now - this.aloneAt > LOOK_ROUND && !this.owed(now));
  }

  private heardLately(now: number): boolean { return [...this.peers.values()].some((p) => now - (p.answered ?? 0) < 60_000); }
  /** Peers that say they have more work than we do, also while they sit out or their line has just dropped. */
  private claiming(now: number): PeerState[] {
    return [...this.peers.values()].filter((p) => (p.work ?? 0n) > this.chain.totalWork && now - (p.answered ?? 0) < LOOK_ROUND && !this.bans.isBanned(splitHostPort(p.address).host));
  }
  /**
   * Whether one of those still waits for a fair turn. Its turns don't matter once it has shown something for its word: its
   * branch is weighed or being downloaded, or its headers keep coming.
   */
  private awaited(now = Date.now()): boolean {
    return this.claiming(now).some((p) => (p.stalls ?? 0) < FAIR_TURNS || this.long.has(p) || this.isReady(p) || this.proven(p, now) || now - (p.weighedAt ?? 0) < SPLIT_KEPT);
  }
  /** Whether somebody is having a turn: the hour doesn't end in the middle of one, but one that brings nothing doesn't start it again. */
  private asking(): boolean { return [...this.peers.values()].some((p) => p.asked && (p.work ?? 0n) > this.chain.totalWork); }
  /** Whether the headers of its chain, up to its tip, lately showed more work than ours has (see compare), and we may still switch to it. */
  private proven(p: PeerState, now: number): boolean {
    return !!p.split?.heavier && now - p.split.seen < LOOK_ROUND && !this.chain.reorgRefusal(p.split.fork);
  }
  /** What even the limit of a day waits for: blocks still coming in, or a chain that's proven to be heavier. Neither can be had for words alone. */
  private owed(now: number): boolean {
    return now - this.progressAt < LOOK_ROUND || [...this.long.values()].some((l) => now - l.used < LOOK_ROUND) || this.claiming(now).some((p) => this.proven(p, now));
  }

  /** Whether we're downloading blocks others have had for a while, or have only just found someone to ask. */
  catchingUp(now = Date.now()): boolean {
    return now - this.progressAt < SYNC_DEADLINE + 60_000 || now - this.aloneAt < 120_000;
  }

  /**
   * The owner has compared codes and wants the chain with the most work, though it split off longer ago than we'd undo by
   * ourselves. Nothing is taken on anybody's word: it's fetched and checked in full like any other. False if there's none.
   */
  reconsider(): boolean {
    const deep = [...this.peers.values()].filter((p) => p.split?.heavier && this.chain.reorgRefusal(p.split.fork)?.invalid === false);
    if (!deep.length) return false;
    this.onTrial(Math.min(...deep.map((p) => p.split!.fork), this.chain.trialFrom ?? Infinity));
    for (const p of deep) { p.syncAfter = p.stalls = 0; void this.syncFrom(p); }
    return true;
  }

  /**
   * Whether a peer has the chain we have, a little below both tips. One that is behind or ahead on the same chain agrees.
   * One with another chain has to prove it: its headers must follow every rule from the split to its tip, with their proof
   * of work, and add up to at least half the work ours has since then, and still do so later (SPLIT_LASTS). A made-up chain costs as much mining as a real one.
   */
  private async compare(p: PeerState, st: any) {
    const { chain } = this;
    if (chain.heightOf.has(st.tipHash)) { p.split = p.weighed = undefined; return; }
    if (!Number.isSafeInteger(st.height)) return;
    const h = Math.min(st.height, chain.height) - COMPARE_DEPTH;
    if (h < 1) return;
    const got = await this.request(p.address, `/p2p/headers?from=${h}&limit=1`).catch(() => null); // older nodes have no headers
    const hash = Array.isArray(got) ? Chain.hashOf({ header: got[0] }) : null;
    if (!hash || chain.height < h) return;
    if (chain.blocks[h].hash === hash) { p.split = undefined; return; }
    const mine = chain.blocks[h].hash;
    const fork = await this.splitFrom(p, st);
    if (fork >= h || chain.blocks[h]?.hash !== mine) return; // one of us switched meanwhile
    if (p.comparing) return;
    p.comparing = true;
    const w = await this.weighBranch(p, fork, st.height, Date.now() + WEIGH_TURN, true).finally(() => { p.comparing = false; });
    if (w === 'unfinished' || w === 'unknown') return; // the rest next time
    if (typeof w === 'string') return; // its newest blocks changed while we looked: again next time
    if ('invalid' in w) { p.split = undefined; return this.punishPeer(p, 100, w.invalid); }
    if ((w.work - chain.work[fork]) * 2n < chain.totalWork - chain.work[fork]) { p.split = undefined; return; }
    const now = Date.now();
    p.split = { fork, at: p.split && now - p.split.seen < SPLIT_KEPT ? p.split.at : now, seen: now, height: w.at, heavier: w.work > chain.totalWork };
  }

  /**
   * What the nodes that answer us make of our chain. `sources`: how many there are that aren't run side by side (all PCs at
   * home count as one, as do servers in one wider network; strangers who came to us by themselves don't count at all).
   * `splits`: those that have had another chain for a while.
   */
  agreement(now = Date.now()): { sources: number; splits: { address: string; fork: number; height: number; heavier: boolean }[]; catchingUp: boolean } {
    const heard = [...this.peers.values()].filter((p) => p.answered && now - p.answered < 60_000);
    const place = (p: PeerState) => { const { host } = splitHostPort(p.address); return isPrivateIp(host) || isLoopback(host) ? 'home' : rangeKey(host); };
    // One node can be known by two addresses.
    const sources = new Set(heard.filter((p, i) => !p.nodeId || heard.findIndex((q) => q.nodeId === p.nodeId) === i).filter((p) => !p.inbound || !isPublicIp(splitHostPort(p.address).host)).map(place));
    const splits = heard.filter((p) => p.split && p.split.seen - p.split.at >= SPLIT_LASTS && now - p.split.seen < SPLIT_KEPT).map((p) => ({ address: p.address, fork: p.split!.fork, height: p.split!.height, heavier: p.split!.heavier }));
    return { sources: sources.size, splits, catchingUp: this.catchingUp(now) };
  }

  private voteIp(p: PeerState, ip: string) {
    if (isPublicIp(cleanIp(ip)) && isPublicIp(splitHostPort(p.address).host)) p.seesUs = cleanIp(ip);
  }
  /**
   * Our public IP as at least two peers in different networks see it (no outside service). Only peers the owner added count:
   * friends get this address from us, and strangers who come to us, or whom they tell us about, could give their own.
   */
  get publicIp(): string | null {
    const count = new Map<string, Set<string>>();
    for (const p of this.peers.values()) if (p.manual && p.seesUs) count.set(p.seesUs, (count.get(p.seesUs) ?? new Set()).add(subnetKey(splitHostPort(p.address).host)));
    const best = [...count].sort((x, y) => y[1].size - x[1].size)[0];
    return best?.[1].size >= 2 ? best[0] : null;
  }

  /** Whether this very node answers at an address, tried from here. (Not every router lets you call your own address.) */
  async isUs(address: string): Promise<boolean> {
    try {
      const r = await fetch(`http://${address}/p2p/status`, { headers: { 'x-groat-chain': CHAIN_ID }, redirect: 'error', signal: AbortSignal.timeout(5_000) });
      return (await readCapped(r, REPLY_LIMIT.small))?.nodeId === this.nodeId;
    } catch { return false; }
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
          if (typeof r.ip === 'string') this.voteIp(p, r.ip);
          return this.reach;
        }
      } catch { /* try another peer */ }
    }
    return this.reach;
  }

  /** The header at height `h` of a branch, for the difficulty rules. */
  private headerOf(b: Branch, h: number): BlockHeader {
    return h <= b.fork ? this.chain.blocks[h].header : b.recent[b.recent.length - 1 - (b.at - h)];
  }
  /** Puts one more block on a branch. */
  private follow(b: Branch, header: BlockHeader, hash: string) {
    b.at++;
    b.tip = hash;
    b.work += workForBits(header.bits);
    if (b.recent.push(header) > 2 * KEEP_HEADERS) b.recent.splice(0, KEEP_HEADERS);
  }
  private branchAt(fork: number): Branch {
    const root = this.chain.blocks[fork].hash;
    return { root, fork, at: fork, tip: root, work: this.chain.work[fork], recent: [] };
  }

  /**
   * Fetches the headers of a peer's branch after block `fork` and adds up their work, checking each one's link and exact
   * difficulty, and the proof of work of some picked at random. It stops once the branch outweighs our chain, or goes on to
   * its tip (`all`). However long the branch is, it takes no memory to speak of; if it takes too long it's 'unfinished', and
   * carries on from there next time. 'unknown' if the peer is too old to send headers.
   */
  private async weighBranch(p: PeerState, fork: number, peerHeight: number, deadline: number, all = false): Promise<Branch | 'unfinished' | 'later' | 'moved' | 'unknown' | { invalid: string }> {
    const { chain } = this;
    const root = chain.blocks[fork].hash;
    const ours = chain.blocks[fork + 1]?.hash;
    const known = p.weighed?.root === root && p.weighed.at <= peerHeight ? p.weighed : undefined;
    const b: Branch = known ? { ...known, recent: [...known.recent] } : this.branchAt(fork);
    const bad = (invalid: string) => { p.weighed = undefined; return { invalid }; };
    const heavier = () => b.work > chain.totalWork;
    while (b.at < peerHeight && (all || !heavier())) {
      if (Date.now() > deadline || chain.blocks[fork]?.hash !== root) return 'unfinished';
      const from = b.at + 1;
      let raw: any;
      try {
        raw = await this.patiently(p.address, `/p2p/headers?from=${from}&limit=${HEADER_BATCH}`, deadline);
      } catch (e: any) {
        if (from === fork + 1 && e?.message === 'not found') return 'unknown';
        throw e;
      }
      if (chain.blocks[fork]?.hash !== root) return 'unfinished';
      if (!Array.isArray(raw) || raw.length === 0) break;
      // Nodes send all they have, up to the limit. One that sends a few at a time would keep us from everyone else.
      const short = raw.length < Math.min(HEADER_BATCH, peerHeight - from + 1);
      const limit = Math.floor(Date.now() / 1000) + MAX_FUTURE_DRIFT;
      const fresh: BlockHeader[] = [];
      let late = false;
      for (const [i, r] of raw.slice(0, HEADER_BATCH).entries()) {
        const hash = Chain.hashOf({ header: r });
        const height = b.at + 1;
        if (!hash) return bad('sent a malformed header');
        if (r.prevHash !== b.tip && i === 0) { p.weighed = undefined; return 'moved'; } // it switched branch since we asked where we split
        if (r.prevHash !== b.tip) return bad('sent headers that do not link up');
        if (height === fork + 1 && hash === ours) { p.weighed = undefined; return 'moved'; } // it said we split before them: it may have switched to ours
        const { version, merkleRoot, time, bits, nonce } = r;
        const header: BlockHeader = { version, prevHash: b.tip, merkleRoot, time, bits, nonce };
        if (bits !== retargetBits(height, (h) => this.headerOf(b, h), chain.upgradeHeight)) return bad(`sent a header with the wrong difficulty (block ${height})`);
        if (time < earliestTime(height, (h) => this.headerOf(b, h), chain.upgradeHeight)) return bad(`sent a header dated too early (block ${height})`);
        if (time > limit) { late = true; break; }
        this.follow(b, header, hash);
        fresh.push(header);
        if (!all && heavier()) break;
      }
      const picked = Array.from({ length: Math.min(HEADER_SAMPLE, fresh.length) }, () => fresh.splice(Math.floor(Math.random() * fresh.length), 1)[0]);
      const hashes = await Promise.all(picked.map((x) => powHashAsync(x)));
      if (hashes.some((x, i) => !meetsTarget(x.toString('hex'), picked[i].bits))) return bad('sent headers without proof of work');
      p.weighed = { ...b, recent: [...b.recent] };
      if (b.at > (p.weighedTo ?? 0)) { p.weighedTo = b.at; p.weighedAt = p.answered = Date.now(); }
      if (late) return 'later';
      if (short && (all || !heavier())) return 'moved';
    }
    return b;
  }

  /**
   * Gets what `p` has more than we do, if it may have a turn now. There's one turn at a time for strangers and one for peers
   * you added yourself, who so never wait for a stranger. Whenever one is free it goes to somebody picked at random among
   * all who say they have more work (see syncIfBetter), so there's no queue or order that anybody could play with. A turn is
   * over within 45 seconds, and a peer whose turn brought nothing useful, for whatever reason, sits out: 10 seconds, then
   * 20, up to 10 minutes (a friend: one), without points. Only checked blocks that came at a fair pace put that back to
   * nothing. Long branches are fetched beside the turns, in places that are given out at random too (see fill), and so are
   * the newest few blocks (see besides).
   *
   * The worst that N strangers can do, however they mix their tricks: an honest stranger waits, on average, for N turns of
   * at most 50 seconds (they begin every 5) for each of its own; and for one of the 4 places, for N / 4 times 30 seconds,
   * plus a second for every 50 real blocks that those before it hand over first. So it's a delay that grows with N (there's
   * room for 48 strangers), and not a lock: what we have stays on trial meanwhile (see settled). A friend
   * waits for none of them. See test/turns.test.ts.
   */
  async syncFrom(p: PeerState, said = 0n) {
    if (said) p.work = said;
    const l = this.long.get(p), lane = p.manual;
    if (l) return void await (l.run ??= this.fetchLong(l).finally(() => { l.run = undefined; }));
    if (Date.now() < (p.syncAfter ?? 0)) return;
    if (!this.isReady(p)) {
      if (this.turns.has(lane)) return;
      this.turns.add(lane);
      try { while (await this.turn(p)); } finally { this.turns.delete(lane); }
    }
    this.fill(lane);
    await this.long.get(p)?.run;
  }

  /** One turn, and what comes of it. True if it brought so much that it may go straight on. */
  private async turn(p: PeerState): Promise<boolean> {
    const began = Date.now();
    p.asked = true;
    const got = await this.sync(p, began + TURN).catch(() => 0).finally(() => { p.asked = false; });
    const ms = Date.now() - began, level = this.chain.totalWork >= (p.work ?? 0n);
    if (this.isReady(p) || (!got && level && ms < QUICK)) return false; // (level: somebody else was first)
    if ((got < SYNC_BATCH && !(got && level)) || (ms > QUICK && got * 1000 < LONG_RATE * ms)) { this.rest(p); return false; }
    p.stalls = 0;
    return got >= MAX_SYNC_BLOCKS && !level;
  }

  /** It had a turn, or a place, and made nothing of it: others first, for longer each time. */
  private rest(p: PeerState) {
    p.stalls = (p.stalls ?? 0) + 1;
    p.syncAfter = Date.now() + Math.min(MAX_REST[p.manual ? 0 : 1], QUICK * 2 ** Math.min(p.stalls, 10));
  }

  /**
   * Downloads the peer's branch from where our chains split and switches to it if it has more work. Each batch is checked
   * (links + proof of work, in parallel) before the next is requested. Returns how much arrived; a long branch is only
   * weighed here, and then `ready`.
   */
  private async sync(p: PeerState, until: number): Promise<number> {
    const { chain } = this, said = p.work ?? 0n;
    const st = await this.request(p.address, '/p2p/status').catch((e) => { this.markFailure(p); throw e; }); // it may just be a PC nobody can dial
    const claimed = workOf(st);
    if (claimed === null) throw new Error('bad status');
    p.work = claimed;
    // A chain's work only grows, unless it's another chain since (it restarted).
    if (claimed < said && st.nodeId === p.nodeId) { this.punishPeer(p, 20, 'claimed less work than a moment ago'); return 0; }
    const startWork = chain.totalWork;
    if (claimed <= startWork) return 0;
    // Our own chain may grow while we ask (we mined a block, or got one from someone else). Then a branch that no longer
    // beats ours is nobody's fault: a peer is only blamed for delivering less than it said it had.
    const fair = (work: bigint) => work >= claimed || chain.totalWork !== startWork;
    let fork: number, tip: Block;
    do { // again if blocks came in meanwhile that may be its own
      tip = chain.tip;
      fork = await this.splitFrom(p, st, until);
    } while (chain.tip !== tip && (fork >= tip.height || !chain.heightOf.has(tip.hash)));
    if (fork > chain.height) throw new Error('bad locate reply');
    // Don't download a branch we could never switch to.
    const refusal = chain.reorgRefusal(fork);
    if (refusal) {
      if (refusal.invalid) this.punishPeer(p, 100, refusal.error);
      else this.log(`${p.address}: ${refusal.error}`); // no failure: it answers, and the owner should hear of its chain (see compare)
      return 0;
    }
    // A branch that would undo our blocks is weighed from its headers first: cheap to fetch, and every header's
    // difficulty is checked exactly against the rules, so a lighter branch is turned away before we download
    // its blocks or spend a moment checking their proof of work.
    let most = MAX_SYNC_BLOCKS;
    const ours = chain.blocks[fork + 1]?.hash;
    if (ours) {
      const weighed = await this.weighBranch(p, fork, st.height, until);
      if (weighed === 'unknown') most = MAX_BLIND_BLOCKS; // an older node without headers
      else if (typeof weighed === 'string') return 0;
      else if ('invalid' in weighed) { this.punishPeer(p, 100, weighed.invalid); return 0; }
      else if (weighed.work <= chain.totalWork) {
        if (!fair(weighed.work)) this.punishPeer(p, 20, 'claimed more work than its branch has');
        return 0;
      } else if (chain.tooDeep(fork) || weighed.at - fork > SYNC_BATCH) { p.ready = this.branchAt(fork); return 0; }
    }
    const root = chain.blocks[fork].hash;
    const blocks: Block[] = [];
    // Each block's difficulty must be exactly what the rules give, from the blocks before it on its own branch.
    const headerAt = (h: number) => (h <= fork ? chain.blocks[h].header : blocks[h - fork - 1].header);
    let later = false, bytes = 0, branchWork = chain.work[fork];
    const heavier = () => branchWork > chain.totalWork;
    while (fork + blocks.length < st.height && blocks.length < most && bytes < MAX_SYNC_BYTES && Date.now() < until) {
      const pace = new Promise((r) => setTimeout(r, this.pace));
      let raw: any;
      try {
        raw = await this.patiently(p.address, `/p2p/blocks?from=${fork + 1 + blocks.length}&limit=${SYNC_BATCH}`, until);
      } catch (e) {
        if (!heavier()) throw e;
        break; // keep what has been downloaded and checked
      }
      if (!Array.isArray(raw) || raw.length === 0) break;
      const checked = await checkBatch(raw.slice(0, SYNC_BATCH), blocks.at(-1)?.hash ?? root, this.byTheRules(fork + 1 + blocks.length, headerAt));
      if (chain.blocks[fork]?.hash !== root) return 0; // we switched to another chain meanwhile: it was judged by the wrong blocks
      if ('problem' in checked) {
        later = checked.problem === LATER; // its newest blocks are dated ahead of our clock
        if (later || checked.problem === MOVED) break; // it switched branch meanwhile
        this.punishPeer(p, 100, `sent an invalid block while syncing (${checked.problem})`);
        return 0;
      }
      if (!blocks.length && checked.blocks[0]?.hash === ours) return 0;
      for (const b of checked.blocks) {
        blocks.push(b);
        branchWork += workForBits(b.header.bits);
      }
      bytes += checked.bytes;
      if (fork + blocks.length < st.height) await pace;
    }
    if (!heavier()) {
      if (fork + blocks.length < st.height) { if (ours && most === MAX_SYNC_BLOCKS && blocks.length && !later) p.ready = this.branchAt(fork); } // big blocks: too much for one turn
      else if (!fair(branchWork)) this.punishPeer(p, 20, 'claimed more work than it delivered');
      return 0;
    }
    const fresh = this.stillNew(blocks);
    if (!fresh) return 0; // our chain moved on while we were downloading: nobody's fault
    if (fresh.length) {
      const before = chain.height;
      const r = chain.tryReorg(fresh, true);
      if (r.error) {
        if (r.invalid) this.punishPeer(p, 100, r.error);
        else if (/more work/.test(r.error) && !fair(branchWork)) this.punishPeer(p, 20, 'claimed more work than it delivered');
        return 0;
      }
      this.markAlive(p, st);
      this.arrived(p, before, r, blocks.length);
    }
    return amount(blocks.length, bytes);
  }

  private arrived(p: PeerState, before: number, r: ReturnType<Chain['tryReorg']>, blocks: number) {
    if (blocks > 5) this.progressAt = Date.now();
    const reorg = r.disconnected ? `, replaced our last ${r.disconnected} block(s)` : '';
    const back = r.restored?.length ? `, ${r.restored.length} tx back in mempool` : '';
    this.log(`synced from ${p.address}: height ${before} → ${this.chain.height}${reorg}${back}`);
    this.broadcastBlock(this.chain.tip, p.address);
    for (const tx of r.restored ?? []) this.broadcastTx(tx);
  }

  /** For checkBatch: whether headers from height `first` on have the exact difficulty the rules give, and aren't dated ahead. */
  private byTheRules(first: number, headerAt: (h: number) => { time: number; bits: number }) {
    return (headers: BlockHeader[]): string | null => {
      const at = (h: number) => (h < first ? headerAt(h) : headers[h - first]);
      const limit = Math.floor(Date.now() / 1000) + MAX_FUTURE_DRIFT;
      for (const [i, hd] of headers.entries()) {
        if (hd.bits !== retargetBits(first + i, at, this.chain.upgradeHeight)) return `wrong difficulty at block ${first + i}`;
        if (hd.time < earliestTime(first + i, at, this.chain.upgradeHeight)) return `block ${first + i} is dated too early`;
        if (hd.time > limit) return LATER;
      }
      return null;
    };
  }

  /** Whether `p`'s branch is weighed and waits for a place, and still leaves our chain where it did. */
  private isReady(p: PeerState): boolean {
    return !!p.ready && this.chain.blocks[p.ready.fork]?.hash === p.ready.root && !this.chain.reorgRefusal(p.ready.fork);
  }

  /** Gives free places to peers whose branch is ready, picked at random, and has them fetched. */
  private fill(manual: boolean) {
    for (;;) {
      const p = this.pick(this.wanting(manual).filter((q) => this.isReady(q)));
      if (!p || !this.room(manual)) return;
      // Named after whose branch it is and where it leaves ours, so that it's found again after a restart.
      const file = join(this.chain.dir, BRANCHES, `${createHash('sha256').update(`${p.address} ${p.ready!.root}`).digest('hex').slice(0, 32)}.jsonl`);
      for (const old of this.long.values()) if (old.file === file) this.drop(old); // the same peer, removed and added again
      const l: Long = { p, branch: p.ready!, file, bytes: 0, due: Date.now() + LONG_GRACE, used: Date.now() };
      p.ready = undefined;
      this.long.set(p, l);
      this.log(`${p.address} has a heavier chain that left ours after block ${l.branch.fork}: fetching it`);
      void this.syncFrom(p);
    }
  }

  /**
   * A long branch, or one that goes back further than we could undo: it's put together on disk and takes the place of our
   * chain once it outweighs it. Everybody's branch is a file of its own that nobody else adds to, so an invalid block is
   * always the fault of whoever is blamed, and nobody can spoil what another brought. If the line drops, it's carried on
   * with at the next round, as long as nobody else wants the place, and after a restart too (see pickUp).
   */
  private async fetchLong(l: Long) {
    const { chain } = this, { p, branch: b, file } = l, { fork } = b;
    const no = () => { this.drop(l); this.rest(p); };
    try {
      const st = await this.request(p.address, '/p2p/status');
      if (this.useless(l)) return this.drop(l);
      if (b.at === fork && !await this.pickUp(l).catch(() => false)) return this.drop(l);
      if (!(st?.height >= b.at)) return no();
      while (b.work <= chain.totalWork && b.at < st.height) {
        const pace = new Promise((r) => setTimeout(r, this.pace));
        const raw = await this.patiently(p.address, `/p2p/blocks?from=${b.at + 1}&limit=${SYNC_BATCH}`, Date.now() + LONG_GRACE);
        if (this.useless(l)) return this.drop(l);
        if (!Array.isArray(raw) || raw.length === 0) return;
        const came = Date.now();
        const checked = await checkBatch(raw.slice(0, SYNC_BATCH), b.tip, this.byTheRules(b.at + 1, (h) => this.headerOf(b, h)));
        l.due += Date.now() - came; // (our own time, not the peer's)
        if (this.useless(l)) return this.drop(l);
        if ('problem' in checked) {
          if (checked.problem === LATER) return;
          no();
          if (checked.problem !== MOVED) this.punishPeer(p, 100, `sent an invalid block while syncing (${checked.problem})`);
          return;
        }
        if (!this.save(l, checked.blocks)) return;
        await pace;
        if (this.useless(l)) return this.drop(l);
      }
      if (b.work <= chain.totalWork) return; // ours grew meanwhile: it's added to as soon as the other is ahead again
      const before = chain.height;
      let r: ReturnType<Chain['tryReorg']>;
      if (chain.tooDeep(fork) || b.at - fork > MAX_BRANCH_BLOCKS || l.bytes > MAX_SYNC_BYTES) r = chain.adopt(fork, (to) => appendFrom(file, to));
      else {
        const fresh = this.stillNew(readFileSync(file, 'utf8').trimEnd().split('\n').map((x) => JSON.parse(x)));
        if (!fresh?.length) return this.drop(l);
        r = chain.tryReorg(fresh, true);
      }
      if (r.invalid) { no(); return this.punishPeer(p, 100, r.error!); }
      this.drop(l);
      if (r.error) return this.setAside(p, r.error);
      p.stalls = 0;
      this.arrived(p, before, r, b.at - fork);
      while (await this.turn(p)); // what came in meanwhile: it has earned that
    } catch { /* lines do drop: see above */ }
  }

  /**
   * Goes on with what this peer had brought of this branch before Groat was last stopped, so that a slow download gets done
   * in several evenings. All of it is checked again but the proof of work, which it had before it was saved, as with our own
   * chain. What a power cut left at the end is cut off. False if nobody needs the branch any more.
   */
  private async pickUp(l: Long): Promise<boolean> {
    const { branch: b, file } = l;
    if (!existsSync(file)) return true;
    let some: Buffer[] = [], began = Date.now();
    const take = async () => {
      let raw: any[] = [];
      try { raw = some.map((x) => JSON.parse(x.toString('utf8'))); } catch { return false; }
      const checked = await checkBatch(raw, b.tip, this.byTheRules(b.at + 1, (h) => this.headerOf(b, h)), true);
      if ('problem' in checked || checked.blocks.some((x, i) => blockProblem(x, b.at + 1 + i))) return false;
      for (const x of checked.blocks) this.follow(b, x.header, x.hash);
      l.bytes += some.reduce((n, x) => n + x.length + 1, 0);
      some = [];
      l.due += Date.now() - began; // (our own time, not the peer's)
      await new Promise((r) => setImmediate(r)); // everything else goes on meanwhile
      l.used = began = Date.now();
      return !this.useless(l);
    };
    let good = true;
    for (const line of linesOf(file)) if (some.push(line) === KEPT_BATCH && !(good = await take())) break;
    if (good && some.length) await take();
    if (this.useless(l)) return false;
    if (statSync(file).size !== l.bytes) truncateSync(file, l.bytes);
    if (b.at > b.fork) this.log(`${l.p.address}: going on after block ${b.at}, where the download stopped last time`);
    return true;
  }
  /** Branches from before the last start that nobody has gone on with, and how many bytes they take. */
  private kept(): { file: string; bytes: number }[] {
    const dir = join(this.chain.dir, BRANCHES), mine = new Set([...this.long.values()].map((l) => l.file));
    try { return readdirSync(dir).map((n) => join(dir, n)).filter((f) => !mine.has(f)).map((file) => ({ file, bytes: statSync(file).size })); } catch { return []; }
  }
  private clearKept() { for (const { file } of this.kept()) removeQuietly(file); }

  /** Adds blocks to a peer's branch on disk, once everything about them that doesn't take balances has been checked. */
  private save(l: Long, blocks: Block[]): boolean {
    const { p, branch, file } = l;
    for (const [i, x] of blocks.entries()) {
      const problem = blockProblem(x, branch.at + 1 + i);
      if (!problem) continue;
      this.drop(l);
      this.rest(p);
      this.punishPeer(p, 100, `sent an invalid block while syncing (block ${branch.at + 1 + i}: ${problem})`);
      return false;
    }
    const lines = blockLines(blocks, branch.at + 1), bytes = Buffer.byteLength(lines);
    if (!this.space(l, bytes)) return false;
    try {
      mkdirSync(join(this.chain.dir, BRANCHES), { recursive: true });
      appendDurable(file, lines, false);
    } catch (e: any) {
      this.drop(l);
      this.setAside(p, e?.message ?? e);
      return false;
    }
    l.bytes += bytes;
    l.used = p.answered = Date.now();
    l.due = Math.min(l.used + LONG_GRACE, l.due + (amount(blocks.length, bytes) * 1000) / LONG_RATE);
    for (const x of blocks) this.follow(branch, x.header, x.hash);
    if (blocks.length > 5) this.progressAt = Date.now();
    return true;
  }

  /** Whether a branch gave way to someone, its peer is gone, our chain has it by now, or it doesn't fit on our chain any more. */
  private useless(l: Long): boolean {
    const { p, branch: { root, fork, at, tip } } = l;
    return this.long.get(p) !== l || this.peers.get(p.address) !== p || (at > fork && this.chain.heightOf.has(tip)) || this.chain.blocks[fork]?.hash !== root || !!this.chain.reorgRefusal(fork);
  }
  private drop(l: Long) {
    if (this.long.get(l.p) !== l) return; // dropped already: the file may be somebody else's by now
    this.long.delete(l.p);
    removeQuietly(l.file);
  }
  /** Our own trouble with a peer's branch: nobody's fault, and no use to fetch it all again right away. */
  private setAside(p: PeerState, why: string) {
    this.log(`the chain of ${p.address} can't be used now: ${why}. Trying again in 10 minutes`);
    p.syncAfter = Date.now() + 600_000;
  }

  /** Whether there's a place for somebody's branch. If they're all taken, the slowest gives way if it's too slow. */
  private room(manual: boolean): boolean {
    const held = [...this.long.values()].filter((l) => l.p.manual === manual);
    if (held.length < (manual ? MAX_LONG_FRIENDS : MAX_LONG)) return true;
    const slow = held.sort((x, y) => x.due - y.due)[0];
    if (slow.due > Date.now()) return false;
    this.drop(slow);
    this.rest(slow.p);
    return true;
  }
  /** Bytes free on the disk that holds the chain. */
  private free = (): number => {
    try { const s = statfsSync(this.chain.dir); return s.blocks ? s.bavail * s.bsize : Infinity; } catch { return Infinity; }
  };
  /** Whether `more` bytes can be added to a branch, and the whole chain written with it later. What was kept from before the last start gives way first, then strangers, then the slow, then whoever has got least far. */
  private space(l: Long, more: number): boolean {
    for (let kept = this.kept(); ; kept = []) {
      const all = [...this.long.values()], sum = [...all, ...kept].reduce((s, x) => s + x.bytes, more);
      const enough = this.free() > KEEP_FREE + this.chain.fileSize + l.bytes + 2 * more;
      if (enough && (all.length + kept.length === 1 || sum <= MAX_LONG_BYTES)) return true;
      if (kept.length) { this.clearKept(); continue; }
      const now = Date.now(), first = (x: Long) => (x.p.manual ? 2 : 0) + (x.due > now ? 1 : 0);
      const last = all.sort((x, y) => first(x) - first(y) || (x.branch.work < y.branch.work ? -1 : 1))[0];
      this.drop(last);
      if (last !== l) continue;
      this.setAside(l.p, enough ? 'others take up the room for it' : 'the disk is nearly full');
      return false;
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
  private async splitFrom(p: PeerState, st: any, until = Date.now() + TURN): Promise<number> {
    const { chain } = this; // (its parts are replaced by a deep switch: never keep one of those while waiting for an answer)
    const tip = chain.heightOf.get(st.tipHash);
    if (tip !== undefined) return tip; // it's simply behind
    const ask = async (list: string[]) => {
      const { height } = await this.patiently(p.address, '/p2p/locate', until, { locator: list });
      if (!Number.isSafeInteger(height) || height < 0) throw new Error('bad locate reply');
      return height as number;
    };
    const list = this.chain.locator();
    const heights = list.map((h) => chain.heightOf.get(h) ?? 0);
    let low = await ask(list);
    if (!heights.includes(low)) return low;
    let high = Math.min(...heights.filter((h) => h > low), this.chain.height + 1); // the lowest one it doesn't have
    for (let i = 0; i < 6 && high - low > 1; i++) {
      const step = Math.ceil((high - low) / 60);
      const between: number[] = [];
      for (let h = high - 1; h > low; h -= step) between.push(h);
      if (!chain.blocks[high - 1]) break; // our own chain changed meanwhile: what we have will do
      const got = await ask([...between, low].map((h) => chain.blocks[h].hash));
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
        if (!/^\d{1,80}$/.test(st.work)) break;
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
        await this.syncIfBetter(p, st);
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

  /** Blocks handed to us by a node we can't dial, or just `fetched` in a small catch-up. Checked exactly like those of a turn. */
  private async takeBranch(raw: unknown, ip: string, sender?: string, fetched = false): Promise<{ status: number; body: { status?: string; error?: string; height?: number } }> {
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
        else this.log(`can't use the blocks ${sender ?? ip} handed over: ${r.error}`);
        return no(r.invalid ? 400 : r.later ? 503 : 409, r.error);
      }
      if (fresh.length > 5) this.progressAt = Date.now();
      this.log(`${fetched ? 'synced from' : 'handed over by'} ${sender ?? ip}: height ${before} → ${chain.height}${r.disconnected ? `, replaced our last ${r.disconnected} block(s)` : ''}`);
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
    const all = this.publicNodes();
    return all.find((p) => p.connected) ?? all[0] ?? null;
  }

  /** All of those: a friend who joins through several can compare what they say. */
  publicNodes(): { address: string; connected: boolean }[] {
    return [...this.peers.values()].filter((p) => {
      const { host } = splitHostPort(p.address);
      return p.manual && p.isPublic && !isPrivateIp(host) && !isLoopback(host);
    }).map((p) => ({ address: p.address, connected: !p.failures && Date.now() - p.lastSeen < 60_000 }));
  }

  private status(ip: string) {
    const chain = this.chain;
    return {
      chainId: CHAIN_ID, genesis: chain.blocks[0].hash, height: chain.height,
      tipHash: chain.tip.hash, work: chain.totalWork.toString(), nodeId: this.nodeId, yourIp: ip,
      upgradeHeight: chain.upgradeHeight, takes: 1, waiting: this.waitingDigest(), ...(this.opts.isPublic ? { public: true } : {}),
    };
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
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://p2p'); } catch { return reply(res, 400, { error: 'bad address' }, true); }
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
    const who = senderKey(ip);
    const busy = (this.active.get(who) ?? 0) + 1;
    if (busy > PER_IP_REQUESTS) return reply(res, 429, { error: 'slow down' }, true);
    this.active.set(who, busy);
    res.once('close', () => { const n = (this.active.get(who) ?? 1) - 1; if (n > 0) this.active.set(who, n); else this.active.delete(who); });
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
        const txs = ids.map((id) => (typeof id === 'string' ? chain.mempool.get(id) : undefined)).filter((tx) => tx !== undefined);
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
          void this.request(p.address, '/p2p/status').then((st) => { this.markAlive(p, st); return this.syncIfBetter(p, st); }).catch(() => {});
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
 * our memory while the rest downloads), and roughly how many bytes they hold. `powChecked`: they had their proof of work before.
 */
export async function checkBatch(
  batch: any[], prevHash: string, checkHeaders?: (headers: BlockHeader[]) => string | null, powChecked = false,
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
    for (const t of txs) bytes += 120 + (t.from?.length ?? 0) + (t.to?.length ?? 0) + (t.memo?.length ?? 0) + (t.sig?.length ?? 0);
    blocks.push({ height: 0, hash, header: { version, prevHash, merkleRoot, time, bits, nonce }, txs });
    prevHash = hash;
  }
  // Cheap checks first (difficulty, clock): a bad batch is turned away before any proof of work is computed.
  const problem = checkHeaders?.(blocks.map((b) => b.header));
  if (problem) return { problem };
  if (powChecked) return { blocks, bytes };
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
  res.writeHead(status, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff', ...(close ? { connection: 'close' } : {}) });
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
