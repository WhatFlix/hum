// Protection for a node that strangers on the internet can reach:
// which addresses are safe to dial, per-IP rate limits, and bans for misbehaving peers.
import { isIP } from 'node:net';

/** "::ffff:1.2.3.4" -> "1.2.3.4" */
export const cleanIp = (ip: string) => ip.replace(/^::ffff:/i, '');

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
  const l = ip.toLowerCase();
  return /^f[cd]/.test(l) || /^fe[89ab]/.test(l);
}

export function isLoopback(raw: string): boolean {
  const ip = cleanIp(raw);
  return ip.startsWith('127.') || ip === '::1' || ip === 'localhost';
}

/** Never dial these: "this host", multicast, broadcast, reserved, documentation ranges. */
function isUnroutable(ip: string): boolean {
  const a = v4(ip);
  if (a) return a[0] === 0 || a[0] >= 224 || (a[0] === 192 && a[1] === 0 && a[2] === 2) || (a[0] === 198 && (a[1] === 18 || a[1] === 19));
  const l = ip.toLowerCase();
  return l === '::' || l.startsWith('ff') || l.startsWith('2001:db8');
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
  return ip.toLowerCase().split(':').slice(0, 3).join(':');
}

export function splitHostPort(address: string): { host: string; port: number } {
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(address);
  return m ? { host: m[1], port: Number(m[2]) } : { host: address, port: 0 };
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

  take(ip: string, cost = 1): boolean {
    const now = Date.now();
    const b = this.buckets.get(ip) ?? { tokens: this.burst, at: now };
    b.tokens = Math.min(this.burst, b.tokens + ((now - b.at) / 1000) * this.perSecond);
    b.at = now;
    this.buckets.set(ip, b);
    if (b.tokens < cost) return false;
    b.tokens -= cost;
    return true;
  }
}

/** Misbehaviour points per IP; 100 points = banned for a day. Points fade by half every hour. */
export class BanList {
  private scores = new Map<string, { points: number; at: number }>();
  private banned = new Map<string, { until: number; reason: string }>();
  onBan: (ip: string, reason: string) => void = () => {};

  isBanned(ip: string): boolean {
    const b = this.banned.get(cleanIp(ip));
    if (!b) return false;
    if (b.until > Date.now()) return true;
    this.banned.delete(cleanIp(ip));
    return false;
  }

  /** Adds points; returns true if this banned the IP. Loopback is never banned (it's you). */
  punish(rawIp: string, points: number, reason: string): boolean {
    const ip = cleanIp(rawIp);
    if (isLoopback(ip) || this.isBanned(ip)) return false;
    const now = Date.now();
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
