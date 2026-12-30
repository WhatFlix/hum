# Groat protocol description

This document describes the rules of the Groat chain, chain id `groat-1`, as implemented in version 1.6.0 of the code. It is meant to be complete enough to write an independent checker without reading that code. If this document and the code disagree, tell the project: one of them is wrong.

Contents:

1. Conventions
2. Consensus and policy
3. Constants
4. Keys and addresses
5. Transactions
6. Blocks and the header
7. Compact difficulty and work
8. Proof of work
9. Difficulty rules
10. Timestamps
11. Rewards and supply
12. Accounts and maturity
13. Checking a block, step by step
14. Genesis
15. Checkpoints
16. Choosing between branches
17. The file blocks.jsonl
18. Memo conventions
19. Local policy
20. Network messages
21. Test vectors
22. Known weaknesses
23. Reporting a problem
24. Appendix: a complete two block chain file

## 1. Conventions

- "Must" marks a rule. A block that breaks a rule is invalid.
- `floor(x)` rounds towards minus infinity. `//` is integer division that rounds down.
- All target and work arithmetic uses integers of unlimited size.
- Hex is lower case. A hash written as hex is its 32 bytes in the order the hash function gives them. Nothing is reversed, unlike Bitcoin.
- When a hash is compared as a number, its first byte is the most significant.
- `||` joins byte strings.
- Ids, txids and merkle nodes use one SHA-256, not two as in Bitcoin. The only hash of a hash outside the merkle tree is the address checksum (section 4.3).
- A **unit** is the smallest amount. 1 GROAT is 100,000,000 units. All amounts in the chain are in units.
- Height is the number of a block. Genesis is height 0.
- Patterns such as `^[0-9a-f]{64}$` must match the whole string. In some languages `$` also matches before a final newline. That is not allowed here.

## 2. Consensus and policy

Sections 4 to 15 are consensus rules, except where a paragraph says otherwise. Everyone must apply them in the same way, or they end up on different chains.

Section 16 mixes the two. Choosing the branch with the most work is needed for agreement. The limit on undoing blocks is policy.

Sections 18, 19 and 20 are not consensus. A block is not invalid because it breaks something written there.

A checker for a chain file has no use for the clock. The rule about blocks dated in the future (section 10) applies only when a block arrives. A checker must not apply it to old blocks.

## 3. Constants

| Name | Value |
|---|---|
| Chain id | `groat-1` |
| Address prefix | `groat` |
| Units per GROAT | 100,000,000 |
| Block version | 2 |
| Target block time | 5 seconds |
| Old rule: blocks between changes | 20 |
| Old rule: largest change | factor 4 |
| Largest (easiest) target, MAX_TARGET | 2^248 - 1 |
| Starting bits | `0x1f0fffff` (521142271) |
| First reward | 50,000,000 units |
| Halving interval | 21,000,000 blocks |
| Most transactions in a block | 64, reward included |
| Longest memo | 80 UTF-16 code units |
| Upgrade height | 500,000 |
| New rule: half-life | 150 seconds |
| New rule: longest gap counted | 300 seconds |
| Maturity | 100 blocks |
| Future limit (on arrival only) | 120 seconds |
| Undo limit (policy) | 17,280 blocks |

A test chain may use another upgrade height, and no checkpoints. Then that height replaces 500,000 wherever this document names it. The new difficulty rule needs two earlier blocks, so it never applies to block 1.

## 4. Keys and addresses

### 4.1 Public keys

Signatures use ML-DSA-65 as defined in FIPS 204. The raw public key is 1,952 bytes.

A transaction carries the key in DER form (SubjectPublicKeyInfo). For ML-DSA-65 this is always the same 22 byte prefix followed by the raw key, 1,974 bytes in all:

```
30 82 07 b2 30 0b 06 09 60 86 48 01 65 03 04 03 12 03 82 07 a1 00
```

The 1,974 bytes are written in standard base64, with the alphabet `A-Z a-z 0-9 + /`. That is exactly 2,632 characters with no `=` padding. No other text is a valid key. Whitespace, URL-safe base64 and a different prefix are all invalid. In this document **the key string** means these 2,632 characters and **the key bytes** means the 1,974 DER bytes.

### 4.2 Signatures

A signature is 3,309 bytes, written in standard base64. That is exactly 4,412 characters with no padding.

It is a "pure" ML-DSA-65 signature with an empty context string. It is not the pre-hashed variant (HashML-DSA). The message is the payload of section 5.2, byte for byte. Verification is `ML-DSA.Verify(pk = raw 1952 byte key, M = payload, sigma = signature, ctx = empty)`.

Signing may be randomised, so one transaction can have many valid signatures.

### 4.3 Addresses

```
h        = SHA-256(key bytes)            32 bytes, over all 1,974 DER bytes
checksum = first 4 bytes of SHA-256(h)   h as 32 raw bytes, not as hex
address  = "groat" + hex(h || checksum)
```

An address has 5 + 72 = 77 characters. It is valid if it matches `^groat[0-9a-f]{72}$` and its checksum is right. Upper case hex is invalid. An address is valid even if nobody has a key for it.

The **burn address** uses 32 zero bytes for `h`:

```
groat000000000000000000000000000000000000000000000000000000000000000066687aad
```

### 4.4 Wallet keys from a recovery phrase (not consensus)

A wallet phrase is 24 words from the BIP39 English list, holding 32 random bytes. Key number i, counted from 0, has the 32 byte FIPS 204 key generation seed `HMAC-SHA256(key = phrase bytes, message = "Hum ML-DSA-65 key " + i)`, with i in decimal. The phrase bytes are the 32 bytes themselves, not the 64 byte BIP39 seed. "Hum" is Groat's old name.

## 5. Transactions

### 5.1 Fields

A transaction is a JSON object with these fields.

| Field | JSON type | Meaning |
|---|---|---|
| `from` | string | The key string of the sender, or `coinbase` |
| `to` | string | The address that is paid |
| `amount` | number | Units paid |
| `fee` | number | Units paid to the miner |
| `nonce` | number | Number of payments this sender made before. In a reward: the block height |
| `memo` | string | Free text |
| `sig` | string | The signature, or empty for a reward |

If `memo` or `sig` is missing or is JSON `null`, it counts as the empty string. If any other field is missing or has the wrong type, the transaction is invalid. If `memo` or `sig` is present, not null and not a string, the transaction is invalid. Fields with other names are ignored.

### 5.2 The payload: the bytes that are hashed and signed

The payload is a JSON array of seven values, encoded as UTF-8, with no spaces between the parts and no newline at the end:

```
["groat-1",FROM,TO,AMOUNT,FEE,NONCE,MEMO]
```

FROM, TO and MEMO are JSON strings. AMOUNT, FEE and NONCE are plain decimal integers: no sign, no leading zero, no decimal point, no exponent. Zero is `0`. The signature is not part of the payload.

Strings are written exactly as JavaScript's `JSON.stringify` writes them. Start and end with `"`. In between, treat the characters as follows.

| Character | Written as |
|---|---|
| `"` | `\"` |
| `\` | `\\` |
| U+0008, U+0009, U+000A, U+000C, U+000D | `\b`, `\t`, `\n`, `\f`, `\r` |
| Any other character below U+0020 | `\u` and four lower case hex digits, such as `\u0001` |
| A lone surrogate, U+D800 to U+DFFF without its partner | `\u` and four lower case hex digits, such as `\ud800` |
| Anything else | Itself, in UTF-8 |

Note what is **not** escaped: `/`, U+007F, U+2028, U+2029, accented letters and emoji. An emoji written in the file as two `\u` escapes becomes its 4 byte UTF-8 form in the payload.

A normal payment has only one part that needs this care, the memo. Memos are not Unicode normalised, trimmed or changed in any other way.

### 5.3 Transaction id

```
txid = SHA-256(payload)
```

The txid does not cover the signature. Merkle trees use the 32 raw bytes. Elsewhere it is shown as 64 hex digits.

### 5.4 Checks on one transaction

For every transaction:

1. `to` must be a valid address.
2. `amount`, `fee` and `nonce` must each be a whole number from 0 to 9,007,199,254,740,991 (2^53 - 1).
3. `memo` must be at most 80 UTF-16 code units long. A character above U+FFFF counts as 2. So 40 typical emoji fit and 41 do not.

If `from` is exactly `coinbase`, the transaction is a **reward**. Then `sig` must be empty and `fee` must be 0. Amount 0 passes at this point, but section 11 fixes the amount.

Otherwise it is a **payment**. Then:

4. `amount` must be at least 1. The fee may be 0. (Nodes do not pass on payments with a tiny fee, but that is policy.)
5. `from` must be a valid key string.
6. `sig` must be a valid signature of the payload by that key.

Paying the burn address, or yourself, is allowed. So is a reward that pays the burn address.

### 5.5 Reading numbers

The code reads JSON as JavaScript does. Every number literal becomes the nearest 64 bit floating point number, and only then is it checked. So `5.0e7` and `50000000` are the same value, and `-0` is the same as `0`. The value `50000000.5` is not a whole number and is refused. A literal such as `50000000.0000000000001` rounds to a whole number and is accepted. The payload always uses the plain decimal form. A literal too large for a double, such as `1e400`, becomes infinity. That is not a whole number, so it is refused. A literal too small, such as `1e-400`, becomes 0.

Nodes always write plain integers, so this matters only for files made by hand. A strict checker should convert each literal to a double first. Do not accept a JSON string such as `"5"` or the values `true` and `false` as a number. All this holds for the numbers in the header too.

If an object has the same key twice, the last one counts.

## 6. Blocks and the header

### 6.1 Header

The header is exactly 80 bytes. All numbers are unsigned 32 bit, most significant byte first.

| Offset | Bytes | Field | Notes |
|---|---|---|---|
| 0 | 4 | `version` | must be 2 |
| 4 | 32 | `prevHash` | id of the block before |
| 36 | 32 | `merkleRoot` | section 6.3 |
| 68 | 4 | `time` | seconds since 1970-01-01 UTC |
| 72 | 4 | `bits` | compact target |
| 76 | 4 | `nonce` | any value, changed by miners |

In JSON, `prevHash` and `merkleRoot` are strings of exactly 64 lower case hex digits. The others are JSON numbers, whole and from 0 to 4,294,967,295.

### 6.2 Block id

```
block id = SHA-256(header)
```

The next block's `prevHash` is this id. The proof of work is a different hash (section 8).

The header covers the txids through the merkle root. It does not cover signatures. Two files can hold the same block ids with different, equally valid signatures. A checker must check the signatures that are in its file. A right merkle root does not prove that they are right.

### 6.3 Merkle root

Start with the list of raw txids in block order, the reward first. While the list has more than one entry, replace it as follows. Take the entries two at a time. Each pair becomes `SHA-256(left || right)`. If one entry is left over at the end, it is paired with itself. The last entry standing is the root.

With one transaction the root is its txid, with no extra hash.

All txids in a block must be different. This also stops the known trick of repeating the last entries without changing the root.

### 6.4 Block contents

A block holds 1 to 64 transactions. The first must be a reward, and no other may be. There is no limit on bytes as such. The order of payments matters (section 12).

## 7. Compact difficulty and work

`bits` holds a target in 4 bytes, much as in Bitcoin.

**From bits to target.** Let `size = bits // 2^24` and `m = bits mod 2^23`. Bit 23 is ignored.

```
target = m // 256^(3 - size)      if size <= 3
target = m * 256^(size - 3)       if size > 3
```

**From target to bits.** Let `size` be the number of bytes needed to write the target. Use 1 for target 0.

```
m = target * 256^(3 - size)       if size <= 3
m = target // 256^(size - 3)      if size > 3
if m >= 0x800000:  m = m // 256,  size = size + 1
bits = size * 2^24 + m
```

This rounds down, so the stored target can be a little smaller than the exact one. Every new difficulty is calculated from the rounded target of the block before, never from an unrounded one.

MAX_TARGET becomes bits `0x2000ffff`. Its decoded target is 2^248 - 2^232, slightly below MAX_TARGET. This is the easiest target that can occur in the chain.

**Work.** The work of a block is the expected number of guesses:

```
work = 2^256 // (target + 1)
```

The total work of a chain is the sum for all its blocks, genesis included.

## 8. Proof of work

Compute Argon2d (RFC 9106) with exactly these parameters.

| Parameter | Value |
|---|---|
| Type | Argon2d (type 0), not Argon2i or Argon2id |
| Version | 1.3 (0x13) |
| Password (message) | the 80 header bytes |
| Salt | the 16 ASCII bytes `hum-pow-argon2d!` |
| Memory | 2,048 KiB |
| Passes | 1 |
| Lanes (parallelism) | 1 |
| Output length | 32 bytes |
| Secret and associated data | none |

Salt in hex: `68756d2d706f772d6172676f6e326421`.

Read the 32 output bytes as a number, first byte most significant. The proof is valid if this number is **less than or equal to** the target of the header's `bits`.

Every block needs this, except genesis.

A node checks the proof of work when a block arrives. It does not check it again when it starts and reads its own file. An independent checker must check it for every block.

## 9. Difficulty rules

The `bits` of a block must be exactly what the rules give. A harder value is also invalid. Write `H` for the height of the new block. `bits[n]` and `time[n]` are the fields of the block at height n.

### 9.1 The old rule: H below 500,000

If H is below 40, or H is not a multiple of 20, then `bits[H] = bits[H-1]`.

Otherwise:

```
actual = time[H-1] - time[H-21]
actual = max(25, min(400, actual))
target = target(bits[H-1]) * actual // 100
target = min(target, MAX_TARGET)
bits[H] = to_bits(target)
```

In the third line, multiply first and then divide. `actual` covers 20 gaps, and 100 seconds are expected. It can be negative before the clamp, because old blocks may be dated before their parent. The first possible change is at block 40, which uses the times of blocks 39 and 19.

Worked example. The block before has bits `0x1f0fffff` and the 20 gaps took 50 seconds.

- target = 0x0fffff * 2^224
- times 50, divided by 100, rounded down = 0x07ffff8 * 2^220
- the top three bytes of the 31 byte number are 07 ff ff, so bits = `0x1f07ffff`

More examples:

| bits before | time[H-1] - time[H-21] | new bits | note |
|---|---|---|---|
| `1f0fffff` | 100 | `1f0fffff` | on time |
| `1f0fffff` | 99 | `1f0fd709` | |
| `1f0fffff` | 150 | `1f17fffe` | |
| `1f0fffff` | 0 | `1f03ffff` | counted as 25 |
| `1f0fffff` | -7 | `1f03ffff` | counted as 25 |
| `1f0fffff` | 1000 | `1f3ffffc` | counted as 400 |
| `1f7fffff` | 400 | `2000ffff` | stopped at MAX_TARGET |
| `1e123456` | 137 | `1e18f0a9` | |

### 9.2 The new rule: H at or above 500,000

The difficulty changes at every block. Block 500,000 itself is the first one that uses this rule. It uses it instead of the old rule, although 500,000 is a multiple of 20.

```
gap      = time[H-1] - time[H-2]
seconds  = min(300, max(0, gap)) - 5              from -5 to 295
exponent = floor(seconds * 65536 / 150)           rounds down, also when negative
whole    = floor(exponent / 65536)                -1, 0 or 1
f        = exponent - whole * 65536               0 to 65535
factor   = 65536 + ((195766423245049*f + 971821376*f*f + 5127*f*f*f + 2^47) // 2^48)

t = target(bits[H-1]) * factor
if whole >= 0:  t = t * 2^whole
if whole < 0:   t = t // 2^(-whole)
t = t // 65536
t = min(t, MAX_TARGET)
t = max(t, 1)
bits[H] = to_bits(t)
```

This is close to `target * 2^((gap - 5) / 150)`, but only the integer steps above count. Keep them in this order.

Many languages round integer division towards zero, which is wrong for a negative `seconds`. For gap 0 the exponent is floor(-2184.53) = -2185, not -2184. The sum inside `factor` can pass 2^63. It stays below 2^64, so it fits an unsigned 64 bit integer but not a signed one. The products with `target` need up to 266 bits.

For block 500,000 the two times come from blocks 499,999 and 499,998. They follow the old time rule, so the gap may be negative. It then counts as 0. From block 500,001 on it cannot be negative.

Worked examples, all with bits before = `0x1f0fffff`:

| gap | seconds | exponent | whole | f | factor | new bits |
|---|---|---|---|---|---|---|
| 0 | -5 | -2185 | -1 | 63351 | 128084 | `1f0fa29f` |
| 5 | 0 | 0 | 0 | 0 | 65536 | `1f0fffff` |
| 6 | 1 | 436 | 0 | 436 | 65840 | `1f1012fe` |
| 120 | 115 | 50244 | 0 | 50244 | 111507 | `1f1b392e` |
| 155 | 150 | 65536 | 1 | 0 | 65536 | `1f1ffffe` |
| 300 | 295 | 128887 | 1 | 63351 | 128084 | `1f3e8a7c` |

For gap 0, the number before `to_bits` is `0fa29f05d6` followed by 52 zeros in hex, a 31 byte number. Its top three bytes give `1f0fa29f`.

More: gap 1 gives `1f0fb527`, gap 4 gives `1f0fed27`, gap 30 gives `1f11f5fe`. Gaps -5 and 9999 give the same as 0 and 300. From `1e123456`, gap 0 gives `1e11ca18` and gap 12 gives `1e12cdef`. From `1f7fffff`, gap 300 gives `2000ffff`.

### 9.3 Everything that changes at block 500,000

1. Difficulty follows section 9.2.
2. A block may not be dated before its parent (section 10).
3. Fresh rewards must wait (section 12.3).

Nothing else changes. The chain, the balances and all formats carry on. A node that does not know the new rules will refuse the new blocks.

## 10. Timestamps

Take the times of the last 11 blocks before the new one, or of all of them if there are fewer. Genesis counts. Sort them. With n values, numbered from 0, the median is number `n // 2`. For an even n this is the later of the two middle ones.

- The new block's time must be **greater than** this median.
- From block 500,000 on, it must also be **at or after** the time of its parent. An equal time is allowed if it is above the median.

When a node receives a block, the time may be at most 120 seconds after the node's own clock. A block further ahead is refused for now, not for ever. The same block becomes acceptable when its time comes. This is a rule for arrival, since clocks differ. It cannot be checked from a file.

## 11. Rewards and supply

```
halvings  = H // 21,000,000
reward(H) = 50,000,000 // 2^halvings      units
```

The reward is 50,000,000 units (0.5 GROAT) for blocks 1 to 20,999,999. Block 21,000,000 is the first to pay 25,000,000. The reward becomes 0 at block 546,000,000.

In every block after genesis, the first transaction must have:

- `from` = `coinbase`, `sig` empty, `fee` 0
- `nonce` = the height of the block
- `amount` = `reward(H)` + the sum of the fees of all payments in the block, **exactly**. Paying less is also invalid.

The memo may be any text within the limit.

All rewards together come to 2,099,999,698,000,000 units, or 20,999,996.98 GROAT. That is slightly below the round figure of 21 million, because rewards are rounded down and genesis pays nothing.

## 12. Accounts and maturity

### 12.1 State

Each address has a balance in units and a nonce. Both start at 0. The nonce counts the payments this address has sent.

### 12.2 Applying a block

Go through the payments (all transactions but the first) in block order. For each one:

1. `sender` is the address made from `from` (section 4.3).
2. `nonce` must equal the sender's current nonce.
3. `cost = amount + fee` must be at most 2^53 - 1 and at most the sender's current balance.
4. From block 500,000 on, the maturity check of section 12.3 must pass.
5. Take `cost` from the sender and add 1 to the sender's nonce.
6. Add `amount` to the balance of `to`.

After all payments, add the reward's `amount` to the address in the reward's `to`. The reward does not change any nonce.

What follows from this order:

- Coins received in a block can be spent by a later payment in the same block.
- The miner cannot spend a block's reward or its fees within that block.
- Someone paying themselves loses only the fee, but must own amount plus fee.
- Several payments by one sender must appear in nonce order.

If any step fails, the whole block is invalid and changes nothing.

### 12.3 Maturity, from block 500,000

For a payment in block H, let `immature` be the sum of the reward amounts, fees included, of blocks `max(1, H-100)` to `H-1` that pay the sender. The payment needs

```
balance - immature >= cost
```

where `balance` is the sender's balance at that moment, after the earlier payments of the same block. `immature` is fixed for the whole block.

Details that are easy to get wrong:

- A reward from block B can first be spent in block **B + 101**. In block B + 100 it is still locked.
- `immature` includes rewards of blocks before 500,000. For block 500,000 it covers blocks 499,900 to 499,999.
- `immature` counts those rewards even if they were already spent, which was allowed before block 500,000. Then `balance - immature` can be low or negative, and coins that the address received from others are held back too, until those rewards are 100 blocks old. Example: an address earns 50,000,000 just before the upgrade and spends it. It then receives 20,000,000 from a friend. It cannot spend these until the reward has matured.
- Received payments never have to wait on their own account.
- Genesis payouts would not count, but there are none.

## 13. Checking a block, step by step

Given valid blocks 0 to H-1, block H is valid if all of this holds:

1. It is a JSON object with an object `header` and an array `txs`.
2. `version` is 2 and all header fields have the right form (section 6.1).
3. `prevHash` is the id of block H-1.
4. `bits` is the required value (section 9).
5. If H is a checkpoint height, the block id is the one listed (section 15).
6. The proof of work meets the target (section 8).
7. The time is allowed (section 10).
8. There are 1 to 64 transactions, with different txids.
9. The merkle root is right (section 6.3).
10. The first transaction is a valid reward with `nonce` = H.
11. All others are valid payments and can be applied in order (sections 5.4 and 12).
12. The reward amount is exact (section 11).

The order of the checks does not change the outcome, only the error message.

Unknown keys in the block or the header are ignored.

`height` and `hash` in a block object are for convenience. The code ignores them when it checks a block, even if they are missing or wrong. The true height is the block's position, and the true id is calculated. A checker may warn when they differ, but must not call the block invalid.

## 14. Genesis

Block 0 is not mined and is not checked like other blocks. It is built from `genesis.json`:

```json
{
  "chainId": "groat-1",
  "time": 1797774189,
  "message": "Groat genesis 20 Dec 2026 - money made common: nothing pre-mined, nothing pre-sold",
  "allocations": []
}
```

Its only transaction is a reward of amount 0, fee 0 and nonce 0 to the burn address, with the message as memo and an empty signature. (The message has 82 characters. The limit of 80 does not apply to genesis.) If there were allocations, each would add one more reward transaction with nonce 1, 2, 3 and so on. There are none, so nobody had coins before block 1.

The header has version 2, `prevHash` of 64 zeros, the merkle root, the time above, bits `0x1f0fffff` and nonce 0.

```
payload    ["groat-1","coinbase","groat000000000000000000000000000000000000000000000000000000000000000066687aad",0,0,0,"Groat genesis 20 Dec 2026 - money made common: nothing pre-mined, nothing pre-sold"]
txid       b752f16f8a99faff3dad2d086550c7af629bb59e3e5b9efe603f2c6892d45816
merkleRoot b752f16f8a99faff3dad2d086550c7af629bb59e3e5b9efe603f2c6892d45816
header     000000020000000000000000000000000000000000000000000000000000000000000000b752f16f8a99faff3dad2d086550c7af629bb59e3e5b9efe603f2c6892d458166b27db6d1f0fffff00000000
block id   d1ea627af58a0b3f5fd3a60de1f1d9be59532978d76b421bd4a59de0e8e92322
work       4096
```

Genesis has no valid proof of work, and needs none. A checker can simply hard code the block id, time, bits and work.

## 15. Checkpoints

At these heights the block id must be the one listed. A chain that differs is invalid, however much work it has.

| Height | Block id |
|---|---|
| 1000 | `721115e45851192027b0c934d67484ce54d2aca6a1a0d526b0c59210cd41e216` |
| 2000 | `18630ca50c18839c929006aae4ce3dce8eb3cdbaaf70df888f3a9a95d25fd534` |
| 3000 | `50deabca57470d5f2eb7322aa2dd0656c52e63aedbd9df85955d43eba962c34b` |
| 4000 | `0b01cfbd0543cee26d32603ae4cc65daca431f6a1aa5e4277ad98b32c0c47c20` |
| 5000 | `b6c78bbd657682dddca3262af45ce4fb5051e84750ebdcd4e11b08e866ca2279` |

A chain shorter than a checkpoint is not invalid for that reason. Later releases may add checkpoints for blocks that already exist. Checkpoints mean trusting the people who make the releases.

## 16. Choosing between branches

Among valid chains, a node follows the one with the **most total work** (section 7). It is not the one with the most blocks. The new branch must have strictly more work. On a tie, the node stays where it is, so for a short time two nodes can honestly disagree. The next block usually settles it.

To switch, a node undoes its blocks back to the last common one and applies the new branch from there. If any block of the new branch is invalid, it restores the old chain. It does the same if a block is dated too far ahead (section 10), but then it may try the branch again later.

Two limits apply. Let `fork` be the height of the last common block.

Both concern only a branch that would undo blocks of the node.

- **Checkpoints.** A branch is refused if `fork` is below the highest checkpoint the node's chain has reached. Splitting off right after that checkpoint is allowed.
- **Undo limit, which is policy.** A node refuses to undo more than 17,280 of its own blocks, about one day. So a network split that lasts longer may not heal by itself. Two nodes with different history can then stay on different chains, although both follow this document. This must be repaired by hand. After it has switched to a branch with fewer blocks, a node may refuse a little earlier, because it no longer has the data to go back.

A checker of a single chain file does not need this section. To compare two files, check both and compare total work.

## 17. The file blocks.jsonl

The file holds the node's current chain. It is UTF-8 text without a byte order mark. Each line is one block as JSON, ended by a newline (byte 0x0A). **Genesis is not in the file.** The first line is block 1, and lines are in height order. The file holds one chain only, with no stale blocks.

A node writes each line in this exact form, without spaces, keys in this order:

```
{"height":1,"hash":"...","header":{"version":2,"prevHash":"...","merkleRoot":"...","time":...,"bits":...,"nonce":...},"txs":[{"from":"...","to":"...","amount":...,"fee":...,"nonce":...,"memo":"...","sig":"..."}]}
```

Strings follow the escaping rules of section 5.2. When reading, key order, spaces between the parts of a line and extra keys do not matter. Each line must be strict JSON (RFC 8259): no comments, no trailing commas, no numbers such as `01`. Only space, tab, 0x0D and 0x0A count as space.

How a node reads the file:

- Lines are split at byte 0x0A only.
- A byte order mark is not skipped. A file that starts with one is damaged at line 1, so none of its blocks are loaded.
- A line that is empty, or is a single 0x0D, is skipped. A line of only spaces, or of zero bytes, counts as damage.
- A 0x0D before the newline is harmless, as JSON allows it as space.
- The last line may lack its newline. It is read like any other.
- Bytes that are not valid UTF-8 are read as U+FFFD, one for each bad sequence, in the usual way of the WHATWG encoding standard. For example, `ff` gives one U+FFFD, `f0 9f a6` at the end of a string gives one, and `ed a0 80` gives three.
- At the first line that is damaged or breaks a rule, reading stops. The blocks before it stay. The node saves a copy of the file and cuts the damaged part off.

So the result for a file is the longest run of valid blocks from the start. A checker should report the height reached, the id of the last block, the total work, and the first problem with its line number. Skipped lines count in the line number. It can also compare balances.

The `height` and `hash` in a line are labels. A node works both out itself and does not refuse a line whose labels are wrong. (Up to version 1.5.1 a wrong `hash` could stop the node from reading that block's old payments back later, so a program that writes this file should still write the right ones.)

There is one deliberate difference. A node skips the proof of work when it reads its own file. A checker must not. A file with a bad proof of work is loaded by a node but refused by a correct checker. The other rules, except the clock, are applied in both cases.

## 18. Memo conventions

These give some memos a meaning. They never make a block invalid. This is only an overview.

- **Names.** A payment of at least 1 GROAT to the burn address with the memo `@name` or `@name EMOJI` claims a name. A name has 3 to 15 characters from `a-z`, `0-9` and `_`. There is exactly one space before the emoji. If the text there is not a single emoji, the name still counts, with a standard emoji. The first claim in chain order wins. Each address holds one name at a time. Claiming a new one frees the old one, and anyone may then claim it. Claiming your own name again only changes its emoji.
- **Stamp cards.** A shop pays itself with the memo `perk new STAMPS MINIMUM REWARD` to start a card, or `perk end ID` to stop one. A customer pays the shop with `perk use ID` to use a full card. ID is the first 12 hex digits of the txid of the offer. A stamp is a payment to the shop by someone else, after the offer, of at least MINIMUM GROAT and at least 0.01 GROAT, whose memo does not start with `perk `. A shop can have 5 cards running.
- **Seals.** A payment by anyone, of any amount and to any address, with the memo `seal MARK`, where MARK is 64 lower case hex digits. MARK is the SHA-256, in hex, of the ASCII text `groat-seal-1:SECRET:FILE`. SECRET is 32 lower case hex digits, chosen at random. FILE is the SHA-256 of the file in 64 lower case hex digits. A sealed message counts as a file: its UTF-8 bytes, after every CR LF or CR becomes LF, spaces and line breaks at both ends are removed (as ECMAScript `trim` does) and the text is put in Unicode form NFC. The owner proves it with the code `TXID.SECRET` and the file. The program gives as its date the latest header time among the seal's block, the 1,000 before it and the 100 after it, once those 100 exist. Taking the seal's own block is not safe: the rules allow a miner to put an old time on it (section 10). Someone who mines those 100 later blocks alone can still pull the date back toward the last block anyone else mined.
- **Mottoes.** The memo of a mining reward may carry a short text by the miner. The program writes at most 60 characters.

Memos and mottoes come from strangers. Clean them before showing them on a screen.

## 19. Local policy

Each node decides these for itself. Changing them does not split the chain.

- A node takes and passes on only payments with a fee of at least 1,000 units (0.00001 GROAT).
- It holds at most 25 waiting payments per sender and 10,000 in total.
- When the pool is full, a payment with a higher fee can push out the cheapest one that is its sender's last. It never pushes out one by the same sender.
- A payment must fit after those already waiting: right nonce, enough coins. There is no replacing a payment by one with a higher fee.
- When a node builds a block, it takes the best paying next payment among the senders, up to 63.
- Payments from blocks that were undone go back to the pool if they still fit and it is not full. The smallest fee and the limit of 25 do not apply to them.
- Only the most recent day of blocks can be undone (section 16).

A block may hold payments that this policy would refuse, for example with fee 0. The block is still valid.

## 20. Network messages

This is an overview, not enough to write a full node. None of it is consensus.

Nodes talk JSON over plain HTTP. The usual port is 7778. Requests carry these headers:

| Header | Content |
|---|---|
| `x-groat-chain` | `groat-1`. A request for another chain is refused with status 400. A request without this header is answered, except `POST /p2p/branch` |
| `x-groat-node` | A random id, new at each start. A node that sees its own id answers 409 `self` |
| `x-groat-port` | The port on which the sender can be called back |

| Request | Meaning |
|---|---|
| `GET /p2p/status` | Chain id, genesis id, height, tip id, total work as a decimal string, upgrade height and more |
| `GET /p2p/peers` | Up to 32 addresses of other nodes |
| `POST /p2p/locate` | Body `{"locator":[ids]}`. Answer `{"height":n}`, the height of the first listed block that this node has, or 0. Only the first 64 ids are looked at |
| `GET /p2p/headers?from=H&limit=N` | Array of headers, up to 2,000. Starts at block 1 at the earliest |
| `GET /p2p/blocks?from=H&limit=N` | Array of blocks, up to 500, and about 4 MB. `from=0` includes genesis |
| `POST /p2p/block` | Body `{"block":{...}}`. Announces a block |
| `POST /p2p/tx` | Body `{"tx":{...}}`. Announces a payment |
| `POST /p2p/branch` | Body `{"blocks":[...]}`, up to 5,000 blocks and 6 MB. Hands over blocks to a node that cannot fetch them |
| `GET /p2p/next?tip=ID` | Answers with the status when the tip is no longer ID, or after 20 seconds |
| `GET /p2p/waiting` | Txids of waiting payments |
| `POST /p2p/waiting` | Body `{"ids":[...]}`, up to 50. Returns those payments |
| `GET /p2p/reach?port=N` | Asks the node to call the sender back, to learn if it can be reached |

Blocks and transactions have the form of section 17. A locator lists the ids of the newest 10 blocks, then ids at growing distances, then genesis.

About every 5 seconds a node asks its peers for their status. If a peer claims more total work, the node finds the last common block, checks the headers first if its own blocks would be undone, downloads the blocks, checks them all, and then switches. Claims are never trusted without checking.

Nodes limit request rates and sizes. A node that sends invalid blocks or bad signatures collects points, and at 100 points it is blocked for 24 hours. Points fade by half every hour. If a node is too busy it answers 429.

## 21. Test vectors

All values were calculated by running the Groat code. The keys here are public. **Never use them for real coins.**

### 21.1 Address from a public key

Key A comes from FIPS 204 key generation with the 32 byte seed `00 01 02 ... 1f`. Its full key string is in the appendix. Key B uses the seed `20 21 22 ... 3f`.

```
key A, raw key, first 16 bytes   48683d91978e31eb3dddb8b0473482d2
key A, raw key, last 16 bytes    96a4e81b2104bc460a051e02f2e8444f
SHA-256 of the 1,974 key bytes   b8b62131bfbe84433efb2273d7f5b87f7a22854a2cfd366fc2aead86d837c52d
checksum                         cf95fbe8
address A   groatb8b62131bfbe84433efb2273d7f5b87f7a22854a2cfd366fc2aead86d837c52dcf95fbe8
address B   groat1effd0a04d431532166e99371ef150992b40de1211d34b8fe2c0719e60ca83ca4982e906
```

### 21.2 Txid of a reward

```
payload  ["groat-1","coinbase","groatb8b62131bfbe84433efb2273d7f5b87f7a22854a2cfd366fc2aead86d837c52dcf95fbe8",50000000,0,1,"test vector"]
txid     53fd7ea509d8ccd33e0116c1b81e3c148a955c35297703dc858af41d2513d556
```

### 21.3 Txid of a payment

Key A pays address B 12,345,678 units with fee 1,000 and nonce 0. The memo is `hello "Groat"`, a newline, `é` (U+00E9), a space and the fox emoji (U+1F98A). The payload has 2,769 bytes. It ends with:

```
...",12345678,1000,0,"hello \"Groat\"\né 🦊"]
txid     c4e70d64ef8e3e6b769d90145a81483f5a27472b49c5938dcfac3f9997306f46
```

Here `\n` is a backslash and the letter n. The last two characters are plain UTF-8. The transaction with its signature is in the appendix.

### 21.4 Escaping

This is not a valid transaction, only a test of the payload. `from` is `x`, `to` is address A, amount 1, fee 2, nonce 3. The memo has these 16 UTF-16 code units, in hex:

```
0071 0022 005c 002f 000a 0009 0008 000c 000d 0001 007f 2028 00e9 d83e dd8a d800
```

The payload from the memo's opening quote to the end is, in hex:

```
22715c225c5c2f5c6e5c745c625c665c725c75303030317fe280a8c3a9f09fa68a5c7564383030225d
```

The txid is `502a3b2ef137f3061479f48911310ea23eb17806a69f2d3c8a46a29607ef9cfe`.

### 21.5 Merkle roots

Leaves are 32 bytes each: a = `00` repeated, b = `11` repeated, c = `22` repeated, d = `33` repeated, e = `44` repeated.

```
[a]              0000000000000000000000000000000000000000000000000000000000000000
[a, b]           8878b15a7d6a3a4f464e8f9f42591dbc0cf4bedea0ec309003d2b2ee53655ef8
[a, b, c]        f59242779d0bc9cfb1f3decf078f0dd2e0a5797bad13a4451ed3a96ad0e4182f
[a, b, c, d, e]  ae34cc7349863b0540da9636267a42625d9ab7ea5be7a995550b66fdc0ab2ef2
```

### 21.6 Compact form and work

| bits | target in hex | work |
|---|---|---|
| `2000ffff` | `00ffff` and 58 zeros | 256 |
| `1f0fffff` | `000fffff` and 56 zeros | 4096 |
| `1f00ffff` | `0000ffff` and 56 zeros | 65537 |
| `1e0ffff0` | `00000ffff0` and 54 zeros | 1048592 |
| `1d00ffff` | `00000000ffff` and 52 zeros | 4295032833 |

| target in hex | bits |
|---|---|
| `1` | `01010000` |
| `7f` | `017f0000` |
| `80` | `02008000` |
| `7fffff` | `037fffff` |
| `800000` | `04008000` |
| `123456789a` | `05123456` |

### 21.7 Block id and proof of work

Block 1 of the test chain, really mined:

```
header     00000002d1ea627af58a0b3f5fd3a60de1f1d9be59532978d76b421bd4a59de0e8e9232253fd7ea509d8ccd33e0116c1b81e3c148a955c35297703dc858af41d2513d5566b27db721f0fffff000012d4
block id   615992f2ac50e3bc9f7b6c7213e82021b1c69db82aa2327d9276ccb75039c486
pow hash   00062b31750d3b25b7a44a606e0eb354615f9853a2615c04742d2fe2a63003c8
target     000fffff00000000000000000000000000000000000000000000000000000000
```

The same header with nonce 0 has the pow hash `9703a59653a123eb300fd75e612a257097ea001119368daf6b88b78250de506f`, which misses the target. The genesis header has the pow hash `15ce873bfe5eb351dd3df859203e428e5be82fdb1946b70b975548aa01c17397`.

Difficulty vectors are in sections 9.1 and 9.2.

### 21.8 A two block chain

The appendix has a complete file. The right results are:

```
height       2
tip          fdbb305d55d5ab905194520cd6a3982a70bce575481dbadf3522127475d0399c
total work   12288
address A    balance 37653322, nonce 1
address B    balance 62346678, nonce 0
```

In block 2 the reward goes to address B. Its amount is 50,001,000, which is the reward plus the fee. The two txids are `01ba15f57347004a28d5e8861e568ed363511dfa67ff0e6e562b76ef9fa6476d` and `c4e70d64ef8e3e6b769d90145a81483f5a27472b49c5938dcfac3f9997306f46`. The merkle root is `69b5f399dcf6f19ed044651871b747f841858faf74f2a986a406de6d26ea2e5d`. The pow hash is `000e3fa4e209fd48193ad5543abc4ae80eb5720cda77a29e81f512da0c2faec9`.

This is a test chain. It is not part of the real Groat chain.

## 22. Known weaknesses

- **A majority miner can rewrite recent payments.** Whoever has more mining power than everyone else together can build a heavier branch in secret. They can undo recent payments and spend the coins again. They can also keep payments out of blocks. Checkpoints and the undo limit restrict how far back this goes. They do not prevent it for the last day. On a small network this needs little money. Wait for more blocks before you rely on a large payment.
- **One miner has mined most coins so far.** Groat is young and small. Do not assume that mining is spread out. This also makes the first point more serious. You can count it yourself from the rewards in a chain file.
- **No outside audit.** No independent expert has reviewed the design or the code. Do not keep anything in Groat that you cannot afford to lose.
- **Graphics cards have a large lead.** The project measured one gaming card at about 60 times the speed of a six core processor.
- **Blocks are fast.** With 5 seconds between blocks, short forks are normal. A payment with one or two blocks on top can still vanish without any attack.
- **Old time rule.** Until block 500,000 a block may be dated before its parent. The difficulty then reacts slowly, only every 20 blocks.
- **Fresh coins.** Until block 500,000 a reward can be spent at once. If its block is undone, the payments made with it vanish as well.
- **Long splits do not heal.** After a split of more than about a day, nodes can stay on different chains until someone repairs it by hand.
- **Checkpoints need trust.** They come from the people who publish the releases.
- **Signatures are not covered by the block id.** Two copies of a block can carry different valid signatures. Balances are not affected.
- **Everything is public.** All payments, balances and memos can be read by anyone, for ever. Network traffic is not encrypted.
- **Times end in 2106.** The time field has 32 bits.

## 23. Reporting a problem

For an ordinary mistake, in the code or in this document, open an issue on the project page. Say what you did, what you expected and what happened. If a checker disagrees with a node, include the height, the block id and the line from the file.

If the problem could harm users, for example by letting someone steal coins, forge a payment or stop nodes, contact the owner privately first. Do not describe it in public until there has been time to fix it. Never send anyone your recovery phrase or your wallet file.

## 24. Appendix: a complete two block chain file

These are the two lines of a valid `blocks.jsonl`. Each ends with one newline. The file has 8,202 bytes, and its SHA-256 is `4894e794a2dc6b6970ad1e4733f9e9eca2adcb1e58fdb2ced168f0c788a13d37`. The results are in section 21.8.

```
{"height":1,"hash":"615992f2ac50e3bc9f7b6c7213e82021b1c69db82aa2327d9276ccb75039c486","header":{"version":2,"prevHash":"d1ea627af58a0b3f5fd3a60de1f1d9be59532978d76b421bd4a59de0e8e92322","merkleRoot":"53fd7ea509d8ccd33e0116c1b81e3c148a955c35297703dc858af41d2513d556","time":1797774194,"bits":521142271,"nonce":4820},"txs":[{"from":"coinbase","to":"groatb8b62131bfbe84433efb2273d7f5b87f7a22854a2cfd366fc2aead86d837c52dcf95fbe8","amount":50000000,"fee":0,"nonce":1,"memo":"test vector","sig":""}]}
{"height":2,"hash":"fdbb305d55d5ab905194520cd6a3982a70bce575481dbadf3522127475d0399c","header":{"version":2,"prevHash":"615992f2ac50e3bc9f7b6c7213e82021b1c69db82aa2327d9276ccb75039c486","merkleRoot":"69b5f399dcf6f19ed044651871b747f841858faf74f2a986a406de6d26ea2e5d","time":1797774199,"bits":521142271,"nonce":2483},"txs":[{"from":"coinbase","to":"groat1effd0a04d431532166e99371ef150992b40de1211d34b8fe2c0719e60ca83ca4982e906","amount":50001000,"fee":0,"nonce":2,"memo":"","sig":""},{"from":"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","to":"groat1effd0a04d431532166e99371ef150992b40de1211d34b8fe2c0719e60ca83ca4982e906","amount":12345678,"fee":1000,"nonce":0,"memo":"hello \"Groat\"\né 🦊","sig":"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"}]}
```
