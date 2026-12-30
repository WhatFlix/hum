# Groat: A Small Peer-to-Peer Cash System for Home Computers

*Groat contributors · December 2026 · version 2.1*

## Abstract

Groat is a peer-to-peer electronic cash system that a group of friends can run on their own computers, with no company, server or sale in the middle. Payments are signed with ML-DSA-65, a post-quantum signature scheme, so a future quantum computer cannot forge them. Blocks are found by proof of work with Argon2d, a memory-hard hash that needs 2 MiB of memory per guess, and arrive about every five seconds. Nodes follow the chain with the most accumulated work, as in Bitcoin. Groat adds no new cryptography: it combines published, standardised parts in a small, readable code base. This paper describes the rules, the numbers chosen and why, and the limits we know about.

## 1. Introduction

Bitcoin showed that strangers can agree on a shared ledger without trusting each other, using proof of work and the longest-chain rule. Two things have changed since 2009:

1. **Quantum computers have become a planning assumption.** Bitcoin's signatures (ECDSA and Schnorr on secp256k1) can be broken by a large enough quantum computer running Shor's algorithm. In 2024 NIST standardised replacements, among them ML-DSA (FIPS 204).
2. **Mining has left the home.** Bitcoin is now mined almost entirely by specialised chips in industrial farms, so an ordinary computer can no longer take part.

Groat is an experiment in starting from where things are now: post-quantum signatures from the first block, and mining that ordinary computers can join. It is meant for small groups who already know each other. It is not an investment and is not for sale.

## 2. Accounts and payments

Groat uses an **account model**, as Ethereum does, rather than Bitcoin's unspent outputs. Each address has a balance and a nonce.

- **Keys.** A wallet key pair is ML-DSA-65 (FIPS 204). Public keys are 1,952 bytes and signatures 3,309 bytes.
- **Addresses.** An address is `groat` followed by the hex of SHA-256(public key) and a 4-byte checksum: 77 characters. The checksum catches typing mistakes. Coins can be sent to an address before its public key has ever appeared on the chain.
- **Payments.** A payment names the sender's public key, the recipient address, the amount and fee in base units (1 GROAT = 100,000,000 units), the sender's nonce, and an optional memo of up to 80 characters. The signature covers all of these plus the chain id, so a payment cannot be replayed on another Groat chain.
- **Replay protection.** A payment is valid only if its nonce equals the number of payments the sender has already made. The same signed payment can therefore be included at most once.
- **Transaction id.** The id is SHA-256 of the signed fields, not of the signature, so nobody can change a payment's id by tweaking its signature.

A payment is about 7 KB, roughly 30 times the size of a Bitcoin payment. That is the price of post-quantum signatures, and it is the main reason blocks are capped at 64 payments (about 0.45 MB): some 13 payments a second, plenty for a town, while a chain stuffed with junk can grow by at most about 320 MB an hour.

## 3. Blocks

A block is an 80-byte header followed by its payments. The header has the same shape as Bitcoin's:

| Field | Bytes | Meaning |
|---|---|---|
| version | 4 | 2 for Argon2d proof of work |
| prevHash | 32 | id of the previous block |
| merkleRoot | 32 | Merkle root of the payment ids |
| time | 4 | seconds since 1970 |
| bits | 4 | compact form of the target |
| nonce | 4 | the value miners vary |

Two hashes are taken of the header, for two different jobs:

- **The block id** is SHA-256(header). It is cheap and is used to link blocks together.
- **The proof of work** is Argon2d(header), described in section 4. It must be at or below the target.

The first payment of every block is the **coinbase**, which pays the block reward plus all fees to the miner. A block holds 1 to 64 payments. (Up to version 1.0 the cap was 500; no block before then held more than 2, so lowering it changed nothing that had happened.)

## 4. Proof of work

Each guess computes Argon2d (RFC 9106) over the 80-byte header with 2 MiB of memory, one pass, one lane, a 32-byte output and a fixed salt. Argon2d reads its memory in an order that depends on the data, so a guess cannot be computed without actually holding the 2 MiB. Checking a block costs one hash, about 3.5 ms on one processor core.

We first hoped this would make graphics cards no faster than processors. **Measurement showed otherwise.** On a Ryzen 5 1600 processor and a Radeon RX 7600 graphics card:

| Memory per guess | Processor (6 cores) | Graphics card | Card's lead |
|---|---|---|---|
| 2 MiB (Groat) | 763 guesses/s | 46,942 guesses/s | 61× |
| 16 MiB | 76 | 5,435 | 72× |
| 64 MiB | 17 | 493 | 29× |
| 256 MiB | 3.9 | 37 | 9× |

A graphics card has hundreds of times the memory bandwidth of a processor's cache, and Argon2 is limited by memory bandwidth. Raising the memory narrows the lead only slowly, and every node then pays the cost again to check each block: at 256 MiB, checking one block takes three quarters of a second. So Groat keeps 2 MiB and is honest about the result: **mining is open to any computer, but a gaming graphics card mines about 60 times faster than a processor**, and anyone with many cards could dominate it. Groat ships a graphics-card miner (WebGPU) so that ordinary gaming PCs can take part. Every result from the card is checked again on the processor before it is sent.

The proven fix for this is RandomX, Monero's proof of work, which runs a random program on each guess and makes processors competitive. Moving to it is the most likely change to Groat's rules.

## 5. Difficulty and time

- **Target spacing:** 5 seconds per block.
- **Retarget:** every 20 blocks, the target is scaled by how long the last 20 intervals actually took compared with the 100 seconds expected, limited to a factor of 4 either way. The window includes the gap before it, so a miner can't game timestamps to keep lowering difficulty (the "time-warp" attack, fixed the same way in Litecoin).
- **Easiest target:** about 256 guesses per block.
- **From block 500,000: every block.** The 20-block rule is slow when mining power changes a lot, and on a small network one graphics card leaving is a lot. From that height each block's target is the last one's multiplied by 2^((gap − 5) / 150), where *gap* is how many seconds the last block took, counted as at most 300. In simulation, when a card 60 times faster than everyone else leaves, blocks return to normal in about 19 minutes instead of 79, and difficulty wobbles about half as much in quiet times. It looks at real gaps and not at a fixed schedule, so a chain that was off for a night doesn't race to make up the missing blocks.
- **From block 500,000: time doesn't run backwards.** A block can't be dated before the one it builds on. Together with the rule above, lying about the time can't ease the difficulty by more than the time that really passed plus the two minutes a clock may run ahead.
- **Timestamps:** a block's time must be later than the median of the previous 11 blocks, and no more than 2 minutes ahead of the checking node's clock.

Five-second blocks make payments feel instant, but they also mean two miners often find a block at nearly the same moment. Section 7 describes how those forks resolve. Wait for several blocks before treating a large payment as final.

## 6. Supply

| | |
|---|---|
| Block reward | 0.5 GROAT |
| Halving | every 21,000,000 blocks (about 3 years 4 months) |
| Mined in total | 21,000,000 GROAT, and nothing else |
| Fees | go to the miner of the block |

0.5 GROAT × 21,000,000 blocks gives 10.5 million GROAT in the first period, and the halvings add up to 21 million in total. About half of all coins are mined in the first 3 years and 4 months, three quarters in the first 6 years and 8 months, so the last coins are mined several decades from launch, as with Bitcoin.

**Fair launch.** The genesis block (20 December 2026, chain id `groat-1`) carries only a message and allocates nothing: no founder coins, no premine, no sale. Groat grew out of a test coin called Hum, whose rules changed several times while it was built; Hum's balances, the authors' included, were not carried over. Anyone can check this in `genesis.json` and block 0.

## 7. Network and agreement

Nodes talk to each other over HTTP with JSON messages, by default on port 7778. They exchange known peers, new payments and new blocks, and a new node downloads the whole chain from its peers and checks every block itself.

- **Most-work rule.** Each block's work is the expected number of guesses its target requires. A node follows the chain whose blocks add up to the most work. When a heavier branch appears, the node undoes blocks back to the fork, applies the new branch, and puts the losing branch's payments back into its queue.
- **Checkpoints.** Each release carries the hashes of a few blocks of the real chain (from version 1.0: every 1,000th block up to 5,000). A node refuses any chain that disagrees at one of those heights, however much work it claims, so nobody can hand a new node a made-up history or rewrite old history with a stronger machine. Later releases add newer checkpoints; old ones never change.
- **Rewrite limit.** A node never undoes more than 17,280 of its own blocks (one day) to follow another branch. This is node policy, not a block rule: splits shorter than a day heal by themselves, and nothing older than a day can be rewritten from outside, even between releases.
- **Chain watch.** When a node does switch to another branch, it works out which payments didn't survive and tells its owner, loudest if one was to them: that is what spending the same coins twice looks like. After a deep switch the shop till waits for more blocks for a day. The dashboard also shows who mined the last hour, since anyone with more than half could rewrite recent blocks. This doesn't prevent an attack; it stops one going unnoticed.
- **Weighing a branch first.** Before downloading a branch that would replace some of its own blocks, a node fetches only the branch's headers, checks that each carries exactly the difficulty the rules give, and adds up their work. A branch that turns out lighter is refused without a single block being downloaded, and the peer that claimed otherwise is blamed. Every downloaded block's difficulty and clock are checked again before its proof of work is computed.
- **Protection.** Nodes limit how fast each peer may send, cap message sizes, cut off slow connections, and ban for 24 hours any peer that sends blocks without valid work or with forged signatures. A block that doesn't build on a node's chain must carry real proof of work before it can make the node look for the rest of its branch, and a peer that keeps stalling a download is banned too. A node will only connect to public addresses that peers suggest, never to the private addresses of the home network it is in, and keeps at most 2 peers per network block.
- **Home use.** Many home connections (Starlink among them) share one IPv4 address between customers, so nodes cannot be reached over IPv4. Groat listens on IPv6 as well, which reaches such homes directly.
- **Spam.** Nodes only pass on payments with a fee of at least 0.00001 GROAT, and hold at most 25 unconfirmed payments per sender. These are node policies, not block rules.
- **Wallet separation.** The wallet and its keys are reachable only from the computer itself. A phone on the same home network can use the dashboard after entering a password or scanning a pairing code.

## 8. Names, mottoes and seals

Anyone can claim a name like `@nova` by paying at least 1 GROAT to a burn address that nobody holds a key for, with the name in the memo. The first valid claim in the chain wins, and the burned coins are gone forever, which makes hoarding names expensive. Names are 3 to 15 characters from `a–z`, `0–9` and `_`. Wallets then let people pay `@nova` instead of a 77-character address.

A miner can also strike a motto of up to 60 characters into the blocks they find, as old coins carried words around the edge. It sits in the memo of the block's reward, which the rules have always allowed, costs nothing, and can't be erased.

A **seal** is an ordinary payment whose memo is `seal` and a 64-digit fingerprint. The fingerprint is the SHA-256 of a secret mixed with the SHA-256 of a file or a message, so the chain stores proof that something existed without storing the thing itself, and without letting a stranger test guesses. Later the owner shows the original and a code made of the payment id and the secret. The date is not the seal block's own timestamp: until block 500,000 a miner may date a block in the past, so the program uses the latest time among that block, the 1,000 before it and the 100 after it, once those 100 exist. The recipe is in `PROTOCOL.md` section 18. None of this changes which blocks are valid. The codes live in `seals.json`; if the wallet has a password, that file is locked with it. The 24 words cannot rebuild those codes.

## 9. Surviving power cuts and lost computers

Groat is built to be run on home computers whose power may go off at any moment. Each block is forced onto the disk as it is saved. If the last block was only half written, the node keeps every good block before it on its next start, sets the damaged file aside, and fetches or mines the rest again. Wallets, settings and peer lists are saved by writing a new file and swapping it in, so a cut leaves either the old version or the new one, and wallets keep a backup copy that is used automatically.

**Keeping keys.** Each wallet has a 24-word recovery phrase (BIP39 English list) encoding 32 random bytes. Address number *i* uses the ML-DSA-65 key generated from the 32-byte seed HMAC-SHA256(phrase bytes, "Hum ML-DSA-65 key " + *i*; "Hum" is Groat's earlier name, kept so existing phrases keep their keys), so the words alone rebuild every key on any computer: restoring makes addresses in order and keeps those the chain has seen, until 100 in a row are unused. Wallets and the chain live in a data folder apart from the program (`Groat Data` in the user's folder), so updating or deleting the program can't take them; every wallet change is also kept as a dated copy, and the chain is copied every few hours.

## 10. Known limits

We would rather list these than have someone discover them the hard way.

1. **No independent security review.** Groat is a small project and its code has been checked only by its authors. Do not store anything valuable in it.
2. **Concentrated mining.** As section 4 shows, graphics cards dominate. Anyone with more mining power than everyone else together can rewrite recent history (a "51% attack"). Small proof-of-work networks are the easiest to attack in this way. Checkpoints and the one-day rewrite limit (section 7) cap the damage to the most recent day; within it, wait for more blocks before trusting a large payment.
3. **Fast blocks, more forks.** Five-second blocks mean recent payments can be reversed by an ordinary fork. A payment several dozen blocks deep is much safer.
4. **Large payments.** Post-quantum signatures make each payment about 7 KB, so the chain grows quickly. Blocks hold at most 64 payments, about 13 a second: fine for a town, not for a country. Nodes keep old blocks' payments on disk rather than in memory, but every node still stores the whole chain.
5. **Long splits.** A node never undoes more than a day of its own blocks. If the network splits for longer than that, the two halves won't rejoin by themselves: the smaller side must be pointed back at the main chain by hand (restart it from a copy of the main chain).
6. **Freshly mined coins.** Until block 500,000 they can be spent at once, and if their block is later replaced, payments that spent them disappear too. From that height they wait 100 blocks (about 8 minutes), so only a fork deeper than that can do it.
7. **The chain is only as safe as its copies.** The recovery phrase rebuilds keys, not balances: those live in the chain. While few people run nodes, losing every copy of the chain would lose everyone's coins.
8. **Wallet keys are only encrypted if you set a password.** Without one, anyone who copies the `Groat Data` folder can spend its coins. With one, a virus on the PC can still take them while the wallet is unlocked.
9. **Rule changes need everyone.** The changes at block 500,000 keep the same chain and balances, but a node that hasn't been updated by then refuses the new blocks and is left behind on its own until it is.
10. **Seal dates are only as strong as mining.** A seal's date can still be pulled earlier if one party mines the 100 blocks after it alone, back toward the last block someone else mined. On a small network that is possible, especially when nobody else is mining. A seal also does not prove who made the thing, that it did not exist earlier, or that nothing else was sealed.
11. **No value.** Groat is not sold, listed or backed by anything. Nothing here is financial advice.

## 11. Conclusion

Groat is Bitcoin's design with today's parts swapped in: post-quantum signatures, a memory-hard proof of work, fast blocks, and a node small enough to read in an evening and run in the background of a home PC. Its value, if any, is as something to learn from and to share between people who already trust each other enough to run each other's software.

## References

1. S. Nakamoto, *Bitcoin: A Peer-to-Peer Electronic Cash System*, 2008.
2. NIST, *FIPS 204: Module-Lattice-Based Digital Signature Standard (ML-DSA)*, 2024.
3. A. Biryukov, D. Dinu, D. Khovratovich, S. Josefsson, *RFC 9106: Argon2 Memory-Hard Function for Password Hashing and Proof-of-Work Applications*, 2021.
4. tevador et al., *RandomX*, the proof of work used by Monero since 2019.
5. P. Shor, *Polynomial-Time Algorithms for Prime Factorization and Discrete Logarithms on a Quantum Computer*, 1994.
