import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaTopomareProviderSignInNoticeReceiptStore } from '../src/platform/integrations/topomareProviderSignInNotice/receiptStore';

const databaseUrl = process.env.WABP_REGISTRATION_POSTGRES_TEST_DATABASE_URL?.trim();
const integration = databaseUrl ? describe : describe.skip;
const SHA = (char: string) => char.repeat(64);

integration('Topomare provider sign-in notice receipts with real PostgreSQL', () => {
  const schema = `provider_sign_in_test_${randomUUID().replaceAll('-', '')}`;
  let admin: PrismaClient;
  let db: PrismaClient;
  let now = new Date('2026-11-01T12:00:00.000Z');
  let store: PrismaTopomareProviderSignInNoticeReceiptStore;

  beforeAll(async () => {
    admin = new PrismaClient({ datasourceUrl: databaseUrl! });
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', schema);
    db = new PrismaClient({ datasourceUrl: url.toString() });
    const migration = readFileSync(
      'prisma/migrations/20261101180000_topomare_provider_sign_in_notice_receipts/migration.sql', 'utf8'
    );
    for (const statement of migration.split(';').map((part) => part.trim()).filter(Boolean)) {
      await db.$executeRawUnsafe(statement);
    }
    store = new PrismaTopomareProviderSignInNoticeReceiptStore(db, () => now);
  });

  afterAll(async () => {
    await db?.$disconnect();
    await admin?.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.$disconnect();
  });

  const claimInput = (idempotencyKey: string, request = SHA('a'), recipient = SHA('b')) => ({
    idempotencyKey, requestSha256: request, recipientSha256: recipient, recipientLimit: 6, rateWindowMs: 86_400_000
  });

  it('claims, completes, replays, conflicts, releases and rate-limits atomically', async () => {
    const first = await store.claim(claimInput('k-0'));
    expect(first.status).toBe('CLAIMED');
    expect(await store.claim(claimInput('k-0'))).toEqual({ status: 'IN_PROGRESS' });
    await store.complete({ idempotencyKey: 'k-0', claimToken: (first as { claimToken: string }).claimToken, providerMessageId: 'm' });
    expect(await store.claim(claimInput('k-0'))).toEqual({ status: 'SENT' });
    expect(await store.claim(claimInput('k-0', SHA('c')))).toEqual({ status: 'CONFLICT' });

    const released = await store.claim(claimInput('k-r'));
    await store.release({ idempotencyKey: 'k-r', claimToken: (released as { claimToken: string }).claimToken });
    expect((await store.claim(claimInput('k-r'))).status).toBe('CLAIMED');

    const results = await Promise.all(Array.from({ length: 8 }, (_v, index) => store.claim(claimInput(`k-c${index}`))));
    // k-0 and k-r already hold two of the six slots.
    expect(results.filter((result) => result.status === 'CLAIMED')).toHaveLength(4);
    expect(results.filter((result) => result.status === 'RATE_LIMITED')).toHaveLength(4);
    expect((await store.claim(claimInput('k-other', SHA('a'), SHA('d')))).status).toBe('CLAIMED');

    now = new Date(now.getTime() + 86_400_001);
    expect((await store.claim(claimInput('k-next'))).status).toBe('CLAIMED');
  });

  it('re-claims an expired processing lease for the same request', async () => {
    const first = await store.claim(claimInput('k-lease', SHA('e'), SHA('f')));
    now = new Date(now.getTime() + 31_000);
    const second = await store.claim(claimInput('k-lease', SHA('e'), SHA('f')));
    expect(second.status).toBe('CLAIMED');
    expect(second).not.toEqual(first);
  });
});
