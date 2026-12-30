// Protection for a node that strangers on the internet can reach:
// which addresses are safe to dial, per-IP rate limits, and bans for misbehaving peers.
import { isIP } from 'node:net';

/**
 * One spelling per address. IPv6 can write the same address many ways ("::1", "0::1", "0:0:0:0:0:0:0:1",
 * "::ffff:7f00:1" for 127.0.0.1), so every check works on this canonical form: IPv4-mapped addresses become
 * plain IPv4, other IPv6 addresses are lower-case and compressed. Anything that isn't an IP is returned as is.
 */
export function cleanIp(raw: string): string {
  let ip = String(raw ?? '').trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (isIP(ip) === 4) return ip;
  if (isIP(ip) !== 6) return ip;
  try { ip = new URL(`http://[${ip}]/`).hostname.slice(1, -1); } catch { return ip; }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (mapped) {
    const hi = parseInt(mapped[1], 16), lo = parseInt(mapped[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return ip;
}

/** The 8 groups of an IPv6 address, e.g. "2001:db8::1" -> ["2001","db8","0","0","0","0","0","1"]. */
function groups6(ip: string): string[] {
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  return tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
}

/**
 * What rate limits and bans count as one sender: an IPv4 address, or a whole IPv6 /64 (every home and
 * phone gets at least a /64, so counting single IPv6 addresses would let one attacker be millions of senders).
 */
export function senderKey(raw: string): string {
  const ip = cleanIp(raw);
  return isIP(ip) === 6 ? groups6(ip).slice(0, 4).join(':') + '::/64' : ip;
}

function v4(ip: string): number[] | null {
  const p = ip.split('.').map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : null;
}

/** Home / office network ranges (and CGNAT) — fine between your own PCs, never dialled on a stranger's say-so. */
export function isPrivateIp(raw: string): boolean {
  const ip = cleanIp(raw);
  const a = v4(ip);
  if (a) {
    return a[0] === 10 || (a[0] === 172 && a[1] >= 16 && a[1] <= 31) || (a[0] === 192 && a[1] === 168)
      || (a[0] === 100 && a[1] >= 64 && a[1] <= 127) || (a[0] === 169 && a[1] === 254);
  }
  return isIP(ip) === 6 && (/^f[cd]/.test(ip) || /^fe[89ab]/.test(ip));
}

export function isLoopback(raw: string): boolean {
  const ip = cleanIp(raw);
  return ip.startsWith('127.') || ip === '::1' || ip === 'localhost';
}

/**
 * Who is really asking. Through the Cloudflare tunnel every visitor reaches the node from this PC itself, and
 * Cloudflare puts their real address in CF-Connecting-IP (it overwrites any value a visitor sends). That header is
 * only believed on connections from this PC: anyone else could simply make it up.
 */
export function callerIp(req: { socket: { remoteAddress?: string }; headers: Record<string, string | string[] | undefined> }): string {
  const sock = cleanIp(req.socket.remoteAddress ?? '');
  const fwd = req.headers['cf-connecting-ip'];
  // The tunnel asks for its own name: a web page that tricks this PC's browser into calling the node ("DNS
  // rebinding") arrives under its own name instead, so it can't pass someone else's address off as the caller.
  const viaTunnel = /^[a-z0-9-]+\.trycloudflare\.com$/i.test(String(req.headers.host ?? ''));
  if (isLoopback(sock) && viaTunnel && typeof fwd === 'string' && isIP(cleanIp(fwd))) return cleanIp(fwd);
  return sock;
}

/** Never dial these: "this host", multicast, broadcast, reserved, documentation ranges. */
function isUnroutable(ip: string): boolean {
  const a = v4(ip);
  if (a) return a[0] === 0 || a[0] >= 224 || (a[0] === 192 && a[1] === 0 && a[2] === 2) || (a[0] === 198 && (a[1] === 18 || a[1] === 19));
  // IPv6: only the global unicast range (2000::/3) is real internet; private and loopback are handled
  // elsewhere. Everything else (::, ::/96 and 64:ff9b::/96 IPv4 embeddings, multicast...) is never dialled.
  if (isIP(ip) !== 6) return false;
  if (ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip)) return false;
  // 2002::/16 and 2001:0::/32 (6to4, Teredo) carry an IPv4 address inside, which may well be one of a home network.
  return !/^[23][0-9a-f]{0,3}:/.test(ip) || /^(2001:db8|2002):/.test(ip) || groups6(ip).slice(0, 2).join(':') === '2001:0';
}

export function isPublicIp(raw: string): boolean {
  const ip = cleanIp(raw);
  return isIP(ip) !== 0 && !isPrivateIp(ip) && !isLoopback(ip) && !isUnroutable(ip);
}

/** Groups addresses by network (/24 for IPv4, /48 for IPv6) so one network can't fill every peer slot. */
export function subnetKey(raw: string): string {
  const ip = cleanIp(raw);
  const a = v4(ip);
  if (a) return `${a[0]}.${a[1]}.${a[2]}`;
  return groups6(ip).slice(0, 3).join(':');
}

/** The wider network (/16 for IPv4, /32 for IPv6): whoever rents a few dozen servers often gets them all from one of these. */
export function rangeKey(raw: string): string {
  const ip = cleanIp(raw);
  const a = v4(ip);
  if (a) return `${a[0]}.${a[1]}`;
  return isIP(ip) === 6 ? groups6(ip).slice(0, 2).join(':') : ip;
}

export function splitHostPort(address: string): { host: string; port: number } {
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(address);
  return m ? { host: cleanIp(m[1]), port: Number(m[2]) } : { host: address, port: 0 };
}

/**
 * May we dial an address we heard about from `source`?
 * - you (manual or seed list): anything except unroutable addresses
 * - learned from the network: IP literals only (no hostnames to resolve), ports >= 1024,
 *   and home-network addresses only when they came from a home-network peer.
 *   This stops a stranger from using your node to poke at your router or other devices.
 */
export function dialable(address: string, source: 'manual' | 'network', sourceIp?: string): boolean {
  const { host, port } = splitHostPort(address);
  if (!port || port > 65535) return false;
  const kind = isIP(host);
  if (source === 'manual') return kind === 0 || !isUnroutable(host);
  if (kind === 0 || port < 1024 || isLoopback(host) || isUnroutable(host)) return false;
  if (isPrivateIp(host)) return !!sourceIp && (isPrivateIp(sourceIp) || isLoopback(sourceIp));
  return true;
}

// ---- rate limits & bans ------------------------------------------------------------------

/** Token bucket per IP: `burst` requests at once, refilling at `perSecond`. */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  private readonly perSecond: number;
  private readonly burst: number;
  constructor(perSecond: number, burst: number) {
    this.perSecond = perSecond;
    this.burst = burst;
    setInterval(() => {
      const cutoff = Date.now() - 10 * 60_000;
      for (const [k, b] of this.buckets) if (b.at < cutoff) this.buckets.delete(k);
    }, 60_000).unref();
  }

  take(rawIp: string, cost = 1): boolean {
    const ip = senderKey(rawIp);
    const now = Date.now();
    if (!this.buckets.has(ip) && this.buckets.size >= 50_000) this.buckets.delete(this.buckets.keys().next().value!);
    const b = this.buckets.get(ip) ?? { tokens: this.burst, at: now };
    b.tokens = Math.min(this.burst, b.tokens + ((now - b.at) / 1000) * this.perSecond);
    b.at = now;
    this.buckets.set(ip, b);
    if (b.tokens < cost) return false;
    b.tokens -= cost;
    return true;
  }

  /** Takes tokens for something already done, even if that leaves the sender in debt for a while. */
  charge(rawIp: string, cost: number) {
    const b = this.buckets.get(senderKey(rawIp));
    if (b) b.tokens = Math.max(-this.burst, b.tokens - cost);
  }
}

/** Misbehaviour points per IP; 100 points = banned for a day. Points fade by half every hour. */
export class BanList {
  private scores = new Map<string, { points: number; at: number }>();
  private banned = new Map<string, { until: number; reason: string }>();
  onBan: (ip: string, reason: string) => void = () => {};

  constructor() {
    // Forget points that have faded away and bans that have run out, so the lists can't grow forever.
    setInterval(() => {
      const now = Date.now();
      for (const [k, s] of this.scores) if (s.points * 0.5 ** ((now - s.at) / 3_600_000) < 1) this.scores.delete(k);
      for (const [k, b] of this.banned) if (b.until <= now) this.banned.delete(k);
    }, 10 * 60_000).unref();
  }

  isBanned(rawIp: string): boolean {
    const ip = senderKey(rawIp);
    const b = this.banned.get(ip);
    if (!b) return false;
    if (b.until > Date.now()) return true;
    this.banned.delete(ip);
    return false;
  }

  /** Adds points; returns true if this banned the IP. Loopback is never banned (it's you). */
  punish(rawIp: string, points: number, reason: string): boolean {
    if (isLoopback(rawIp) || this.isBanned(rawIp)) return false;
    const ip = senderKey(rawIp);
    const now = Date.now();
    if (!this.scores.has(ip) && this.scores.size >= 50_000) this.scores.delete(this.scores.keys().next().value!);
    const s = this.scores.get(ip) ?? { points: 0, at: now };
    s.points = s.points * 0.5 ** ((now - s.at) / 3_600_000) + points;
    s.at = now;
    this.scores.set(ip, s);
    if (s.points < 100) return false;
    this.scores.delete(ip);
    this.banned.set(ip, { until: now + 24 * 3_600_000, reason });
    this.onBan(ip, reason);
    return true;
  }

  list() {
    return [...this.banned.entries()].filter(([, b]) => b.until > Date.now()).map(([ip, b]) => ({ ip, ...b }));
  }
}
