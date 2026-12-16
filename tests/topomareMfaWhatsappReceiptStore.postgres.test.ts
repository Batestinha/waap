import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PrismaTopomareMfaWhatsappReceiptStore,
  TopomareMfaWhatsappFingerprintNamespaceError,
  TopomareMfaWhatsappRateLimitError
} from '../src/platform/integrations/topomareMfaWhatsapp/receiptStore';

const databaseUrl = process.env.WABP_MFA_POSTGRES_TEST_DATABASE_URL?.trim() ?? '';
const describePostgres = databaseUrl ? describe : describe.skip;
const NAMESPACE = 'wabp-topomare-mfa-hmac-v1';
const KEY_ID = 'a'.repeat(64);
const NOW = new Date('2026-08-21T12:00:00.000Z');

describePostgres('Topomare MFA WhatsApp real PostgreSQL receipt integration', () => {
  const schema = `wabp_mfa_${randomUUID().replaceAll('-', '')}`;
  let admin!: PrismaClient;
  let db!: PrismaClient;

  beforeAll(async () => {
    admin = new PrismaClient({ datasourceUrl: databaseUrl });
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const scopedUrl = new URL(databaseUrl);
    scopedUrl.searchParams.set('schema', schema);
    db = new PrismaClient({ datasourceUrl: scopedUrl.toString() });
    await db.$executeRawUnsafe('CREATE TABLE "WhatsAppAccount" ("id" TEXT NOT NULL PRIMARY KEY)');
    const migration = readFileSync(resolve(
      'prisma/migrations/20260821010000_topomare_mfa_whatsapp_delivery/migration.sql'
    ), 'utf8');
    const statements = migration.split(/;\s*(?:\n|$)/u)
      .map((value) => value.trim())
      .filter(Boolean);
    for (let replay = 0; replay < 2; replay += 1) {
      for (const statement of statements) {
        await db.$executeRawUnsafe(statement);
      }
    }
    const replay = readFileSync(resolve('prisma/migrations/20261216010000_sensitive_delivery_replay/migration.sql'), 'utf8');
    await db.$executeRawUnsafe(replay.slice(replay.indexOf('DO $$'), replay.indexOf('CREATE UNIQUE INDEX')));
    await db.$executeRawUnsafe(replay.slice(replay.indexOf('CREATE UNIQUE INDEX'), replay.indexOf('COMMIT;')));
    for (const accountId of ['standby', 'account-race', 'account-rate', 'account-cas', 'account-key']) {
      await db.$executeRaw`INSERT INTO "WhatsAppAccount" ("id") VALUES (${accountId})`;
    }
  });

  afterAll(async () => {
    await db?.$disconnect();
    if (admin) {
      await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.$disconnect();
    }
  });

  it('enforces serializable one-claim admission and rate rollback in PostgreSQL', async () => {
    const store = new PrismaTopomareMfaWhatsappReceiptStore(db, () => NOW);
    const concurrent = await Promise.all([
      store.claim(claimInput('account-race')),
      store.claim(claimInput('standby', { challengeHmac: baseClaimInput('account-race').challengeHmac }))
    ]);
    expect(concurrent.map(({ status }) => status).sort()).toEqual(['CLAIMED', 'IN_PROGRESS']);
    await expect(db.topomareMfaWhatsappReceipt.count({
      where: { whatsAppAccountId: { in: ['account-race', 'standby'] } }
    })).resolves.toBe(1);
    await expect(db.topomareMfaWhatsappRateWindow.count({
      where: { whatsAppAccountId: { in: ['account-race', 'standby'] } }
    })).resolves.toBe(2);

    await store.claim(claimInput('account-rate', { recipientLimit: 1, accountLimit: 1 }));
    await expect(store.claim(claimInput('account-rate', {
      challengeHmac: '6'.repeat(64),
      payloadHmac: '7'.repeat(64),
      recipientLimit: 1,
      accountLimit: 1
    }))).rejects.toBeInstanceOf(TopomareMfaWhatsappRateLimitError);
    await expect(db.topomareMfaWhatsappReceipt.count({
      where: { whatsAppAccountId: 'account-rate' }
    })).resolves.toBe(1);
    const rates = await db.topomareMfaWhatsappRateWindow.findMany({
      where: { whatsAppAccountId: 'account-rate' }
    });
    expect(rates).toHaveLength(2);
    expect(rates.every(({ count }) => count === 1)).toBe(true);
  });

  it('enforces lifecycle constraints, claim-token CAS, and retained key namespace', async () => {
    const store = new PrismaTopomareMfaWhatsappReceiptStore(db, () => NOW);
    const claim = await store.claim(claimInput('account-cas'));
    if (claim.status !== 'CLAIMED') throw new Error('expected fresh PostgreSQL claim');
    await expect(store.complete({
      ...completeInput('account-cas'),
      claimToken: 'wrong-claim'
    })).rejects.toThrow(/could not be completed/u);
    await store.complete({ ...completeInput('account-cas'), claimToken: claim.claimToken });
    await expect(store.claim(claimInput('account-cas'))).resolves.toEqual({ status: 'SENT' });
    await expect(store.claim(claimInput('standby', { challengeHmac: baseClaimInput('account-cas').challengeHmac })))
      .resolves.toEqual({ status: 'SENT' });
    await expect(db.$executeRaw`
      DELETE FROM "WhatsAppAccount" WHERE "id" = ${'account-cas'}
    `).rejects.toThrow();

    await store.claim(claimInput('account-key'));
    await expect(store.assertFingerprintKeyNamespace({
      whatsAppAccountId: 'account-key',
      fingerprintKeyNamespace: NAMESPACE,
      fingerprintKeyId: 'f'.repeat(64)
    })).rejects.toBeInstanceOf(TopomareMfaWhatsappFingerprintNamespaceError);

    await expect(db.$executeRawUnsafe(`
      INSERT INTO "TopomareMfaWhatsappReceipt" (
        "id", "whatsAppAccountId", "purpose", "fingerprintKeyNamespace",
        "fingerprintKeyId", "challengeHmac", "recipientHmac", "payloadHmac",
        "state", "providerAcceptedAt", "sentAt", "updatedAt"
      ) VALUES (
        'invalid-lifecycle', 'account-cas', 'TOPOMARE_LOGIN_OTP',
        '${NAMESPACE}', '${KEY_ID}', '${'8'.repeat(64)}', '${'9'.repeat(64)}',
        '${'0'.repeat(64)}', 'SENT', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP
      )
    `)).rejects.toThrow();
  });
});

function claimInput(accountId: string, overrides: Partial<ReturnType<typeof baseClaimInput>> = {}) {
  return { ...baseClaimInput(accountId), ...overrides };
}

function baseClaimInput(accountId: string) {
  return {
    whatsAppAccountId: accountId,
    purpose: 'TOPOMARE_LOGIN_OTP' as const,
    fingerprintKeyNamespace: NAMESPACE,
    fingerprintKeyId: KEY_ID,
    challengeHmac: createHash('sha256').update(accountId).digest('hex'),
    recipientHmac: '2'.repeat(64),
    payloadHmac: '4'.repeat(64),
    accountRateHmac: '3'.repeat(64),
    recipientLimit: 5,
    accountLimit: 60,
    rateWindowMs: 600_000
  };
}

function completeInput(accountId: string) {
  return {
    whatsAppAccountId: accountId,
    purpose: 'TOPOMARE_LOGIN_OTP' as const,
    challengeHmac: createHash('sha256').update(accountId).digest('hex'),
    payloadHmac: '4'.repeat(64),
    claimToken: '',
    providerReceiptHmac: '5'.repeat(64),
    providerAcceptedAt: NOW
  };
}
