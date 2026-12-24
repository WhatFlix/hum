// Asks your home router to forward the P2P port to this PC (UPnP IGD), so people on the
// internet can connect to your node. Only the P2P port is ever forwarded: the wallet and the
// phone dashboard stay on your home network.
//
// The forward is a 2-hour lease that the node renews every 30 minutes, so if the node stops
// (or the PC is off) the router closes the port by itself. Turning it off removes it right away.
import { createSocket } from 'node:dgram';
import { connect } from 'node:net';
import { isPrivateIp, isPublicIp } from './netguard.ts';

const SSDP = { host: '239.255.255.250', port: 1900 };
const SERVICES = [
  'urn:schemas-upnp-org:service:WANIPConnection:2',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
];
const LEASE = 2 * 3600;

interface Gateway { controlUrl: string; service: string; host: string; port: number }

export interface UpnpStatus {
  state: 'off' | 'opening' | 'open' | 'failed';
  externalIp?: string;
  port?: number;
  /** your internet provider shares one public address between customers: nobody can reach you */
  cgnat?: boolean;
  error?: string;
  since?: number;
}

/** Finds the router: SSDP multicast search, then its device description. */
async function discover(timeoutMs = 3000): Promise<Gateway> {
  const locations = await new Promise<string[]>((resolve) => {
    const found = new Set<string>();
    const sock = createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('message', (msg) => {
      const loc = /^location:\s*(\S+)/im.exec(msg.toString())?.[1];
      if (loc) found.add(loc);
    });
    sock.on('error', () => {});
    sock.bind(() => {
      for (const st of ['urn:schemas-upnp-org:device:InternetGatewayDevice:1', 'urn:schemas-upnp-org:device:InternetGatewayDevice:2', ...SERVICES]) {
        const m = `M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP.host}:${SSDP.port}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`;
        sock.send(m, SSDP.port, SSDP.host);
      }
    });
    setTimeout(() => { sock.close(); resolve([...found]); }, timeoutMs);
  });
  for (const loc of locations) {
    let url: URL;
    try { url = new URL(loc); } catch { continue; }
    // A router lives on the home network; ignore anything else that answers.
    if (url.protocol !== 'http:' || !isPrivateIp(url.hostname)) continue;
    try {
      const xml = await (await fetch(url, { signal: AbortSignal.timeout(4000) })).text();
      for (const service of SERVICES) {
        const block = new RegExp(`<serviceType>${service}</serviceType>[\\s\\S]*?<controlURL>([^<]+)</controlURL>`).exec(xml);
        if (block) {
          const base = /<URLBase>([^<]+)<\/URLBase>/.exec(xml)?.[1] ?? url.origin;
          return { controlUrl: new URL(block[1].trim(), base).href, service, host: url.hostname, port: Number(url.port || 80) };
        }
      }
    } catch { /* try the next one */ }
  }
  throw new Error('no UPnP router found (it may be switched off in your router settings)');
}

async function soap(gw: Gateway, action: string, args: Record<string, string | number>): Promise<string> {
  const body = `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${gw.service}">${
    Object.entries(args).map(([k, v]) => `<${k}>${v}</${k}>`).join('')}</u:${action}></s:Body></s:Envelope>`;
  const res = await fetch(gw.controlUrl, {
    method: 'POST',
    headers: { 'content-type': 'text/xml; charset="utf-8"', soapaction: `"${gw.service}#${action}"` },
    body,
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  if (!res.ok) {
    const code = /<errorCode>(\d+)<\/errorCode>/.exec(text)?.[1];
    const desc = /<errorDescription>([^<]*)<\/errorDescription>/.exec(text)?.[1];
    throw Object.assign(new Error(`router said no (${code ?? res.status}${desc ? ` ${desc}` : ''})`), { code });
  }
  return text;
}

/** This PC's address as the router sees it. */
function localAddressFor(gw: Gateway): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(gw.port, gw.host, () => { const a = s.localAddress!; s.destroy(); resolve(a.replace(/^::ffff:/, '')); });
    s.on('error', reject);
    s.setTimeout(4000, () => { s.destroy(); reject(new Error('router did not answer')); });
  });
}

export class PortMapper {
  status: UpnpStatus = { state: 'off' };
  private gw?: Gateway;
  private timer?: NodeJS.Timeout;
  private lease = LEASE;
  private readonly port: number;
  /** The router was asked to forward the port and hasn't confirmed taking that off again. */
  mapped = false;
  log: (m: string) => void = (m) => console.log(`[upnp] ${m}`);

  constructor(port: number) {
    this.port = port;
  }

  /** Discovery only: finds the router and asks for its public address. Changes nothing. */
  static async probe(): Promise<{ router: string; externalIp: string }> {
    const gw = await discover();
    const ip = /<NewExternalIPAddress>([^<]*)<\/NewExternalIPAddress>/.exec(await soap(gw, 'GetExternalIPAddress', {}))?.[1] ?? '';
    return { router: gw.host, externalIp: ip };
  }

  private last: Promise<unknown> = Promise.resolve();
  /** One at a time, in the order asked: closing while the router is still opening must close it afterwards. */
  private inTurn<T>(job: () => Promise<T>): Promise<T> {
    const mine = this.last.then(job);
    this.last = mine.catch(() => {});
    return mine;
  }

  private wanted = false;
  open(): Promise<UpnpStatus> { this.wanted = true; return this.inTurn(() => this.openNow()); }
  close(): Promise<UpnpStatus> { this.wanted = false; return this.inTurn(() => this.closeNow()); }

  private async openNow(): Promise<UpnpStatus> {
    clearInterval(this.timer);
    this.status = { state: 'opening' };
    try {
      this.gw ??= await discover();
      await this.map();
      const ip = /<NewExternalIPAddress>([^<]*)<\/NewExternalIPAddress>/.exec(await soap(this.gw, 'GetExternalIPAddress', {}))?.[1] ?? '';
      this.status = { state: 'open', port: this.port, externalIp: ip, cgnat: !!ip && !isPublicIp(ip), since: Date.now() };
      this.log(`router forwards port ${this.port} to this PC; public address ${ip || 'unknown'}${this.status.cgnat ? ' (shared by your provider: CGNAT)' : ''}`);
      this.renewIn(30 * 60_000);
    } catch (e: any) {
      this.fail(e);
    }
    return this.status;
  }

  /** Renews the 2-hour forward. A router that's busy or restarting is asked again every minute, not given up on. */
  private renewIn(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      const mine = this.timer;
      let next = 30 * 60_000;
      // In turn with open and close, so it can't open the port again just after it was closed.
      try { await this.inTurn(async () => { if (this.timer === mine) await this.map(); }); } catch (e: any) {
        this.log(`could not renew the router's forward (${e?.message ?? e}); trying again in a minute`);
        next = 60_000;
        this.gw = undefined; // it may come back with another control address: look for it again
      }
      if (this.timer === mine) this.renewIn(next); // not if it was closed meanwhile
    }, ms);
    this.timer.unref();
  }

  private async map() {
    const gw = this.gw ??= await discover();
    const client = await localAddressFor(gw);
    if (!this.wanted) throw new Error('switched off meanwhile');
    const args = (lease: number) => ({
      NewRemoteHost: '', NewExternalPort: this.port, NewProtocol: 'TCP', NewInternalPort: this.port,
      NewInternalClient: client, NewEnabled: 1, NewPortMappingDescription: 'Groat node', NewLeaseDuration: lease,
    });
    try {
      await soap(gw, 'AddPortMapping', args(this.lease));
    } catch (e: any) {
      if (e.code !== '725') throw e; // 725: this router only does permanent forwards
      this.lease = 0;
      await soap(gw, 'AddPortMapping', args(0));
    }
    this.mapped = true;
  }

  private fail(e: any) {
    clearInterval(this.timer);
    const msg = e?.code === '718' ? `port ${this.port} is already forwarded to another device on your network` : String(e?.message ?? e);
    this.status = { state: 'failed', error: msg };
    this.log(`could not open the router port: ${msg}`);
  }

  /** True once the router has made a permanent forward (it doesn't support ones that expire). */
  get permanent(): boolean {
    return this.lease === 0 && this.mapped;
  }

  /**
   * Removes a permanent forward left behind when the PC lost power while open to the internet.
   * Quiet, and true once it's certainly gone.
   */
  async removeLeftover(): Promise<boolean> {
    try {
      this.gw ??= await discover();
      await soap(this.gw, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: this.port, NewProtocol: 'TCP' });
      this.log(`removed a leftover forward of port ${this.port} from the router`);
      return true;
    } catch (e: any) {
      return e?.code === '714'; // 714: the router has no such forward. Anything else: it may still be there
    }
  }

  private async closeNow(): Promise<UpnpStatus> {
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.mapped) {
      try { this.gw ??= await discover(); } catch { /* said below */ }
    }
    if (this.gw && this.mapped) {
      await soap(this.gw, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: this.port, NewProtocol: 'TCP' })
        .then(() => { this.mapped = false; this.log(`closed port ${this.port} on the router`); })
        .catch((e) => this.log(`could not remove the forward (${e.message}); ${this.lease ? 'it expires on its own' : 'Groat tries again when it next starts'}`));
    }
    this.status = { state: 'off' };
    return this.status;
  }
}
