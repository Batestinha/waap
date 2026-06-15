import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { AppConfig } from '../config/runtimeConfig';

export class SecretStore {
  private readonly key: Buffer;

  constructor(config: AppConfig) {
    this.config = config;
    this.key = normalizeKey(config.SECRET_ENCRYPTION_KEY);
  }

  private readonly config: AppConfig;

  encryptSecret(plainText: string): string {
    if (this.config.SECRET_PROVIDER !== 'local') {
      throw new Error('Use encryptSecretAsync when SECRET_PROVIDER is not local.');
    }
    return this.encryptLocal(plainText);
  }

  decryptSecret(ref: string): string {
    if (!ref.startsWith('local:')) {
      throw new Error('Use decryptSecretAsync for non-local secret references.');
    }
    return this.decryptLocal(ref);
  }

  async encryptSecretAsync(plainText: string): Promise<string> {
    if (this.config.SECRET_PROVIDER === 'vault') {
      return this.encryptVault(plainText);
    }
    return this.encryptLocal(plainText);
  }

  async decryptSecretAsync(ref: string): Promise<string> {
    if (ref.startsWith('vault:')) {
      return this.decryptVault(ref);
    }
    return this.decryptLocal(ref);
  }

  private encryptLocal(plainText: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `local:v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
  }

  private decryptLocal(ref: string): string {
    const [provider, version, ivRaw, tagRaw, encryptedRaw] = ref.split(':');
    if (provider !== 'local' || version !== 'v1' || !ivRaw || !tagRaw || !encryptedRaw) {
      throw new Error('Unsupported secret reference format.');
    }
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivRaw, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagRaw, 'base64url'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(encryptedRaw, 'base64url')),
      decipher.final()
    ]);
    return decrypted.toString('utf8');
  }

  private async encryptVault(plainText: string): Promise<string> {
    const response = await this.vaultRequest<{ data?: { ciphertext?: string } }>('encrypt', {
      plaintext: Buffer.from(plainText, 'utf8').toString('base64')
    });
    const ciphertext = response.data?.ciphertext;
    if (!ciphertext) {
      throw new Error('Vault transit encrypt response did not include ciphertext.');
    }
    return `vault:v1:${encodeURIComponent(this.config.VAULT_TRANSIT_KEY)}:${ciphertext}`;
  }

  private async decryptVault(ref: string): Promise<string> {
    const [provider, version, key, ...ciphertextParts] = ref.split(':');
    const ciphertext = ciphertextParts.join(':');
    if (provider !== 'vault' || version !== 'v1' || !key || !ciphertext) {
      throw new Error('Unsupported Vault secret reference format.');
    }
    const response = await this.vaultRequest<{ data?: { plaintext?: string } }>('decrypt', {
      ciphertext
    }, decodeURIComponent(key));
    const plaintext = response.data?.plaintext;
    if (!plaintext) {
      throw new Error('Vault transit decrypt response did not include plaintext.');
    }
    return Buffer.from(plaintext, 'base64').toString('utf8');
  }

  private async vaultRequest<T>(operation: 'encrypt' | 'decrypt', body: unknown, key = this.config.VAULT_TRANSIT_KEY): Promise<T> {
    if (!this.config.VAULT_ADDR || !this.config.VAULT_TOKEN) {
      throw new Error('VAULT_ADDR and VAULT_TOKEN are required when SECRET_PROVIDER=vault.');
    }
    const response = await fetch(`${this.config.VAULT_ADDR.replace(/\/$/, '')}/v1/transit/${operation}/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-vault-token': this.config.VAULT_TOKEN
      },
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      throw new Error(`Vault transit ${operation} failed with HTTP ${response.status}.`);
    }
    return response.json() as Promise<T>;
  }
}

function normalizeKey(raw: string): Buffer {
  if (/^[a-f0-9]{64}$/i.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  try {
    const decoded = Buffer.from(raw, 'base64');
    if (decoded.length === 32) {
      return decoded;
    }
  } catch {
    // Fall through to a deterministic development key derivation.
  }
  return createHash('sha256').update(raw).digest();
}
