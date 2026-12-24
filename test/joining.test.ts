// A brand-new node mines nothing until it has the real chain: before that it could only make a private chain whose
// coins vanish when it connects.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Chain } from '../src/chain.ts';
import { CHECKPOINTS } from '../src/config.ts';
import { cleanupAll, grow, tempChain, tempDir, who } from './helpers.ts';

const nodes: ChildProcess[] = [];
after(async () => {
  await Promise.all(nodes.map((n) => n.exitCode !== null ? null : new Promise((r) => { n.once('exit', r); n.kill(); })));
  cleanupAll();
});

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}
async function startNode(...extra: string[]) {
  const [port, p2p] = [await freePort(), await freePort()];
  const node = spawn(process.execPath, ['--no-warnings', fileURLToPath(new URL('../src/server.ts', import.meta.url)), '--port', String(port), '--p2p-port', String(p2p), '--phone-port', '0', '--data', tempDir(), ...extra], { stdio: 'ignore' });
  nodes.push(node);
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/info`)).ok) return { url: `http://127.0.0.1:${port}`, p2p: `http://127.0.0.1:${p2p}` }; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the node did not start');
}

describe('joining the network', () => {
  test('a chain is still joining until it reaches the last checkpoint', () => {
    const real = tempChain();
    grow(real, who().addr, 3);
    const c = new Chain(tempDir(), { checkpoints: [[1, real.blocks[1].hash], [2, real.blocks[2].hash]] });
    assert.equal(c.joiningUntil, 2);
    for (const n of [1, 2]) {
      assert.equal(c.addBlock(real.blocks[n], { checkPow: false }), null);
      assert.equal(c.joiningUntil, n === 1 ? 2 : 0);
    }
    assert.equal(new Chain(tempDir(), { checkpoints: [] }).joiningUntil, 0, 'a chain with no checkpoints can always mine');
  });

  test('a new node gives no work to its miner or to phones, and says why', async () => {
    const { url, p2p } = await startNode();
    const info = await (await fetch(`${url}/api/info`)).json() as any;
    assert.equal(info.joiningUntil, CHECKPOINTS.at(-1)![0]);
    const pc = await fetch(`${url}/api/mining/template?address=${info.rewardAddress}`);
    assert.equal(pc.status, 409);
    assert.match(((await pc.json()) as any).error, /downloaded the Groat chain/);
    // The network port also has to answer on a computer without IPv6.
    const phone = await fetch(`${p2p}/wallet/api/work?a=${info.rewardAddress}`);
    assert.equal(phone.status, 409);
  });

  test('--solo mines anyway, for a throwaway test chain', async () => {
    const { url } = await startNode('--solo');
    const info = await (await fetch(`${url}/api/info`)).json() as any;
    assert.equal(info.joiningUntil, 0);
    assert.equal((await fetch(`${url}/api/mining/template?address=${info.rewardAddress}`)).status, 200);
  });
});
