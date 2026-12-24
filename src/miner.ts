// Groat miner: memory-hard Argon2d proof of work on the graphics card (WebGPU) and/or the processor.
//
//   npm run mine                       rewards to the node wallet's first address
//   npm run mine -- --address groat...   pay rewards to a specific address
//   npm run mine -- --threads 4        use at most 4 processor threads (default: one per physical core)
//   npm run mine -- --no-gpu           never touch the graphics card
//   npm run selftest                   check the miner's hashes match the node's, and benchmark
//   npm run selftest -- --gpu          the same for the graphics card
//
// The dashboard picks what mines (processor, graphics card or both) and the mining power
// (Pause / 25 / 50 / 75 / Max): fewer processor threads, or graphics-card rests between batches.
// Every graphics-card result is re-checked on the processor before it is sent to the node.
import { randomBytes } from 'node:crypto';
import { availableParallelism, constants, cpus, setPriority } from 'node:os';
import { parseArgs } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { DEFAULT_PORT, POW, TICKER } from './config.ts';
import { powHashBytes } from './block.ts';
import { GpuMiner } from './gpu.ts';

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
      gpu: { type: 'boolean', default: false },
      'no-gpu': { type: 'boolean', default: false },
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

  if (args.selftest && args.gpu) return gpuSelfTest();
  if (args.selftest) return selfTest(workers, maxThreads, cpuName, () => hashes);

  let address = args.address;
  if (!address) {
    // At start-up (e.g. after a power cut) the node may still be checking its chain: wait for it.
    for (let tries = 0; ; tries++) {
      try {
        const wallet = await api('/api/wallet');
        address = wallet[0].address as string;
        break;
      } catch (e: any) {
        if (tries === 0) console.log(`Waiting for the node at ${args.node} (${e.message}). Start it with: npm start`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }
  const minerId = randomBytes(6).toString('hex');
  console.log(`Mining ${POW.algorithm} (${POW.memoryKiB / 1024} MiB per guess). Processor: ${cpuName}, up to ${maxThreads} threads`);
  console.log(`Rewards to ${address}\n`);

  let job: any = null;
  let jobFetched = 0;
  /** Recent templates. A hit on an older template for the same tip is still a valid block, so it is kept. */
  const jobs = new Map<string, { prevHash: string; time: number }>();
  let power = -1;
  let joining = false; // the node doesn't have the real chain yet, so there is nothing worth mining
  let mode = '';   // what the dashboard says should mine: 'cpu' | 'gpu' | 'both'
  let active = 0;  // processor threads currently working
  let useGpu = false;
  let gpu: GpuMiner | null = null;
  let gpuHashes = 0;
  let gpuBad = 0;
  let windowStart = performance.now();

  /** Works out who mines from the power level, the device setting and whether the graphics card is ready. */
  const plan = () => {
    const wantsGpu = mode === 'gpu' || mode === 'both';
    useGpu = !!gpu && power > 0 && wantsGpu;
    const cpuOn = power > 0 && (mode === 'cpu' || mode === 'both' || !useGpu);
    active = cpuOn ? Math.max(1, Math.round((maxThreads * power) / 100)) : 0;
  };

  /** Sends the current job to the first `active` workers and stops the rest. */
  const dispatch = () => {
    workers.forEach((w, i) => w.postMessage(i < active && job
      ? { type: 'work', job: job.id, header: job.header, target: job.target, start: i, stride: active } satisfies WorkMsg
      : { type: 'stop' } satisfies StopMsg));
  };
  const device = () => [
    active ? `${cpuName} · ${active} thread${active === 1 ? '' : 's'}` : '',
    useGpu && gpu ? gpu.name : '',
  ].filter(Boolean).join(' + ');

  // The graphics card needs its program compiled first (from a few seconds to about a minute); the
  // processor mines meanwhile.
  let gpuError: string | undefined;
  const startGpu = (retry = false) => {
    if (!gpuError) console.log(retry ? 'Trying the graphics card again...' : 'Preparing the graphics card...');
    GpuMiner.open().then(({ gpu: g, error }) => {
      if (!g) {
        if (error !== gpuError) console.log(`Graphics card not used: ${error}`);
        gpuError = error;
        // It may just not be ready yet (at login), or be busy with a game. Without its package it never will be.
        if (!/not installed/.test(error ?? '')) setTimeout(() => startGpu(true), 5 * 60_000);
        return;
      }
      gpu = g;
      gpuError = undefined;
      console.log(`Graphics card ready: ${g.name} (${g.lanes} guesses at a time)`);
      plan();
      dispatch();
      gpuLoop();
    });
  };
  if (!args['no-gpu']) startGpu();

  /** Keeps the graphics card busy with the current job; rests between batches below Max power. */
  const gpuLoop = async () => {
    let jobId = '';
    let nonce = 0;
    for (;;) {
      if (!gpu || !useGpu || !job) { await new Promise((r) => setTimeout(r, 200)); continue; }
      const j = job;
      if (j.id !== jobId) { jobId = j.id; nonce = 0x80000000; } // the processor counts up from 0, the card from 2^31
      const header = Buffer.from(j.header, 'hex');
      const target = Buffer.from(j.target, 'hex');
      let r;
      try {
        r = await gpu.run(header, nonce, gpu.lanes, target);
      } catch (e: any) {
        // e.g. a driver reset. Mine on the processor meanwhile and reconnect the card shortly.
        console.log(`Graphics card stopped working (${e?.message ?? e}); mining on the processor and retrying in 30 s`);
        gpu?.close();
        gpu = null; plan(); dispatch();
        setTimeout(() => startGpu(true), 30_000);
        return;
      }
      nonce += gpu.lanes;
      gpuHashes += gpu.lanes;
      for (const n of r.nonces) {
        header.writeUInt32BE(n >>> 0, 76);
        if (powHashBytes(header).compare(target) <= 0) found.push({ job: j.id, nonce: n >>> 0 });
        else if (++gpuBad <= 3) console.log(`Graphics card result for nonce ${n} failed the processor's check; ignored`);
      }
      if (nonce >= 2 ** 32 - gpu.lanes) { while (job === j) await new Promise((res) => setTimeout(res, 100)); }
      if (power > 0 && power < 100) await new Promise((res) => setTimeout(res, (r.ms * (100 - power)) / power));
    }
  };

  for (;;) {
    try {
      const info = await api('/api/info');
      if (info.miningPower !== power || (info.miningDevice ?? 'gpu') !== mode) {
        power = info.miningPower ?? 100;
        mode = info.miningDevice ?? 'gpu';
        plan();
        console.log(power ? `Mining power ${power}%: ${device() || 'nothing'}` : 'Paused from the dashboard');
        dispatch();
      }
      // Follow the wallet's main address (it changes when a wallet is restored from its recovery phrase).
      if (!args.address && info.rewardAddress && info.rewardAddress !== address) {
        address = info.rewardAddress;
        console.log(`Rewards now go to ${address}`);
        job = null;
      }
      if (info.joiningUntil) {
        if (!joining) console.log('Waiting for the node to download the Groat chain from another one. Mining starts by itself after that.');
        joining = true;
        if (job) { job = null; dispatch(); }
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      joining = false;
      if (!job || info.tipHash !== job.prevHash || Date.now() - jobFetched > 5_000) {
        const fresh = await api(`/api/mining/template?address=${address}`);
        if (fresh.height !== job?.height) console.log(`Working on block #${fresh.height}  (reward ${fresh.reward / 1e8} ${TICKER}, ${fresh.txCount} tx)`);
        job = fresh;
        jobFetched = Date.now();
        jobs.set(fresh.id, { prevHash: fresh.prevHash, time: Buffer.from(fresh.header, 'hex').readUInt32BE(68) });
        while (jobs.size > 50) jobs.delete(jobs.keys().next().value!);
        // Hits for an older tip can no longer extend the chain; hits for this tip are kept.
        for (let i = found.length - 1; i >= 0; i--) if (jobs.get(found[i].job)?.prevHash !== fresh.prevHash) found.splice(i, 1);
        dispatch();
      }
    } catch (e: any) {
      console.log(`Node unreachable (${e.message}), retrying in 3s...`);
      job = null;
      workers.forEach((w) => w.postMessage({ type: 'stop' }));
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }

    const hit = found.find((f) => jobs.get(f.job)?.prevHash === job.prevHash);
    if (hit) {
      found.splice(found.indexOf(hit), 1);
      const time = jobs.get(hit.job)!.time;
      try {
        const r = await api('/api/mining/submit', { id: hit.job, time, nonce: hit.nonce });
        console.log(`\u2714 Block #${r.height} mined!  ${r.hash.slice(0, 20)}...  +${job.reward / 1e8} ${TICKER}`);
      } catch (e: any) {
        console.log(`\u2718 Block rejected: ${e.message}`);
      }
      job = null; // next loop fetches a fresh template
      continue;
    }

    const elapsed = (performance.now() - windowStart) / 1000;
    if (elapsed >= 5) {
      const rate = (hashes + gpuHashes) / elapsed;
      hashes = 0;
      gpuHashes = 0;
      windowStart = performance.now();
      const working = active > 0 || useGpu;
      if (working) console.log(`  ${fmtRate(rate)}`);
      api('/api/mining/report', { id: minerId, device: working ? device() : `${gpu?.name ?? cpuName} · paused`, hashrate: working ? rate : 0, address, gpu: gpu?.name }).catch(() => {});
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

async function gpuSelfTest() {
  console.log('Preparing the graphics card...');
  const t0 = performance.now();
  const { gpu, error } = await GpuMiner.open();
  if (!gpu) throw new Error(`no graphics card mining: ${error}`);
  console.log(`   ${gpu.name}, ${gpu.lanes} guesses at a time, ready in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  console.log('1) Graphics-card hashes vs the node\'s check...');
  const header = randomBytes(80);
  const target = Buffer.from('03ff' + 'f'.repeat(60), 'hex'); // about 1 in 64 guesses qualifies
  const r = await gpu.run(header, 7, gpu.lanes, target, true);
  let wrong = 0, expected = 0;
  for (let i = 0; i < gpu.lanes; i++) {
    header.writeUInt32BE(7 + i, 76);
    const cpu = powHashBytes(header);
    if (!cpu.equals(r.tags!.subarray(i * 32, i * 32 + 32))) wrong++;
    if (cpu.compare(target) <= 0) expected++;
  }
  console.log(`   ${gpu.lanes - wrong} of ${gpu.lanes} hashes identical, ${Math.min(expected, 15)} qualifying found by both`);
  if (wrong || r.nonces.length !== Math.min(expected, 15)) throw new Error('graphics-card hashes do not match');
  console.log('   ok');
  let n = 0;
  const s = performance.now();
  while (performance.now() - s < 5000) { await gpu.run(header, n, gpu.lanes, target); n += gpu.lanes; }
  console.log(`2) Speed: ${fmtRate(n / ((performance.now() - s) / 1000))} on ${gpu.name} (${POW.algorithm}, ${POW.memoryKiB / 1024} MiB per guess)`);
  process.exit(0);
}

if (isMainThread) {
  main().catch((e) => {
    console.error('Error:', e.message);
    process.exit(1);
  });
}
