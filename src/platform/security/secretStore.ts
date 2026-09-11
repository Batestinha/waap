import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { AppConfig } from '../config/runtimeConfig';

export class SecretStore {
  private readonly key: Buffer;

  constructor(config: Pick<AppConfig, 'SECRET_ENCRYPTION_KEY'>) {
    this.key = normalizeKey(config.SECRET_ENCRYPTION_KEY);
  }

  encryptSecret(plainText: string): string {
    return this.encryptLocal(plainText);
  }

  decryptSecret(ref: string): string {
    if (!ref.startsWith('local:')) {
      throw new Error('Use decryptSecretAsync for non-local secret references.');
    }
    return this.decryptLocal(ref);
  }

  async encryptSecretAsync(plainText: string): Promise<string> {
    return this.encryptLocal(plainText);
  }

  async decryptSecretAsync(ref: string): Promise<string> {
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
