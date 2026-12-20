// One-time move to a renamed coin (new name, ticker, address prefix and chain id in config.ts).
// Unlike upgrade.ts this keeps your keys: each address keeps the same key and hash, only the
// prefix changes, and the new chain's first block pays it the balance it had on the old chain.
//
//   node --no-warnings src/rebrand.ts <old-wallet.json> <old-balances.json>
//
// <old-wallet.json>   the old data/wallet.json (keys)
// <old-balances.json> the old node's GET /api/wallet output: [{ label, address, balance }]
// Writes data/wallet.json, genesis.json and data/rebrand.json. Move the old data/ and genesis.json away first.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAIN_ID, COIN_NAME, GENESIS_MESSAGE, TICKER } from './config.ts';
import { GENESIS_FILE, type GenesisSpec } from './chain.ts';
import { addressFromPublicKey } from './crypto.ts';
import { formatCoins } from './tx.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = join(root, 'data');
const [walletFile, balancesFile] = process.argv.slice(2);
if (!walletFile || !balancesFile) throw new Error('usage: node --no-warnings src/rebrand.ts <old-wallet.json> <old-balances.json>');
if (existsSync(join(dataDir, 'wallet.json'))) throw new Error('data/wallet.json already exists: move the old data folder away first');
if (existsSync(GENESIS_FILE)) throw new Error('genesis.json already exists: move the old one away first');

const keys: any[] = JSON.parse(readFileSync(walletFile, 'utf8')).keys;
const balances: { address: string; balance: number }[] = JSON.parse(readFileSync(balancesFile, 'utf8'));
const spec: GenesisSpec = { chainId: CHAIN_ID, time: Math.floor(Date.now() / 1000), message: GENESIS_MESSAGE, allocations: [] };
const mapping = [];
let total = 0;
for (const k of keys) {
  const address = addressFromPublicKey(k.publicKey); // same key, new prefix
  const balance = balances.find((b) => b.address === k.address)?.balance ?? 0;
  if (balance > 0) spec.allocations.push({ to: address, amount: balance, memo: `Carried over to ${COIN_NAME}: ${k.label}`.slice(0, 80) });
  mapping.push({ label: k.label, old: k.address, new: address, balance });
  total += balance;
  k.address = address;
  console.log(`${k.label}: ${formatCoins(balance)} ${TICKER}\n  ${address}`);
}
const unknown = balances.filter((b) => b.balance > 0 && !mapping.some((m) => m.old === b.address));
if (unknown.length) throw new Error(`balances for addresses not in the wallet: ${unknown.map((b) => b.address).join(', ')}`);

mkdirSync(dataDir, { recursive: true });
writeFileSync(join(dataDir, 'wallet.json'), JSON.stringify({ keys }, null, 2), { mode: 0o600 });
writeFileSync(GENESIS_FILE, JSON.stringify(spec, null, 2) + '\n');
writeFileSync(join(dataDir, 'rebrand.json'), JSON.stringify(mapping, null, 2) + '\n');
console.log(`\n${COIN_NAME}: ${formatCoins(total)} ${TICKER} carried over in ${spec.allocations.length} balance(s).`);
