# Changelog

## 1.6.1

First published release of the 1.6 line (Seal). Same content as the unpublished 1.6.0, which was never released.

**Seal:** proof that a file or a message already existed by a date, without showing it. No consensus rules change: a seal is an ordinary small payment with a fingerprint in its memo.

### New
- **Seal tab:** make, list and check seals. The browser works out the file's SHA-256, so the file never leaves the device. The fingerprint is mixed with a random secret before it goes into the chain.
- **Check without Groat:** a public node serves `/check`. The file stays on the visitor's device.
- **Password lock:** if the wallet has a password, `seals.json` is locked with it (AES-256-GCM) and stays hidden until the wallet is unlocked.

### Upgrade from 1.5.1
- Wallet, coins, chain and password carry on. Unzip 1.6.1 into a new folder and start it, as with earlier updates.
- 1.5.1 has no Seal tab and no `seals.json`. Keep **Save proof** files: the 24 words cannot rebuild seal codes.
- If a plain `seals.json` is already in Groat Data (from a test build) and the wallet has a password, 1.6.1 encrypts that list when the wallet is unlocked, and does not leave a plain backup beside it. A locked wallet does not rewrite the file.
- Going back to 1.5.1 leaves `seals.json` in Groat Data. 1.5.1 ignores it. Seals stay on the chain as ordinary payments; 1.5.1 cannot list or check them. A password-locked `seals.json` stays locked.
- `/check` needs Groat 1.6.1 on that public node. Filling a public node still needs 1.5.1 or newer on the PC.

### Also
- Copy buttons work on phones that reach the dashboard over plain http.
- The header wraps earlier, so it no longer overflows on laptop screens.
- Friend packages and downloads still include `PROTOCOL.md`.

## 1.6.0

Unpublished. Never released. Same Seal work as 1.6.1.


**Seal:** proof that a file or a message already existed by a date, without showing it. No consensus rules change: a seal is an ordinary small payment with a fingerprint in its memo.

### New
- **Seal tab:** make, list and check seals. The browser works out the file's SHA-256, so the file never leaves the device. The fingerprint is mixed with a random secret before it goes into the chain.
- **Check without Groat:** a public node serves `/check`. The file stays on the visitor's device.
- **Password lock:** if the wallet has a password, `seals.json` is locked with it (AES-256-GCM) and stays hidden until the wallet is unlocked.

### Upgrade from 1.5.1
- Wallet, coins, chain and password carry on. Unzip 1.6.0 into a new folder and start it, as with earlier updates.
- 1.5.1 has no Seal tab and no `seals.json`. Keep **Save proof** files: the 24 words cannot rebuild seal codes.
- If a plain `seals.json` is already in Groat Data (from a test build) and the wallet has a password, 1.6.0 encrypts that list when the wallet is unlocked, and does not leave a plain backup beside it. A locked wallet does not rewrite the file.
- Going back to 1.5.1 leaves `seals.json` in Groat Data. 1.5.1 ignores it. Seals stay on the chain as ordinary payments; 1.5.1 cannot list or check them. A password-locked `seals.json` stays locked.
- `/check` needs Groat 1.6.0 on that public node. Filling a public node still needs 1.5.1 or newer on the PC.

### Also
- Copy buttons work on phones that reach the dashboard over plain http.
- The header wraps earlier, so it no longer overflows on laptop screens.
- Friend packages and downloads still include `PROTOCOL.md`.
