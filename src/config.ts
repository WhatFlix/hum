// Groat's rules. Changing any of these splits you off from everyone else's chain, unless the change
// starts at a future block height that every node knows about (see UPGRADE_HEIGHT).

/** The test chain, for trying rules that aren't on the real one: play coins, its own addresses, ports and data folder. */
export const TEST_CHAIN = process.env.GROAT_TEST === '1';
/** Protected accounts (safe.ts) and pots (pots.ts) are rules of the test chain only. */
export const STEPS = TEST_CHAIN;
/** The longest text of a step, in characters. */
export const STEP_TEXT_MAX = 4_000;

export const COIN_NAME = TEST_CHAIN ? 'Groat Test' : 'Groat';
export const TICKER = TEST_CHAIN ? 'TEST' : 'GROAT';
export const ADDRESS_PREFIX = TEST_CHAIN ? 'tgroat' : 'groat';
/** Post-quantum signatures, fair (memory-hard) mining, 5-second blocks. Signed into every transaction. */
export const CHAIN_ID = TEST_CHAIN ? 'groat-test-1' : 'groat-1';

/** Base units per coin (like satoshis). 1 GROAT = 100,000,000 units. */
export const COIN = 100_000_000;

/** Seconds we aim for between blocks. */
export const TARGET_BLOCK_TIME = 5;
/** Difficulty is recalculated every this many blocks (~100 s). */
export const RETARGET_INTERVAL = 20;
/** Max factor difficulty can move per retarget. */
export const MAX_ADJUST = 4;
/** Difficulty of the first blocks: ~4,100 guesses, about 5 s on one 6-core PC. Retargeting takes over from there. */
export const START_DIFFICULTY = TEST_CHAIN ? 1 : 16;

/**
 * 0.5 GROAT per block, halving every 21 million blocks (about 3 years 4 months at 5 s), so coins are mined
 * over decades like Bitcoin's, not in a rush at the start: max 21,000,000 GROAT, and none existed before block 1.
 */
export const INITIAL_REWARD = COIN / 2;
export const HALVING_INTERVAL = 21_000_000;

/**
 * Payments per block, reward included (a block rule). A payment is about 7 KB, so a full block is about 450 KB:
 * 64 every 5 seconds is about 13 payments a second, plenty for a town, while a chain stuffed with junk grows
 * at most about 320 MB an hour. (Up to 1.0 it was 500; no block before then had more than 2.)
 */
export const MAX_TXS_PER_BLOCK = 64;
export const MAX_MEMPOOL = 10_000;
/** Mempool policy (not a block rule): the smallest fee a node relays, and how many unconfirmed payments one sender may have. */
export const MIN_RELAY_FEE = 1_000; // 0.00001 GROAT
export const MAX_PENDING_PER_SENDER = 25;
/**
 * From this height the retarget also measures the gap before its window (the Litecoin fix). Without it, a
 * miner with most of the hash power could stamp blocks so that difficulty keeps falling (the time-warp attack).
 */
export const RETARGET_FIX_HEIGHT = 0;

/**
 * The "steady" upgrade. From this block on, three rules change, together:
 *   1. difficulty follows every single block (see emaBits in chain.ts) instead of jumping every 20;
 *   2. a block can't be dated before the block it builds on;
 *   3. freshly mined coins wait COINBASE_MATURITY blocks before they can be spent.
 * Blocks before it are judged by the old rules, so the chain and every balance carry on. But a node that hasn't been
 * updated by then refuses the new blocks and is left behind, so it must be far enough ahead for everyone to update.
 * (500,000 is about 29 days after launch at 5 s a block.) Never change it once a release carries it and it has passed.
 */
export const UPGRADE_HEIGHT = TEST_CHAIN ? 2 : 500_000;
/** Per-block difficulty: how many seconds late halves the difficulty (or early doubles it). */
export const EMA_HALFLIFE = 150;
/** One block's gap counts for at most this many seconds, so a night without power doesn't collapse the difficulty. */
export const EMA_MAX_GAP = 300;
/** Blocks a mining reward waits before it can be spent (about 8 minutes): a short fork can then never undo payments made with it. */
export const COINBASE_MATURITY = TEST_CHAIN ? 10 : 100;
export const MAX_MEMO_LENGTH = 80;
/** Blocks may not be timestamped more than this far in the future (seconds). Short, because blocks are fast. */
export const MAX_FUTURE_DRIFT = 2 * 60;

/**
 * Checkpoints: block hashes every node on this release knows by heart (height, hash). A chain that disagrees at
 * one of these heights is refused outright, however much work it claims, so nobody can hand a new node a made-up
 * history or rewrite old history with a stronger machine. Each release can add newer ones; never change old ones.
 */
export const CHECKPOINTS: ReadonlyArray<readonly [number, string]> = TEST_CHAIN ? [] : [
  [1000, '721115e45851192027b0c934d67484ce54d2aca6a1a0d526b0c59210cd41e216'],
  [2000, '18630ca50c18839c929006aae4ce3dce8eb3cdbaaf70df888f3a9a95d25fd534'],
  [3000, '50deabca57470d5f2eb7322aa2dd0656c52e63aedbd9df85955d43eba962c34b'],
  [4000, '0b01cfbd0543cee26d32603ae4cc65daca431f6a1aa5e4277ad98b32c0c47c20'],
  [5000, 'b6c78bbd657682dddca3262af45ce4fb5051e84750ebdcd4e11b08e866ca2279'],
];
/**
 * Node policy, not a chain rule: never undo more than this many of our own blocks to follow another branch
 * (one day at 5 s). Splits shorter than a day heal by themselves; older history can't be rewritten.
 */
export const MAX_REORG_DEPTH = 17_280;

/** Easiest allowed target: about 256 guesses per block (difficulty 1). */
export const MAX_TARGET = (1n << 248n) - 1n;

/**
 * Proof of work: Argon2d (the memory-hard password hash) over the 80-byte header, 2 MiB per guess.
 * Each guess makes data-dependent random reads across its 2 MiB, which fits in an ordinary processor's
 * cache, so everyday PCs can mine and SHA-256 machines can't. Graphics cards still have a big lead: a gaming
 * card was measured about 60 times faster than a 6-core processor (see the whitepaper, section 4).
 */
export const POW = { algorithm: 'argon2d', memoryKiB: 2048, passes: 1, salt: 'hum-pow-argon2d!' } as const; // salt kept from Hum, which Groat grew out of
/** Block header version: 2 = Argon2d proof of work. */
export const BLOCK_VERSION = 2;

/** Used only when genesis.json is missing (a brand-new coin with nothing carried over). */
export const GENESIS_TIME = Math.floor(Date.UTC(2026, 11, 20) / 1000);
export const GENESIS_MESSAGE = TEST_CHAIN ? 'Groat test chain: play coins' : 'Groat genesis 20 Dec 2026 - money made common: nothing pre-mined, nothing pre-sold';

/**
 * The phone wallet's permanent home: a static copy of public/pocket (npm run pocket-site), so wallets made there
 * keep their keys whatever happens to a node's link. Phones connect it to a node with #node=<https link>.
 */
export const POCKET_HOME = 'https://whatflix.github.io/hum/';

/** GROAT_PORT moves all three ports (dashboard, network, phone dashboard) together: for tests, or a second Groat on one PC. */
export const DEFAULT_PORT = Number(process.env.GROAT_PORT) || (TEST_CHAIN ? 7877 : 7777);
/** Port other nodes connect to. Unlike the wallet port, it listens on your network. */
export const DEFAULT_P2P_PORT = DEFAULT_PORT + 1;
/** Peers this node remembers and keeps in touch with (at most 2 per network, see p2p.ts). */
export const MAX_PEERS = 48;
