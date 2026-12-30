# Groat (GROAT)

A community proof-of-work cryptocurrency that runs on ordinary home computers: a blockchain node, a miner for the graphics
card and the processor (memory-hard Argon2d), and a wallet app with a block explorer for your PC and phone.

**A fair launch.** Groat's first block, on 20 December 2026, gave nobody anything: no founder coins,
no pre-mine, no sale. Every GROAT that will ever exist is mined, 0.5 per block, halving about every
3 years and 4 months, up to 21,000,000. Groat grew out of a test coin called Hum; Hum's balances
did not carry over.

How it works, the numbers behind it and its known limits: [the Groat whitepaper](WHITEPAPER.md).
The exact rules, enough to write your own checker: [the protocol description](PROTOCOL.md).

**Get it:** on Windows, download **Groat-Windows.zip** from the [latest release](https://github.com/WhatFlix/groat/releases/latest),
unzip it and double-click **Start Groat**. Nothing else to install: Node.js comes built in. On Mac and Linux, install
[Node.js](https://nodejs.org) 24.7 or newer, download **Groat.zip** and double-click **Start Groat.command**.
Just want a wallet on your phone? Open **https://whatflix.github.io/groat/** and connect it to a friend's node.

**Check your download.** Every release lists the SHA-256 fingerprint of each zip. Compare it with yours before
unzipping: in PowerShell `Get-FileHash .\Groat-Windows.zip`, on a Mac `shasum -a 256 Groat.zip`. If they
differ, don't open it.

## Keeping your coins safe

- **Your wallet and chain live in "Groat Data"** in your user folder (`C:\Users\<you>\Groat Data`, or
  `~/Groat Data` on Mac and Linux), never in the program folder. Deleting, moving or replacing the program
  folder (an update, tidying Downloads) can't touch your coins. Set `GROAT_DATA` or pass `--data` to use
  another folder.
- **Recovery phrase.** Every wallet has 24 words (the standard BIP39 English word list). The dashboard asks
  you to write them down on paper and type three back. Those words rebuild your wallet on any computer:
  Wallet → Backup & restore → Restore a wallet. Anyone who sees them can take your coins.
- **Automatic copies.** Every change to the wallet is also saved as a dated copy in `Groat Data/backups`
  (newest 30 kept), and the chain is copied there every 3 hours. If `wallet.json` or `blocks.jsonl` goes
  missing, Groat brings it back from those copies by itself.
- **Backup file.** Wallet → Backup & restore → Download backup file saves every key in one small file,
  optionally locked with a password (scrypt + AES-256-GCM). Keep it on a USB stick or another device.
- **Wallet password (optional).** Wallet → Backup & restore → Set a password locks `wallet.json` and its automatic
  copies (scrypt + AES-256-GCM), so a copied file is useless without it. It's off until you set one, and needs your
  24 words confirmed first. After every restart you type it on the PC before you can send coins; mining, incoming
  payments and the till carry on without it, and what the pool owes phones waits. **Forgotten it?** Your 24 words
  rebuild the wallet, but not addresses that came from other words or an old backup: move those coins to your Main
  address first (Groat lists them, and asks, before it sets a password). It doesn't cover backup files you downloaded without a password, an old "Hum Data" folder, or
  deleted files a specialist could recover from the disk, and it can't stop a virus on the PC while the wallet is unlocked.
  Groat 1.0 can't open a wallet with a password (it stops and changes nothing): remove it before going back.
- **Older keys.** Wallets from before 0.6 also hold keys made at random, which the phrase can't rebuild.
  The dashboard marks them OLD KEY and has a button that moves their coins to your Main address. Addresses from other
  24 words you restored are marked OTHER WORDS, and the same button moves theirs.
- **Updating.** Unzip the new version anywhere and start it: it stops the old one by itself and uses the
  same Groat Data. From 1.5.1 the wallet and chain carry on. Seal codes live in `seals.json`; keep the
  proof files too, because the 24 words can't rebuild them. If the wallet has a password, 1.6.1 locks a
  plain `seals.json` the first time it can open it.
- **Coming from Hum.** The first start copies your Hum wallet (same keys, same recovery phrase) into
  Groat Data, and stops Hum and its start-at-login. Your addresses now begin with `groat`. Hum's chain is
  left where it was: Groat is a fresh chain, so Hum balances don't carry over.
- **The chain needs a second home too.** Your phrase rebuilds keys, but balances live in the chain. If yours
  is the only node, keep a copy of Groat Data on a USB stick, or get a friend running Groat.

## Run it

Needs Node.js 24.7 or newer (for built-in Argon2). In the project folder:

```powershell
npm install
npm run install-app  # optional: copy Groat to C:\Users\<you>\Groat, start it there, and keep it out of Downloads
npm start            # terminal 1: the node + web UI at http://127.0.0.1:7777
npm run mine         # terminal 2: the miner
```

### Run it in the background

```powershell
npm run up                 # node + miner in the background, no windows; restarted automatically if they crash
npm run status             # what's running, block height, hashrate
npm run down               # stop everything
npm run autostart -- on    # also start in the background every time you log in to Windows (off: -- off)
```

Only one runs at a time: starting it again does nothing, unless the program folder now holds a different version, in
which case it restarts with that one. Logs go to `Groat Data/logs/`. **Mining power** (Pause, 25 %, 50 %, 75 %, Max) is set from the dashboard, on the PC or
your phone, and the miner picks it up within a second. Lower power means fewer processor threads mine (cooler, quieter).

### Install it as an app

- **PC:** open http://127.0.0.1:7777 in Edge or Chrome and click **⤓ Install app** (or the install icon in the
  address bar). It gets its own window, Start-menu entry and icon, and opens even while the node is stopped.
- **Phone** (same Wi-Fi): open the phone address, sign in, then Android Chrome menu ⋮ → **Add to Home screen**, or
  iPhone Safari Share → **Add to Home Screen**. It opens full-screen like an app.
- Phones are the remote control and wallet; the PC does the mining. Phones pause background web apps, and mining
  would drain the battery and heat the phone.

Other commands: `npm test` (the automated checks of Groat's rules: payments, forks, power cuts, phone mining),
`npm run selftest` (checks the miner's hashes, then benchmarks),
`npm run mine -- --threads N`, `npm run mine -- --address groat...` (pay rewards elsewhere).



## @names, levels and achievements

- **@names:** claim one on the **Me** tab (3-15 letters, numbers or _, plus an emoji avatar). A claim is a 1 GROAT
  payment to the burn address with the memo `@name 🦊`, so names live on the chain: first claim wins, every node
  agrees, and people can pay `@name` instead of a 77-character address. Claiming again changes your avatar.
  The coins are burned (nobody can spend them), so nobody can grab every name for free. See [src/social.ts](src/social.ts).
- **Levels and XP:** 10 XP per block mined, 25 per payment sent, 100 per achievement.
- **Achievements:** 14 to unlock (first block, 10 in a row, night owl, whale, ...). Unlocks pop up with confetti.
- **Style:** five colour themes and optional sounds, including a soft "mining hum", on the Me tab. These are saved
  per device.

## Seals: prove something existed, without showing it

The **Seal** tab puts a fingerprint of a file or a message into the chain. Later you can prove that a photo, song,
contract or prediction already existed by that date.

- **Nobody can see what you sealed.** The file never leaves your computer. The fingerprint is mixed with a secret, so
  nobody can test guesses against the chain. (They can see that your address sealed something, and when.)
- **Keep two things:** the original, unchanged, and its proof (**Save proof**, a small text file with the seal code).
  Groat also keeps your codes in `Groat Data/seals.json`, but your 24 words can't bring them back. If the wallet
  has a password, that file is locked with it, and stays hidden until you unlock the wallet. If you forget the
  password and rebuild the wallet from the 24 words, locked seals cannot be opened: keep the proof files. Keep a
  code to yourself until you want to show the original: anyone who has it can test guesses.
- **To check one,** give the code and the original to the Seal tab of any Groat, including the phone dashboard
  once the wallet is unlocked. Someone without Groat can open
  `http://<a public node>:7778/check`; the file stays on their device, but they're trusting whoever runs that node.
- **What it doesn't prove:** who made the thing, that it didn't exist earlier, or that nothing else was sealed. Someone
  can seal several predictions and show only the one that came true.
- **How far to trust the date:** Groat uses the latest time among the seal's block, the 1,000 before it and the 100 after
  it, so it's normally up to about ten minutes late, never early, and settles after those 100 blocks. Someone who mines all
  of those 100 alone could still make a seal look older, back to the last block anyone else mined. On a small network
  that's possible, above all when nobody else is mining. Don't use a seal where you'd need a solicitor or a notary.

It costs 0.0001 GROAT, paid to whoever mines the block. See [src/seal.ts](src/seal.ts).

## Mining (memory-hard proof of work)

Each guess runs **Argon2d** (the memory-hard password hash) over the block header with **2 MiB** of memory,
read in a random, data-dependent order. The miner can run it on the **graphics card** (through WebGPU),
on the **processor**, or both; pick on the dashboard under the mining power levels.

Measured on one PC:

| Device | Guesses per second |
|---|---|
| AMD Ryzen 5 1600 (6 cores) | about 650-860 |
| AMD Radeon RX 7600 (gaming graphics card) | about 40,000-50,000 |

What that means for fairness, honestly:

- **Bitcoin mining machines** (SHA-256 ASICs) can't run Argon2d at all.
- **Graphics cards can, and fast.** 2 MiB per guess is too little memory to slow them down: a mid-range
  gaming card is about 60 times faster than a 6-core processor. Someone mining on a processor alone will
  win very few blocks against anyone with a graphics card, and AI-chip farms would have the same edge.
- Narrowing that gap would need far more memory per guess (Monero's RandomX uses over 2 GiB), which is a
  change to the chain's rules and a fresh chain.

No coin is fully "AI-proof": anyone with more money can still buy more computers.

- **Graphics card:** one batch is 1,024 guesses (2 GiB of graphics memory). The first start compiles the
  mining program for the card, which takes from a few seconds to about a minute; the processor mines
  meanwhile. Every result from the card is re-checked on the processor before it goes to the node.
  `npm run mine -- --no-gpu` never touches the card.
- **Processor:** speed is limited by cache and memory, not core count, so the miner uses one thread per
  physical core by default (`npm run mine -- --threads N` to change it).
- **Mining power** on the dashboard sets how many processor threads work, and makes the graphics card rest
  between batches (50% = busy half the time). The miner runs at low priority, so the PC stays responsive.
- Difficulty 1 = 256 guesses.
- `npm run selftest` checks the processor's hashes against the node's and measures your speed;
  `npm run selftest -- --gpu` does the same for the graphics card (every hash must be identical).
- The node checks every block's Argon2d proof when it arrives (about 2 ms each). Blocks it already
  accepted are not re-hashed when it restarts, so start-up stays quick.

## How it works

| Piece | Details |
|---|---|
| Proof of work | Argon2d (2 MiB, 1 pass) over an 80-byte header. Hash must be ≤ the target. |
| Block time | 5 s target, difficulty retargets every 20 blocks (max 4× per step); from block 500,000, after every block. |
| Supply | 0.5 GROAT per block, halving every 21,000,000 blocks (~3 years 4 months) → 21,000,000 GROAT max, all of it mined. Nothing was allocated at launch. 1 GROAT = 10⁸ units. |
| Keys | **Post-quantum:** ML-DSA-65 signatures (NIST FIPS 204). Any other key type is rejected. Address = `groat` + full 32-byte SHA-256 of the key + 4-byte checksum (typos are rejected). A payment is ~7 KB, so a block holds at most 64 (about 0.45 MB, some 13 payments a second). |
| Genesis | `genesis.json` defines the first block: chain id `groat-1`, its time and message, and an empty allocation list. It's part of the rules: every node needs the identical file. |
| Transactions | Account model: from-key, to-address, amount, fee, nonce (stops replays), memo, signature. |
| Miner | Argon2d on the processor (one worker per core) and, through WebGPU, on the graphics card. Every graphics-card result is re-checked on the processor before it is sent. |
| Storage | In `Groat Data`: `blocks.jsonl` (every block, re-verified on startup), `wallet.json` (keys and recovery phrase), `peers.json`, `backups/`. Blocks more than an hour old keep only their header and mining reward in memory: their payments are read back from the file when needed, so a busy chain fills the disk slowly instead of the memory. |
| Network | Nodes talk JSON over HTTP on port 7778. New blocks and transactions are relayed to every peer; peers share their peer lists; every 5 s each node checks its peers and downloads any chain with more total work. Before downloading a branch that would replace some of its own blocks, a node fetches just the branch's headers (`/p2p/headers`), checks every one's difficulty exactly against the rules and adds up the work, so a peer that claims more work than it has is caught without a single block being downloaded. |
| Forks | When two miners find blocks at once, the branch with the most cumulative work wins. The losing node undoes its blocks (balances restored exactly), switches over, and puts their payments back in the mempool to be mined again. |
| Checkpoints | Each release knows the hashes of some real blocks (`CHECKPOINTS` in `src/config.ts`; 1.0: every 1,000th up to 5,000). A chain that disagrees at one of them is refused, however much work it claims, so old history can't be rewritten or faked for a new node. |
| Rewrite limit | A node never undoes more than 17,280 of its own blocks (a day) to follow another branch, so between releases nothing older than a day can be rewritten from outside. |

## The rules change at block 500,000

About 29 days after launch, if blocks keep to 5 seconds. The chain, every balance and every address carry on; three rules get better:

- **Difficulty follows every block**, so when a big miner leaves, blocks are back to normal in about 19 minutes, not 79.
- **Blocks can't be dated before the one they build on**, which closes off timestamp tricks.
- **Freshly mined coins wait 100 blocks** (about 8 minutes) before they can be spent. Coins people send you never wait.

**Everyone needs this version or a newer one before then.** A node that isn't updated refuses the new blocks and is left
behind until it is. The Network tab counts down, and marks connected nodes that still need the update.

## Chain watch

**Network → 🔭 Chain watch** looks for what an attack on a small chain looks like: payments that were taken back when the
network switched branches (with an alarm if one was to you), deep forks, one miner finding most of the blocks, and nodes
that need updating. After a deep fork the shop till waits for more blocks for a day. It can't stop somebody with
more mining power than everyone else, but they can't do it quietly. It covers the time since the node last started.

## Mottoes

**Me → Your motto** strikes up to 60 characters into every block your node mines, for good. **Explorer → Mottoes** shows the
last day's. Phones in your pool strike yours; phones mining for themselves carry none.

## Before a release: new checkpoints

`npm run checkpoints` reads this computer's chain (safe while Groat runs) and prints lines to paste into `CHECKPOINTS` in
`src/config.ts`. Compare them with a second computer that synced by itself before publishing them.

## History

ClaudeCoin (SHA-256 on the graphics card, ECDSA keys) became Hum (post-quantum keys, Argon2d, 5-second
blocks), which became Groat on 20 December 2026: same software, a new name, and a fresh chain that started
with nothing in it. The tool used for the rename to Hum is kept in `src/rebrand.ts` for reference.

## Open Groat on your phone

1. On the PC dashboard, click **📱 Phone** (top bar) or **Network → Show QR code**.
2. With the phone on the **same Wi-Fi**, point its camera at the code and tap the link. It's signed in.
3. Add it to the home screen for an app icon: iPhone Safari **Share → Add to Home Screen**, Android Chrome **⋮ → Add to Home screen**.

Each code works once and expires after 10 minutes, and codes can only be made on the PC itself.
No camera? Open the address shown under the code and enter the phone password (in `Groat Data/phone-password.txt`).
Deleting that file and restarting signs every phone out. The phone connection isn't encrypted, so only use it on Wi-Fi you trust.

## Pocket wallet (keys on your phone)

The phone dashboard above is a remote for the PC's wallet. The **pocket wallet** is a separate wallet that
lives on the phone: its keys are made in the phone's browser and never leave it.

1. On the PC dashboard: **Network → 👛 Pocket wallet for your phone**, and scan the code.
2. **Add it to the Home Screen first** and open it from the icon. (On an iPhone the icon keeps its own storage,
   separate from Safari, so a wallet made in Safari won't show up in the icon.)
3. Create a wallet, write down its **24 words**, check three of them, and choose a 6-12 digit PIN.
4. Tap **Mine**, then **Start mining**, if you want the phone to help secure the network.

- **Pay and get paid:** Receive shows a QR code (optionally asking for an amount and a note);
  **Scan** reads a photo of someone's code and fills in the payment. You confirm with your PIN.
- **Away from home:** with a tunnel (below), the code opens the wallet's **permanent home** over https,
  connected to your node, and works anywhere. Without one the code is for your home Wi-Fi only: a wallet page
  sent across the internet over plain http could be changed on the way, so Groat doesn't offer one. Your node
  must be running.
- **Same keys as the PC wallet.** Keys come from the 24 words exactly as on the PC, so a phrase works in both.
  Keep the pocket wallet's own phrase separate, though, as you would a purse and a bank account.
- **How it's kept:** the phrase's 32 bytes are encrypted with your PIN (scrypt + AES-256-GCM) in the browser's
  storage for that one address. Opening the wallet from another address, clearing the browser, or iPhone Safari
  clearing a site you haven't opened for a week loses it from the phone: your 24 words bring it back.
  The PIN slows down anyone who copies the phone's storage, but a 6-digit PIN can't stop a determined one:
  the phone's own screen lock is the real guard, and a 10-12 digit PIN is better for more than pocket money.
- **Mining on the phone:** the **Mine** page runs the same Argon2d proof of work as every Groat miner, in the
  phone's browser (Web Workers, hash-wasm's WebAssembly engine kept alive per thread). *Gentle* uses one thread;
  *Full* finds the best number itself (it adds threads while the speed keeps rising, then remembers the count),
  since Safari on iPhone reports fewer cores than the phone has. Blocks it finds pay straight to the pocket wallet's address. The node hands out the work
  (`/wallet/api/work`) and checks each found block (`POST /wallet/api/found`, rate-limited) like any other.
  While it mines, the page keeps the screen on where the browser allows it (it needs https, so the permanent home or a
  tunnel, a phone that isn't saving battery, and iOS 18.4 or later on an iPhone). Phones still pause web pages when you lock the screen or switch apps,
  so keep it open on a charger. To pass the time, the Mine page has *Strike*, a one-tap coin-striking game with the coin at the top and
  a pad to tap below it: it's just for fun and doesn't change what the phone earns. A phone does a
  few hundred guesses a second; a PC with a graphics card does tens of thousands, so a phone's share is small,
  but every independent miner makes the chain harder to take over.
  If the browser won't run the fast WebAssembly engine, the page says so (🐢 slow mode) and mining carries on
  in plain JavaScript. Some phones (iPhones in Lockdown Mode, for example) run WebAssembly without its speed-up compiler and mine
  far slower: that's the phone protecting itself, not a fault.
- **Pocket money only.** On home Wi-Fi without a tunnel the page reaches your node over plain http, so someone
  who can tamper with your home network could change the page. The node sends a strict security policy (only its own scripts run, and
  the page only talks to the node), but keep larger amounts in the PC wallet.
- The node serves the wallet at `http://<node>:7778/wallet/` with read-only public data (`/wallet/api/...`);
  signed payments go through the normal `POST /p2p/tx`. See [src/pocket.ts](src/pocket.ts) and
  [public/pocket/app.js](public/pocket/app.js).

### The wallet's permanent home

A browser keeps a web wallet with the exact address it was opened from. A tunnel's link changes whenever the PC
restarts, so a wallet opened from the tunnel itself would seem to vanish after every power cut. So the pocket
wallet also lives at one address that never changes, **https://whatflix.github.io/groat/** (a static copy built by
`npm run pocket-site` into `docs/` and served by GitHub Pages), and talks to your node from there:

- The dashboard's code opens `https://whatflix.github.io/groat/#node=<your tunnel link>`: the home connects to
  your node and remembers it. Keys are saved with the home's address, on the phone, and never move.
- **Link changed?** Scan the dashboard's new code, or in the wallet tap ⚙ → Node → Change node → 📷 Scan the
  node's code (do this inside the Home Screen app on an iPhone, since it keeps its own storage). Same wallet,
  no 24 words needed.
- **The old address**, `https://whatflix.github.io/hum/` (Groat's earlier name), still opens the same wallet. A copy
  stays there for Home Screen icons and for links made by 1.3.0 and earlier. Don't create a repository called
  `hum`: that would stop GitHub forwarding old project and download links here.
- The home is only code: it can't see your keys' secrets or your coins, and a node only shows balances and passes
  on payments you sign. It only connects to https nodes of this chain, and asks before switching to another node.
- Nodes let any web page read the public wallet API and hand over signed payments (`/wallet/api/*`,
  `/p2p/tx`): nothing on that port uses cookies or logins.

## Reach your node from anywhere (Cloudflare tunnel)

Home internet often blocks incoming connections (Starlink and many mobile broadband routers do), so phones away
from your Wi-Fi can't reach your node. A free Cloudflare quick tunnel gets round that without opening anything on
your router:

1. Download `cloudflared` for your system from Cloudflare's official releases
   (https://github.com/cloudflare/cloudflared/releases) and check its checksum against the release notes.
2. Put it in `Groat Data/tools/` as `cloudflared.exe` (Windows) or `cloudflared` (Mac and Linux).
3. Switch on **Open to the internet** on the dashboard's Network tab, and restart Groat.

The background runner starts the tunnel with the node, restarts it if it stops, and saves its address in
`Groat Data/tunnel.json`. The **👛 Pocket wallet** button then shows a code for the wallet's permanent home,
connected to your node, which works on mobile data, anywhere.

- **Only the public port goes through it**: the phone wallet and block sharing (7778). The PC wallet (7777) and
  the home phone dashboard (7779) are never reachable through the tunnel.
- **Real visitor addresses:** behind a tunnel every visitor seems to come from your own PC, so the node uses the
  address Cloudflare passes on (`CF-Connecting-IP`) for limits and bans. It believes that only on connections
  from the PC itself that came in under the tunnel's own name, so nobody can fake it (not even a web page that
  tricks your browser into calling the node).
- **The link changes** whenever the PC or the tunnel restarts. Wallets on the permanent home just reconnect:
  scan the new code. (A wallet opened from the tunnel's own link belongs to that link: after a change, open the
  new code and tap **I have 24 words** once to move it to the permanent home.)
- **Pages are https** through the tunnel, so the plain-http warning goes away.

## Phone pool: phones earn from every block

Alone, a phone finds a block every few hours at best. Switch on **Network → 🤝 Phone pool → Share with phones**
and phones mining through your node earn a fair part of every block the pool mines, your PC's blocks included:

- Phones send *shares*: near misses, easier than a block, that prove their work. Your node checks each one (one
  hash, off the main thread), and tunes each phone's share difficulty from the shares that actually arrive, so it
  sends one about every 20 seconds. The speed a phone claims is ignored.
- Each share counts once, even if sent again or through another copy of the same work, and only on work from the
  last few blocks. Fake shares get the sender banned.
- Your PC's own miners count by the speed they report. Miners paying a different address don't count.
- Every pool block is split by everyone's work in the 10 minutes before it, between the 50 biggest contributors.
  A split only counts after 360 confirmations (half an hour), so a block lost in a fork pays nobody.
- A phone is paid in an ordinary payment from your mining address once it's owed 0.05 GROAT (minus a 0.0001 fee),
  one payout at a time. A payout that drops out of the network is paid again; one that turns up late isn't paid twice.
- Your own part stays at your mining address. The pool's records are in `Groat Data/pool.json`, saved safely
  against power cuts.

It's off until you switch it on, because it pays phones from your wallet. Phones see the pool on their Mine page:
their part of the work, what's waiting, and what's been paid.

## Shop: take payments and run perks

The **Shop** tab turns the dashboard into a till for your main address (a PC, or a tablet signed in as a phone).

- **Take a payment:** type the amount and what it's for, then show the QR code. The customer scans it with the
  pocket wallet, which fills in everything. The till says *paying…* within a second or two and turns green with
  **✓ Paid** once the payment is safely in the chain: up to 1 GROAT as soon as it's in a block (about 5 seconds,
  like cash); up to 10 GROAT after 6 blocks (about 30 seconds); more than that after 30 blocks (about 2½ minutes),
  so a payer can't take a big payment back by mining a competing branch. Meanwhile it counts the blocks.
  Each request carries a short reference (like `#K7Q2`) in its note; a payment typed in by hand is matched by
  its exact amount instead.
- **Today:** sales in the last 24 hours. Mining rewards and perk notes don't count as sales.
- **Perks** are stamp cards on the chain, e.g. *5 stamps, 1 GROAT or more each, reward "Free coffee"*. Every
  payment of at least the minimum (never less than 0.01) gives the customer a stamp, shown as a card in their pocket wallet (and on the pay
  screen: *Earns a stamp*). With a full card they tap **Use**; the till shows *Give @name: Free coffee* once it's
  confirmed. A use without enough stamps shows as *Not valid* and doesn't count. Up to 5 perks run at once; ending
  one stops it being used.
- **How it works:** perks are ordinary payments with notes, so every node works out the same cards and the chain
  rules don't change: the shop pays itself 0.00000001 with `perk new 5 1 Free coffee` (or `perk end <id>`), and a
  customer pays the shop 0.00000001 with `perk use <id>`. Each costs the 0.0001 network fee. Like every payment,
  stamps and uses are public. See [src/perks.ts](src/perks.ts).

## Starter kits: bring in friends and a shop

Printable pages your node makes, with your own QR codes in them. Print them, or "Save as PDF" to send.

- **Counter sign & staff sheet** (Shop tab → 🖨️): page 1 is the sign for the counter: *We take Groat*, the shop's
  name, a permanent QR code to pay the shop (customers use *Scan*, then type the amount), the running perks,
  and how a new customer gets the wallet. Page 2 is a cheat sheet for staff: taking a payment (hand over only when
  the till is green), perks (*Give …* vs *Not valid*), and new customers. It fits one A4 page with up to 5 perks.
- **👋 New customer** (Shop tab): shows the pocket wallet's code big on screen, for a customer's phone camera. It
  always uses your node's current address, which is why it's on screen rather than on the printed sign.
- **Invite a friend** (Network → ✉️): a page for a friend with a phone QR code for the pocket wallet, the PC
  download link and steps, and your node's address for *Link another PC*. For a friend on a PC, the friend package
  (Network → Make a package) is easier still: it connects to you by itself.
- A new node doesn't mine until it has downloaded the real chain from someone. Before then it could only make a
  private chain, whose coins would vanish as soon as it connected.
- New wallets start empty. Coins come from mining, or from a friend who sends a few to start.

## Connect a second PC

1. Copy this folder to the other PC (without any data folders, but **with** `genesis.json`), then `npm install`.
2. On the first PC, `npm start` prints a line like `Other PCs can connect to: 192.168.1.20:7778`.
3. On the second PC: `npm start -- --peers 192.168.1.20:7778`, or paste that address into the
   **Network** card in the web UI. It downloads and verifies the whole chain, then stays in sync.
4. Run `npm run mine` on either or both. They compete for blocks like a real network.

The first time the node listens on your network, Windows Firewall asks whether to allow `node.exe`.
Allow it on **Private networks** only. Node options: `--p2p-port 0` turns networking off;
`--p2p-host 127.0.0.1` keeps it on this PC only; `--solo` mines before joining the real chain (only for a throwaway test chain); `--port` / `--p2p-port` / `--data` let you run
several nodes on one PC. Setting `GROAT_PORT` moves all three ports at once (`GROAT_PORT=9000` uses 9000, 9001 and 9002).

If the dashboard says this PC's clock looks wrong, set it to update by itself in your system's date and time settings: other
nodes refuse blocks dated more than 2 minutes ahead.

## Share Groat with a friend

Network tab → **📦 Make a Groat package for a friend** (or `npm run share`) writes **Groat-for-friends.zip** to your Desktop.
Your friend unzips it and double-clicks **Start Groat** (`.bat` on Windows, `.command` on Mac/Linux); `START HERE.txt` walks them through it.

- **Made on Windows, it needs no installing** (about 54 MB): it carries an exact copy of the Node.js you run, the
  official signed build, with its licence in `runtime/LICENSE.txt`. The Start and Stop scripts use it, and fall back
  to an installed Node.js if the `runtime` folder is missing. Mac and Linux friends install Node.js 24.7+ first.
  The licence lives in `licenses/node.txt`; without it, or off Windows, the package leaves Node out (about 18 MB).

- It holds the code and its libraries, so there's no `npm install`, plus your node's internet address in `seeds.json` when you're open to the internet.
- It never holds keys, wallets, chain data, settings or the phone password: [src/share.ts](src/share.ts) refuses to write the zip if anything like that slips in. Each friend gets a brand-new wallet.
- Your IPv6 address can change (e.g. when a Starlink dish restarts). Make a fresh package, or send the new address from the card, which they paste in Network → Link another PC.

## Open Groat to the internet (friends anywhere)

Off by default. In the dashboard: **Network → 🌍 Internet → Open to the internet**.

- Only the network port **7778** is opened. The wallet (7777) only listens on this PC, and the phone
  dashboard (7779) refuses anything that doesn't come from your home network, even if a port is opened by mistake.
- The switch asks your router to forward 7778 using **UPnP**, as a 2-hour lease the node renews while
  it runs. If the node stops, the router closes the port by itself; switching it off closes it at once.
- **If your router doesn't do UPnP** (many have it switched off), the card shows how to forward
  TCP port 7778 to this PC by hand in the router's settings. Forward only that one port.
- **If your provider uses CGNAT** (a shared public IPv4 address, e.g. **Starlink**), IPv4 port forwarding can't work.
  Groat then uses your own **IPv6** address instead: the node listens on IPv4 and IPv6, and the card's invite shows
  `[your IPv6]:7778`. Friends need IPv6 too. Without it, they open 7778 on their router and you connect out to them.
- **"Home only" really is home only:** with the switch off, connections from outside your home network are refused.
- Once a peer outside your home confirms it can reach you, the card turns green and shows an
  **invite** for friends: `npm start -- --peers <your public IP>:7778`. A node name like
  `friend.example.com:7778` works too (handy with a dynamic-DNS name if your IP changes).
- **Seed nodes:** put addresses of nodes that stay online in [seeds.json](seeds.json) (e.g.
  `["203.0.113.5:7778"]`). Every node you hand the folder to dials them first, then learns more peers from them.

What protects a node that strangers can reach ([src/p2p.ts](src/p2p.ts), [src/netguard.ts](src/netguard.ts)):

- Per-IP rate limits, at most 128 connections (24 from one internet network), request size caps, and connections dropped
  when nothing moves for 30 s.
- Misbehaviour points per IP: an invalid block or a forged signature gets that IP banned for 24 hours. Things that
  happen to honest nodes (a slow line, a clashing payment, a block found at the same moment) cost nothing, and a web
  page can't get its visitor banned.
- Requests for another chain (`x-groat-chain` header) are refused straight away.
- Addresses learned from other nodes are only used if they're public IPs on ports ≥ 1024, so nobody can
  aim your node at your router or other devices at home. Home addresses are only shared with home peers.
- At most 2 learned peers from the same network block, and dead peers are dropped, so one attacker can't fill every slot.
- Syncing checks every block's proof of work in batches of 500 before downloading more.

## An always-on public node (a rented server)

With a small server running a public node, friends can join while your PC is off, and nobody needs your home address.
It has no wallet, miner or dashboard: just the chain, on port 7778. It needs Groat 1.5.0 or newer on the server, and 1.5.1 or newer on the PCs.

1. Rent a server with **Ubuntu 24.04**, a public IPv4 address and **4 GB of memory**. The chain is kept in memory. From 1.5.1,
   blocks older than a day are kept in compact form, about a third of the memory 1.5.0 used, so the same 4 GB lasts longer
   than the six months that older versions needed.
2. While creating it, paste all of [server/setup.sh](server/setup.sh) into the box called **user data** or **cloud config**.
   It installs itself in a few minutes, updates itself daily, and goes back to the old version if a new one doesn't work.
   (On a server you already have: `sudo bash setup.sh`.) If the provider has its own firewall, allow TCP port 7778.
   The daily update covers Groat and Node.js, not setup.sh itself: for a newer one, run it on the server again.
3. Open `http://<server address>:7778` in a browser. It should say the node is running.
4. In Groat on your PC: **Network → Link another PC** → `<server address>:7778`. Your PC hands it the whole chain.

After that, **Make a Groat package for a friend** builds in the server's address instead of yours, and you can switch
**Open to the internet** off. To build it into every download, add it to [seeds.json](seeds.json).

A PC that can't be dialled from outside works fully through such a node: it hands over its blocks, hears about new ones
at once, and fetches waiting payments ([src/p2p.ts](src/p2p.ts), [src/public-node.ts](src/public-node.ts)).
The one exception: if your PC mines on its own for more than about 7 hours without internet, or with more than about 450 payments
in its blocks meanwhile, the server can't take its branch in one piece. Then open your PC to the internet for a while, so the server can fetch it.

The server can't spend anyone's coins or make up blocks. But if it's the only node everyone uses, it could hold things up, so
more than one is better.

Source: [src/config.ts](src/config.ts) (all consensus parameters), [src/chain.ts](src/chain.ts) (validation, mempool,
difficulty, reorgs), [src/p2p.ts](src/p2p.ts) (networking), [src/netguard.ts](src/netguard.ts) (internet protection), [src/upnp.ts](src/upnp.ts) (router port), [src/miner.ts](src/miner.ts) (CPU miner),
[src/server.ts](src/server.ts) (HTTP API), [src/daemon.ts](src/daemon.ts) (background runner), [public/index.html](public/index.html) (UI),
[public/sw.js](public/sw.js) (offline app shell), [src/icons.ts](src/icons.ts) (draws the app icons: `npm run icons`).

## Power cuts

Groat is built to survive the power going off at any moment:

- Blocks are forced onto the disk as each one is saved. The chain file is read in pieces, so it can grow
  far beyond what fits in memory as text, and a switch to a competing branch trims the file back instead of
  rewriting all of it. If a power cut leaves the last one half-written,
  the node keeps every good block on its next start, saves the damaged file next to it
  (`blocks.jsonl.damaged-...`) and downloads or mines the rest again. If one of its own copies holds more of the
  chain than what's left, it starts from that instead.
- Payments still waiting to confirm are kept too, and sent to other nodes again after a restart.
- The wallet, settings, peers and phone password are saved in one step (a new copy is written and forced
  onto the disk before it replaces the old one), so a power cut leaves the old or the new version, never a
  broken one. The wallet also keeps a twin, `wallet.json.bak`, used automatically if
  `wallet.json` is damaged, plus dated copies in `backups/`. If every copy is damaged, the node stops and
  changes nothing rather than start a new, empty wallet.
- A full disk is treated the same way: a save that doesn't fit is refused and the old file stays as it was. A block
  that can't be saved isn't added (the node says so in its log and carries on once there is room), and no other
  node is blamed for it.
- With start-at-login on, Groat starts again as soon as Windows signs in. For the PC to switch itself back on
  when the power returns, turn on the motherboard's "power on after AC loss" option in its BIOS/UEFI setup.
- Still keep your recovery phrase on paper and a backup file off the PC: copies on the same disk don't help
  if the disk itself fails.

## Things to know

- **`Groat Data/wallet.json` holds your private keys and recovery phrase unencrypted unless you set a password** (quantum-safe doesn't help if someone copies the file). Anyone with a copy can spend the coins, so never send that folder to anyone.
- The wallet/web UI port (7777) only listens on 127.0.0.1 and refuses requests from other websites, so only you
  can use the wallet. The P2P port (7778) is open to your network but only serves public chain data.
- The internet protections above make Groat much harder to knock over. Its code has had an automated security
  review (the issues it found are fixed and covered by `npm test`), but **no professional security audit**.
  Don't let anyone put serious money into it until it has. A large miner can still outmine everyone
  (a "51% attack"); that's true of every proof-of-work coin until it has many miners.
- Traffic between nodes isn't encrypted. It only carries public chain data, and every block and payment is
  signed and checked, so a snooper can't change anything, only see what's public anyway.
- Changing the rules in `src/config.ts` or `genesis.json` invalidates existing blocks, unless the change starts at a future height (as `UPGRADE_HEIGHT` does). Delete `Groat Data/blocks.jsonl` and `Groat Data/backups/blocks-copy-*` to start over (keep `wallet.json`).
- Mining keeps several processor cores busy (at low priority); use the dashboard's mining power to turn it down.
