import { describe, expect, it, vi } from 'vitest';
import { SecretStore } from '../src/platform/security/secretStore';
const config = { SECRET_ENCRYPTION_KEY: 'test-secret-key-material' };
describe('local secret storage', () => {
  it('retains the existing local format and async API', async () => {
    const store = new SecretStore(config);
    const ref = await store.encryptSecretAsync('secret-value');
    expect(ref).toMatch(/^local:v1:/);
    await expect(new SecretStore(config).decryptSecretAsync(ref)).resolves.toBe('secret-value');
  });
  it('rejects retired Vault references without making a network request', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    await expect(new SecretStore(config).decryptSecretAsync('vault:v1:key:ciphertext')).rejects.toThrow('Unsupported secret reference');
    expect(network).not.toHaveBeenCalled(); network.mockRestore();
  });
  it('rejects credentials encrypted with a different deployment key', () => {
    const ref = new SecretStore(config).encryptSecret('secret');
    expect(() => new SecretStore({ SECRET_ENCRYPTION_KEY: 'different-key-material' }).decryptSecret(ref)).toThrow();
  });
});
