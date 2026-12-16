import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import {
  PrismaTopomareMfaWhatsappReceiptStore,
  TopomareMfaWhatsappReplayConflictError,
  TopomareMfaWhatsappFingerprintNamespaceError,
  TopomareMfaWhatsappRateLimitError
} from '../src/platform/integrations/topomareMfaWhatsapp/receiptStore';

const NAMESPACE = 'wabp-topomare-mfa-hmac-v1';
const KEY_ID = 'a'.repeat(64);
const NOW = new Date('2026-08-21T12:00:00.000Z');

describe('Prisma Topomare MFA WhatsApp receipt lifecycle', () => {
  it('serializes concurrent claims into one admission and one in-progress replay', async () => {
    const db = transactionalPrisma();
    const store = new PrismaTopomareMfaWhatsappReceiptStore(db.client, () => NOW);

    const claims = await Promise.all([store.claim(claimInput()), store.claim(claimInput())]);

    expect(claims.map((claim) => claim.status).sort()).toEqual(['CLAIMED', 'IN_PROGRESS']);
    expect(db.state.receipts).toHaveLength(1);
    expect(db.state.rates).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'ACCOUNT', count: 1 }),
      expect.objectContaining({ dimension: 'RECIPIENT', count: 1 })
    ]));
  });

  it('does not re-admit a claimed challenge on standby or account replacement', async () => {
    const db = transactionalPrisma();
    const store = new PrismaTopomareMfaWhatsappReceiptStore(db.client, () => NOW);
    await store.claim(claimInput());
    const standby = { ...claimInput(), whatsAppAccountId: 'standby' };
    await expect(store.claim(standby)).resolves.toEqual({ status: 'IN_PROGRESS' });
    await expect(store.claim({ ...standby, payloadHmac: '9'.repeat(64) }))
      .rejects.toThrow(TopomareMfaWhatsappReplayConflictError);
    expect(db.state.receipts).toHaveLength(1);
    expect(db.state.rates).toHaveLength(2);
  });

  it('rolls back receipt and both rate dimensions when atomic admission exceeds a limit', async () => {
    const db = transactionalPrisma();
    const store = new PrismaTopomareMfaWhatsappReceiptStore(db.client, () => NOW);
    await expect(store.claim(claimInput({ recipientLimit: 1, accountLimit: 1 })))
      .resolves.toMatchObject({ status: 'CLAIMED' });

    await expect(store.claim(claimInput({
      challengeHmac: '2'.repeat(64),
      payloadHmac: '3'.repeat(64),
      recipientLimit: 1,
      accountLimit: 1
    }))).rejects.toBeInstanceOf(TopomareMfaWhatsappRateLimitError);

    expect(db.state.receipts).toHaveLength(1);
    expect(db.state.rates).toHaveLength(2);
    expect(db.state.rates.every((rate) => rate.count === 1)).toBe(true);
  });

  it('makes an expired processing claim terminal ambiguous without a takeover send', async () => {
    const db = transactionalPrisma();
    let now = NOW;
    const store = new PrismaTopomareMfaWhatsappReceiptStore(db.client, () => now);
    await store.claim(claimInput());
    now = new Date(NOW.getTime() + 16_000);

    await expect(store.claim(claimInput())).resolves.toEqual({
      status: 'AMBIGUOUS',
      failureCode: 'claim_expired'
    });
    expect(db.state.receipts[0]).toMatchObject({
      state: 'AMBIGUOUS',
      claimToken: null,
      claimExpiresAt: null,
      failureCode: 'claim_expired'
    });
  });

  it('uses claim-token compare-and-set and never exposes a raw provider receipt', async () => {
    const db = transactionalPrisma();
    const store = new PrismaTopomareMfaWhatsappReceiptStore(db.client, () => NOW);
    const claim = await store.claim(claimInput());
    if (claim.status !== 'CLAIMED') throw new Error('expected fresh claim');

    await expect(store.complete(completeInput('wrong-claim-token')))
      .rejects.toThrow(/could not be completed/u);
    await store.fail({
      whatsAppAccountId: 'account-a',
      purpose: 'TOPOMARE_LOGIN_OTP',
      challengeHmac: '1'.repeat(64),
      payloadHmac: '4'.repeat(64),
      claimToken: 'wrong-claim-token',
      state: 'FAILED',
      failureCode: 'wrong_claim'
    });
    expect(db.state.receipts[0]?.state).toBe('PROCESSING');

    await store.complete(completeInput(claim.claimToken));
    await expect(store.claim(claimInput())).resolves.toEqual({ status: 'SENT' });
    expect(db.state.receipts[0]).toMatchObject({
      providerReceiptHmac: '5'.repeat(64),
      providerAcceptedAt: NOW,
      state: 'SENT'
    });
    expect(JSON.stringify(db.state)).not.toContain('remote-chat-jid');
  });

  it('fails startup and admission after same-path fingerprint-key replacement', async () => {
    const db = transactionalPrisma();
    const store = new PrismaTopomareMfaWhatsappReceiptStore(db.client, () => NOW);
    await store.claim(claimInput());
    const replacement = { fingerprintKeyNamespace: NAMESPACE, fingerprintKeyId: 'f'.repeat(64) };

    await expect(store.assertFingerprintKeyNamespace({
      whatsAppAccountId: 'account-a',
      ...replacement
    })).rejects.toBeInstanceOf(TopomareMfaWhatsappFingerprintNamespaceError);
    await expect(store.claim(claimInput(replacement)))
      .rejects.toBeInstanceOf(TopomareMfaWhatsappFingerprintNamespaceError);
    expect(db.state.receipts).toHaveLength(1);
    expect(db.state.rates).toHaveLength(2);
  });
});

describe('Topomare MFA WhatsApp append-only migration constraints', () => {
  it('pins privacy, lifecycle, uniqueness, rate, namespace, and evidence-retention invariants', () => {
    const sql = readFileSync(resolve(
      'prisma/migrations/20260821010000_topomare_mfa_whatsapp_delivery/migration.sql'
    ), 'utf8');

    expect(sql).toContain(`CHECK ("fingerprintKeyNamespace" = '${NAMESPACE}')`);
    expect(sql.match(/fingerprint_key_id_check/gu)).toHaveLength(2);
    expect(sql).toContain("CHECK (\"state\" IN ('PROCESSING', 'SENT', 'FAILED', 'AMBIGUOUS'))");
    expect(sql).toContain('"state" = \'PROCESSING\'');
    expect(sql).toContain('"state" = \'SENT\'');
    expect(sql).toContain('"providerReceiptHmac" IS NOT NULL');
    expect(sql).toContain('CHECK ("count" > 0)');
    expect(sql).toContain('TopomareMfaReceipt_account_purpose_challenge_key');
    expect(sql).toContain('TopomareMfaRate_account_dimension_window_key');
    expect(sql.match(/ON DELETE RESTRICT ON UPDATE CASCADE/gu)).toHaveLength(2);
    expect(sql).not.toMatch(/"(?:recipient|code|message|providerMessageId|bearerToken)"/iu);
    expect(sql).toContain('"providerReceiptHmac"');

    const recoverySql = readFileSync(resolve(
      'prisma/migrations/20260827010000_topomare_mfa_password_recovery_purpose/migration.sql'
    ), 'utf8');
    expect(recoverySql).toContain('DROP CONSTRAINT "TopomareMfaWhatsappReceipt_purpose_check"');
    expect(recoverySql).toContain("'TOPOMARE_LOGIN_OTP'");
    expect(recoverySql).toContain("'TOPOMARE_PASSWORD_RECOVERY_OTP'");
  });
});

function claimInput(overrides: Partial<ReturnType<typeof claimInputBase>> = {}) {
  return { ...claimInputBase(), ...overrides };
}

function claimInputBase() {
  return {
    whatsAppAccountId: 'account-a',
    purpose: 'TOPOMARE_LOGIN_OTP' as const,
    fingerprintKeyNamespace: NAMESPACE,
    fingerprintKeyId: KEY_ID,
    challengeHmac: '1'.repeat(64),
    recipientHmac: '2'.repeat(64),
    payloadHmac: '4'.repeat(64),
    accountRateHmac: '3'.repeat(64),
    recipientLimit: 5,
    accountLimit: 60,
    rateWindowMs: 600_000
  };
}

function completeInput(claimToken: string) {
  return {
    whatsAppAccountId: 'account-a',
    purpose: 'TOPOMARE_LOGIN_OTP' as const,
    challengeHmac: '1'.repeat(64),
    payloadHmac: '4'.repeat(64),
    claimToken,
    providerReceiptHmac: '5'.repeat(64),
    providerAcceptedAt: NOW
  };
}

interface ReceiptRow {
  id: string;
  whatsAppAccountId: string;
  purpose: string;
  fingerprintKeyNamespace: string;
  fingerprintKeyId: string;
  challengeHmac: string;
  recipientHmac: string;
  payloadHmac: string;
  state: string;
  claimToken: string | null;
  claimExpiresAt: Date | null;
  providerReceiptHmac: string | null;
  providerAcceptedAt: Date | null;
  failureCode: string | null;
  sentAt: Date | null;
}

interface RateRow {
  id: string;
  whatsAppAccountId: string;
  dimension: string;
  fingerprintKeyNamespace: string;
  fingerprintKeyId: string;
  dimensionHmac: string;
  windowStartedAt: Date;
  windowExpiresAt: Date;
  count: number;
}

function transactionalPrisma() {
  const state = { receipts: [] as ReceiptRow[], rates: [] as RateRow[] };
  let serial = Promise.resolve();
  const delegates = (target: typeof state) => ({
    topomareMfaWhatsappReceipt: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => (
        target.receipts.find((row) => namespaceMismatch(row, where)) ?? null
      ),
      findUnique: async ({ where }: { where: { fingerprintKeyNamespace_purpose_challengeHmac: {
        fingerprintKeyNamespace: string; purpose: string; challengeHmac: string;
      } } }) => {
        const key = where.fingerprintKeyNamespace_purpose_challengeHmac;
        return target.receipts.find((row) => row.fingerprintKeyNamespace === key.fingerprintKeyNamespace
          && row.purpose === key.purpose && row.challengeHmac === key.challengeHmac) ?? null;
      },
      create: async ({ data }: { data: Omit<ReceiptRow, 'id' | 'providerReceiptHmac' | 'providerAcceptedAt' | 'failureCode' | 'sentAt'> }) => {
        if (target.receipts.some((row) => row.fingerprintKeyNamespace === data.fingerprintKeyNamespace
          && row.purpose === data.purpose && row.challengeHmac === data.challengeHmac)) {
          throw new Error('simulated unique receipt violation');
        }
        const row: ReceiptRow = {
          ...data,
          id: `receipt-${target.receipts.length + 1}`,
          providerReceiptHmac: null,
          providerAcceptedAt: null,
          failureCode: null,
          sentAt: null
        };
        target.receipts.push(row);
        return row;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const rows = target.receipts.filter((row) => receiptMatches(row, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      }
    },
    topomareMfaWhatsappRateWindow: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => (
        target.rates.find((row) => namespaceMismatch(row, where)) ?? null
      ),
      upsert: async ({ where, create, update }: {
        where: { whatsAppAccountId_dimension_dimensionHmac_windowStartedAt: {
          whatsAppAccountId: string; dimension: string; dimensionHmac: string; windowStartedAt: Date;
        } };
        create: Omit<RateRow, 'id'>;
        update: { count: { increment: number } };
      }) => {
        const key = where.whatsAppAccountId_dimension_dimensionHmac_windowStartedAt;
        const existing = target.rates.find((row) => row.whatsAppAccountId === key.whatsAppAccountId
          && row.dimension === key.dimension && row.dimensionHmac === key.dimensionHmac
          && row.windowStartedAt.getTime() === key.windowStartedAt.getTime());
        if (existing) {
          existing.count += update.count.increment;
          return existing;
        }
        const row = { ...create, id: `rate-${target.rates.length + 1}` };
        target.rates.push(row);
        return row;
      },
      deleteMany: async ({ where }: { where: { whatsAppAccountId: string; windowExpiresAt: { lte: Date } } }) => {
        const retained = target.rates.filter((row) => row.whatsAppAccountId !== where.whatsAppAccountId
          || row.windowExpiresAt.getTime() > where.windowExpiresAt.lte.getTime());
        const count = target.rates.length - retained.length;
        target.rates.splice(0, target.rates.length, ...retained);
        return { count };
      }
    }
  });
  const direct = delegates(state);
  const client = {
    ...direct,
    $transaction: async <T>(callback: (tx: ReturnType<typeof delegates>) => Promise<T>) => {
      let release!: () => void;
      const previous = serial;
      serial = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      const working = structuredClone(state);
      try {
        const result = await callback(delegates(working));
        state.receipts.splice(0, state.receipts.length, ...working.receipts);
        state.rates.splice(0, state.rates.length, ...working.rates);
        return result;
      } finally {
        release();
      }
    }
  };
  return { state, client: client as unknown as PrismaClient };
}

function namespaceMismatch(
  row: { whatsAppAccountId: string; fingerprintKeyNamespace: string; fingerprintKeyId: string },
  where: Record<string, unknown>
): boolean {
  const not = where.NOT as { fingerprintKeyNamespace: string; fingerprintKeyId: string };
  return (where.OR as Record<string, unknown>[]).some(part => row.whatsAppAccountId === part.whatsAppAccountId || row.fingerprintKeyNamespace === part.fingerprintKeyNamespace)
    && (row.fingerprintKeyNamespace !== not.fingerprintKeyNamespace
      || row.fingerprintKeyId !== not.fingerprintKeyId);
}

function receiptMatches(row: ReceiptRow, where: Record<string, unknown>): boolean {
  if (typeof where.id === 'string' && row.id !== where.id) return false;
  for (const name of [
    'whatsAppAccountId', 'purpose', 'challengeHmac', 'payloadHmac', 'state', 'claimToken'
  ] as const) {
    if (typeof where[name] === 'string' && row[name] !== where[name]) return false;
  }
  const claimExpiresAt = where.claimExpiresAt as { lte?: Date } | undefined;
  return !claimExpiresAt?.lte
    || Boolean(row.claimExpiresAt && row.claimExpiresAt.getTime() <= claimExpiresAt.lte.getTime());
}
