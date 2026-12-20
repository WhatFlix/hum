import { existsSync, readFileSync, renameSync } from 'node:fs';
import { cleanText, readJsonSafe, writeFileAtomic } from './safefile.ts';
import { addressFromPublicKey, generateKeyPair, type KeyPair } from './crypto.ts';

export interface WalletKey extends KeyPair {
  label: string;
  address: string;
  created: string;
}

/**
 * The node's built-in wallet (ML-DSA-65 post-quantum keys). Private keys are stored UNENCRYPTED in
 * data/wallet.json — back that file up, and anyone who copies it can spend your coins.
 */
export class Wallet {
  keys: WalletKey[] = [];
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    const copies = [file, `${file}.bak`, `${file}.tmp`];
    if (!copies.some((f) => existsSync(f))) return; // first start: no wallet yet
    if (!existsSync(file) && !existsSync(`${file}.bak`) && readJsonSafe<any>(`${file}.tmp`, null).value?.keys === undefined) {
      // Only an unfinished first save exists (power cut while the wallet was first created). Its keys
      // were never shown or used, so set it aside and make a new wallet.
      renameSync(`${file}.tmp`, `${file}.tmp.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      return;
    }
    const { value, restored } = readJsonSafe<{ keys?: WalletKey[] } | null>(file, null);
    if (!value || !Array.isArray(value.keys)) {
      // Never carry on with an empty wallet here: a new one would be saved over the damaged file.
      throw new Error(`${file} is damaged and its backup could not be read either. Nothing was changed; restore it from your own backup copy.`);
    }
    this.keys = value.keys;
    if (restored) {
      console.log(`Wallet file was damaged (probably a power cut); restored ${this.keys.length} keys from ${restored}`);
      this.save();
    } else if (!existsSync(`${file}.bak`) || cleanText(readFileSync(`${file}.bak`, 'utf8')) !== cleanText(readFileSync(file, 'utf8'))) {
      this.save(); // refresh the backup copy
    }
  }

  /** Saves power-cut safely, keeping the previous version as wallet.json.bak. */
  private save() {
    writeFileAtomic(this.file, JSON.stringify({ keys: this.keys }, null, 2), { mode: 0o600 });
    // The backup should hold the current keys too, not just the previous version.
    writeFileAtomic(`${this.file}.bak`, JSON.stringify({ keys: this.keys }, null, 2), { mode: 0o600 });
  }

  create(label: string): WalletKey {
    const kp = generateKeyPair();
    const key: WalletKey = {
      label: label.slice(0, 40) || `Address ${this.keys.length + 1}`,
      address: addressFromPublicKey(kp.publicKey),
      created: new Date().toISOString(),
      ...kp,
    };
    this.keys.push(key);
    this.save();
    return key;
  }

  get(address: string): WalletKey | undefined {
    return this.keys.find((k) => k.address === address);
  }
}
