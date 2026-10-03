import { Prisma, PrismaClient } from '@prisma/client';
import { SecretStore } from '../src/platform/security/secretStore';

/** Pre-deployment migration; Vault is used only by this one-off compatibility tool. */
export async function migrateVaultSecrets(db: PrismaClient, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): Promise<number> {
  const key = env.SECRET_ENCRYPTION_KEY;
  if (!key || key.length < 16) throw new Error('The existing SECRET_ENCRYPTION_KEY is required.');
  const local = new SecretStore({ SECRET_ENCRYPTION_KEY: key });
  return db.$transaction(async (tx) => {
    // Exclude concurrent credential edits until all replacements are validated.
    await tx.$executeRaw(Prisma.sql`LOCK TABLE "BotSetting" IN SHARE ROW EXCLUSIVE MODE`);
    const settings = await tx.botSetting.findMany();
    const replacements: Array<{ key: string; value: Prisma.InputJsonObject }> = [];
    for (const setting of settings) {
      const value = setting.valueJson;
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const ref = value.encryptedSecretRef;
      if (typeof ref !== 'string') continue;
      if (ref.startsWith('local:')) { local.decryptSecret(ref); continue; }
      if (!ref.startsWith('vault:v1:')) throw new Error(`Unsupported secret format in setting ${setting.key}.`);
      if (!env.VAULT_ADDR || !env.VAULT_TOKEN) throw new Error('Vault credentials are required to migrate existing Vault-backed settings.');
      const [, , encodedKey, ...parts] = ref.split(':');
      const url = new URL(`/v1/transit/decrypt/${encodeURIComponent(decodeURIComponent(encodedKey!))}`, env.VAULT_ADDR);
      const response = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-vault-token': env.VAULT_TOKEN },
        body: JSON.stringify({ ciphertext: parts.join(':') }), signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`Vault migration failed with HTTP ${response.status}.`);
      const body = await response.json() as { data?: { plaintext?: string } };
      if (typeof body.data?.plaintext !== 'string') throw new Error('Vault returned no plaintext.');
      const plaintext = Buffer.from(body.data.plaintext, 'base64').toString('utf8');
      const encryptedSecretRef = local.encryptSecret(plaintext);
      if (local.decryptSecret(encryptedSecretRef) !== plaintext) throw new Error('Local encryption verification failed.');
      replacements.push({ key: setting.key, value: { ...value, encryptedSecretRef } as Prisma.InputJsonObject });
    }
    for (const replacement of replacements) await tx.botSetting.update({ where: { key: replacement.key }, data: { valueJson: replacement.value } });
    return replacements.length;
  }, { timeout: 120_000 });
}

if (process.argv[1]?.match(/migrate-vault-secrets\.(ts|js)$/)) {
  const db = new PrismaClient();
  void migrateVaultSecrets(db, process.env).then((count) => console.log(`Verified local credentials; migrated ${count} Vault-backed settings.`))
    .catch((error: unknown) => { console.error(error instanceof Error ? error.message : 'Credential migration failed.'); process.exitCode = 1; })
    .finally(() => db.$disconnect());
}
