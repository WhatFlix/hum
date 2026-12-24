// Prints new CHECKPOINTS lines for src/config.ts from this computer's own chain, to be pasted in before a release:
//   npm run checkpoints                  every 10,000th block that is more than two days old
//   npm run checkpoints -- --every 5000 --data "D:\Groat Data"
//
// Only reads the chain file, so it's safe while Groat is running. Run it on two computers that synced separately and
// compare: a checkpoint is a promise to everyone who installs the release, so it must be the chain everybody has.
import { createReadStream } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { hashHeader, type BlockHeader } from './block.ts';
import { CHECKPOINTS, MAX_REORG_DEPTH } from './config.ts';
import { DEFAULT_DATA_DIR } from './paths.ts';

/** Reads heights and ids from a chain file, checking that every block links to the one before. */
export async function findCheckpoints(file: string, every: number, minDepth = 2 * MAX_REORG_DEPTH, known = CHECKPOINTS): Promise<{ height: number; found: [number, string][] }> {
  const old = new Map(known);
  const marks: [number, string][] = [];
  let height = 0;
  let prev = '';
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let header: BlockHeader;
    try { header = JSON.parse(line).header; } catch { break; } // the block being written right now, or a damaged end
    if (prev && header.prevHash !== prev) throw new Error(`block ${height + 1} does not link to the one before it`);
    height++;
    prev = hashHeader(header);
    const expected = old.get(height);
    if (expected && expected !== prev) throw new Error(`block ${height} does not match the checkpoint already in config.ts: this is not the real chain`);
    if (height % every === 0 && !expected) marks.push([height, prev]);
  }
  return { height, found: marks.filter(([h]) => h <= height - minDepth) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { data: { type: 'string', default: DEFAULT_DATA_DIR }, every: { type: 'string', default: '10000' } } });
  const every = Number(values.every);
  if (!Number.isInteger(every) || every < 1) throw new Error('--every must be a whole number of blocks');
  const { height, found } = await findCheckpoints(join(values.data!, 'blocks.jsonl'), every);
  console.log(`Chain height ${height}. ${found.length ? 'Add these to CHECKPOINTS in src/config.ts:' : 'No new checkpoints: the chain needs to be two days past one.'}\n`);
  for (const [h, hash] of found) console.log(`  [${h}, '${hash}'],`);
}
