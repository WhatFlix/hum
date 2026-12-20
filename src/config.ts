// Hum consensus parameters. Changing any of these after you have mined
// blocks makes the existing chain invalid — delete the data/ folder to restart.

export const COIN_NAME = 'Hum';
export const TICKER = 'HUM';
export const ADDRESS_PREFIX = 'hum';
/** Post-quantum signatures, fair (memory-hard) mining, 5-second blocks. Signed into every transaction. */
export const CHAIN_ID = 'hum-fair-1';

/** Base units per coin (like satoshis). 1 HUM = 100,000,000 units. */
export const COIN = 100_000_000;

/** Seconds we aim for between blocks. */
export const TARGET_BLOCK_TIME = 5;
/** Difficulty is recalculated every this many blocks (~100 s). */
export const RETARGET_INTERVAL = 20;
/** Max factor difficulty can move per retarget. */
export const MAX_ADJUST = 4;
/** Difficulty of the first blocks: ~4,100 guesses, about 5 s on one 6-core PC. Retargeting takes over from there. */
export const START_DIFFICULTY = 16;

/** 2 HUM per block, halving every 5.25 M blocks (~10 months at 5 s) → max 21,000,000 HUM mined. */
export const INITIAL_REWARD = 2 * COIN;
export const HALVING_INTERVAL = 5_250_000;

/** Post-quantum payments are ~7 KB each, so blocks hold fewer of them (~3.6 MB max, ~100 payments/s). */
export const MAX_TXS_PER_BLOCK = 500;
export const MAX_MEMPOOL = 10_000;
/** Mempool policy (not a block rule): the smallest fee a node relays, and how many unconfirmed payments one sender may have. */
export const MIN_RELAY_FEE = 1_000; // 0.00001 HUM
export const MAX_PENDING_PER_SENDER = 25;
/**
 * From this height the retarget also measures the gap before its window (the Litecoin fix). Without it, a
 * miner with most of the hash power could stamp blocks so that difficulty keeps falling (the time-warp attack).
 */
export const RETARGET_FIX_HEIGHT = 3_000;
export const MAX_MEMO_LENGTH = 80;
/** Blocks may not be timestamped more than this far in the future (seconds). Short, because blocks are fast. */
export const MAX_FUTURE_DRIFT = 2 * 60;

/** Easiest allowed target: about 256 guesses per block (difficulty 1). */
export const MAX_TARGET = (1n << 248n) - 1n;

/**
 * Proof of work: Argon2d (the memory-hard password hash) over the 80-byte header, 2 MiB per guess.
 * Each guess makes data-dependent random reads across its 2 MiB, which fits in an ordinary processor's
 * cache, so everyday PCs and laptops mine at full speed while GPUs, AI accelerators and SHA-256 ASICs
 * lose most of their edge (the same idea as Monero's 2 MiB RandomX scratchpad).
 */
export const POW = { algorithm: 'argon2d', memoryKiB: 2048, passes: 1, salt: 'hum-pow-argon2d!' } as const;
/** Block header version: 2 = Argon2d proof of work. */
export const BLOCK_VERSION = 2;

/** Used only when genesis.json is missing (a brand-new coin with nothing carried over). */
export const GENESIS_TIME = Math.floor(Date.UTC(2026, 11, 19) / 1000);
export const GENESIS_MESSAGE = 'Hum genesis - quantum-safe signatures, fair memory-hard mining, 5-second blocks';

export const DEFAULT_PORT = 7777;
/** Port other nodes connect to. Unlike the wallet port, it listens on your network. */
export const DEFAULT_P2P_PORT = 7778;
/** Peers this node remembers and keeps in touch with (at most 2 per network, see p2p.ts). */
export const MAX_PEERS = 48;
