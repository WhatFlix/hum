import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
    if (existsSync(file)) this.keys = JSON.parse(readFileSync(file, 'utf8')).keys ?? [];
  }

  private save() {
    writeFileSync(this.file, JSON.stringify({ keys: this.keys }, null, 2), { mode: 0o600 });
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
