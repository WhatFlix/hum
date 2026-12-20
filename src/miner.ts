// Hum miner: memory-hard Argon2d proof of work on the processor, one worker per CPU thread.
//
//   npm run mine                       rewards to the node wallet's first address
//   npm run mine -- --address hum...   pay rewards to a specific address
//   npm run mine -- --threads 4        use at most 4 threads (default: one per physical core)
//   npm run selftest                   check the miner's hashes match the node's, and benchmark
//
// Mining power (Pause / 25 / 50 / 75 / Max) from the dashboard sets how many threads work, and is
// picked up within a second. The miner runs at low priority, so anything you do on the PC comes first.
import { randomBytes } from 'node:crypto';
import { availableParallelism, constants, cpus, setPriority } from 'node:os';
import { parseArgs } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { DEFAULT_PORT, POW, TICKER } from './config.ts';
import { powHashBytes } from './block.ts';

// ---- worker: hashes nonces start, start+stride, ... until told to stop ---------------------

interface WorkMsg { type: 'work'; job: string; header: string; target: string; start: number; stride: number }
interface StopMsg { type: 'stop' }

if (!isMainThread) {
  let current: WorkMsg | null = null;
  let nonce = 0;
  let done = 0;
  parentPort!.on('message', (m: WorkMsg | StopMsg) => {
    if (m.type === 'stop') current = null;
    else { current = m; nonce = m.start; }
  });
  const loop = () => {
    if (current) {
      const job = current;
      const header = Buffer.from(job.header, 'hex');
      const target = Buffer.from(job.target, 'hex');
      const until = performance.now() + 100; // hash for ~100 ms, then check for messages
      while (performance.now() < until) {
        header.writeUInt32BE(nonce >>> 0, 76);
        const h = powHashBytes(header);
        done++;
        if (h.compare(target) <= 0) parentPort!.postMessage({ type: 'found', job: job.job, nonce: nonce >>> 0 });
        nonce += job.stride;
        if (nonce >= 2 ** 32) { current = null; parentPort!.postMessage({ type: 'exhausted', job: job.job }); break; }
      }
      parentPort!.postMessage({ type: 'hashes', n: done });
      done = 0;
      setImmediate(loop);
    } else {
      setTimeout(loop, 50);
    }
  };
  loop();
}

// ---- main thread ------------------------------------------------------------------------

const fmtRate = (hps: number) => (hps >= 1000 ? `${(hps / 1000).toFixed(2)} kH/s` : `${hps.toFixed(0)} H/s`);

async function main() {
  const { values: args } = parseArgs({
    options: {
      node: { type: 'string', default: `http://127.0.0.1:${DEFAULT_PORT}` },
      address: { type: 'string' },
      threads: { type: 'string' },
      selftest: { type: 'boolean', default: false },
    },
  });
  const api = async (path: string, body?: unknown): Promise<any> => {
    const res = await fetch(args.node + path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
    return json;
  };

  // Memory-hard mining is limited by cache and memory speed, not core count: past one thread per physical
  // core, extra threads only fight over the cache (measured on a Ryzen 5 1600: 6 threads 586 H/s, 12 threads 457 H/s).
  // So the default is half the logical processors (one per core on CPUs with hyper-threading / SMT).
  const logical = availableParallelism();
  const maxThreads = Math.max(1, Math.min(logical, Number(args.threads) || Math.ceil(logical / 2)));
  // 'AMD Ryzen 5 1600 Six-Core Processor' -> 'AMD Ryzen 5 1600', 'Intel(R) Core(TM) i5-8400 CPU @ 2.80GHz' -> 'Intel Core i5-8400'
  const cpuName = (cpus()[0]?.model ?? 'CPU').replace(/\((R|TM)\)/gi, '').replace(/\s+\S+-Core Processor|\s+Processor|\s+CPU @.*|\s+with Radeon.*/gi, '').trim().replace(/\s+/g, ' ') || 'CPU';
  // Background-friendly: the OS runs anything else on the PC before the miner.
  try { setPriority(0, constants.priority.PRIORITY_LOW); } catch { /* not allowed: run at normal priority */ }

  const workers = Array.from({ length: maxThreads }, () => new Worker(new URL(import.meta.url), { workerData: {}, execArgv: ['--no-warnings'] }));
  let hashes = 0;
  const found: { job: string; nonce: number }[] = [];
  for (const w of workers) {
    w.on('message', (m) => {
      if (m.type === 'hashes') hashes += m.n;
      else if (m.type === 'found') found.push(m);
    });
    w.on('error', (e) => { console.error('worker error:', e.message); process.exit(1); });
  }

  if (args.selftest) return selfTest(workers, maxThreads, cpuName, () => hashes);

  let address = args.address;
  if (!address) {
    const wallet = await api('/api/wallet').catch((e) => {
      throw new Error(`Can't reach the node at ${args.node} (${e.message}). Start it first with: npm start`);
    });
    address = wallet[0].address as string;
  }
  const minerId = randomBytes(6).toString('hex');
  console.log(`Mining ${POW.algorithm} (${POW.memoryKiB / 1024} MiB per guess) on ${cpuName}, up to ${maxThreads} threads`);
  console.log(`Rewards to ${address}\n`);

  let job: any = null;
  let jobFetched = 0;
  let power = -1;
  let active = 0; // threads currently working
  let windowStart = performance.now();

  /** Sends the current job to the first `active` workers and stops the rest. */
  const dispatch = () => {
    workers.forEach((w, i) => w.postMessage(i < active && job
      ? { type: 'work', job: job.id, header: job.header, target: job.target, start: i, stride: active } satisfies WorkMsg
      : { type: 'stop' } satisfies StopMsg));
  };
  const device = () => `${cpuName} · ${active} thread${active === 1 ? '' : 's'}`;

  for (;;) {
    try {
      const info = await api('/api/info');
      if (info.miningPower !== power) {
        power = info.miningPower ?? 100;
        active = power === 0 ? 0 : Math.max(1, Math.round((maxThreads * power) / 100));
        console.log(power ? `Mining power ${power}%: ${active} of ${maxThreads} threads` : 'Paused from the dashboard');
        dispatch();
      }
      if (!job || info.tipHash !== job.prevHash || Date.now() - jobFetched > 5_000) {
        const fresh = await api(`/api/mining/template?address=${address}`);
        if (fresh.height !== job?.height) console.log(`Working on block #${fresh.height}  (reward ${fresh.reward / 1e8} ${TICKER}, ${fresh.txCount} tx)`);
        job = fresh;
        jobFetched = Date.now();
        found.length = 0;
        dispatch();
      }
    } catch (e: any) {
      console.log(`Node unreachable (${e.message}), retrying in 3s...`);
      job = null;
      workers.forEach((w) => w.postMessage({ type: 'stop' }));
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }

    const hit = found.find((f) => f.job === job.id);
    if (hit) {
      found.length = 0;
      const time = Buffer.from(job.header, 'hex').readUInt32BE(68);
      try {
        const r = await api('/api/mining/submit', { id: job.id, time, nonce: hit.nonce });
        console.log(`\u2714 Block #${r.height} mined!  ${r.hash.slice(0, 20)}...  +${job.reward / 1e8} ${TICKER}`);
      } catch (e: any) {
        console.log(`\u2718 Block rejected: ${e.message}`);
      }
      job = null; // next loop fetches a fresh template
      continue;
    }

    const elapsed = (performance.now() - windowStart) / 1000;
    if (elapsed >= 5) {
      const rate = hashes / elapsed;
      hashes = 0;
      windowStart = performance.now();
      if (active) console.log(`  ${fmtRate(rate)}`);
      api('/api/mining/report', { id: minerId, device: active ? device() : `${cpuName} · paused`, hashrate: active ? rate : 0, address }).catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function selfTest(workers: Worker[], threads: number, cpuName: string, read: () => number) {
  console.log(`1) Worker hashes vs the node's check...`);
  // An easy target (about 1 in 16 guesses qualifies): every nonce a worker reports must really pass.
  const header = randomBytes(80);
  const target = Buffer.from('0fff' + 'f'.repeat(60), 'hex');
  const hits: number[] = [];
  const onMsg = (m: any) => { if (m.type === 'found') hits.push(m.nonce); };
  workers.forEach((w) => w.on('message', onMsg));
  workers.forEach((w, i) => w.postMessage({ type: 'work', job: 'test', header: header.toString('hex'), target: target.toString('hex'), start: i, stride: threads }));
  await new Promise((r) => setTimeout(r, 3000));
  workers.forEach((w) => w.postMessage({ type: 'stop' }));
  await new Promise((r) => setTimeout(r, 300));
  const guesses = read();
  let bad = 0;
  for (const n of hits) {
    header.writeUInt32BE(n, 76);
    if (powHashBytes(header).compare(target) > 0) bad++;
  }
  console.log(`   ${hits.length} qualifying hashes found, ${bad} wrong`);
  if (bad || hits.length === 0) throw new Error('miner hashes do not match');
  console.log('   ok');
  console.log(`2) Speed: ${fmtRate(guesses / 3)} on ${cpuName} with ${threads} threads (${POW.algorithm}, ${POW.memoryKiB / 1024} MiB per guess)`);
  process.exit(0);
}

if (isMainThread) {
  main().catch((e) => {
    console.error('Error:', e.message);
    process.exit(1);
  });
}
