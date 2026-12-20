import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PiwigoGalleryCallbackTokenVerifier } from '../src/platform/integrations/piwigoGalleryCallback/tokenVerifier';
import { TopomareRegistrationLinkService } from '../src/platform/integrations/topomareRegistrationLink/service';

const databaseUrl = process.env.WABP_REGISTRATION_POSTGRES_TEST_DATABASE_URL?.trim();
const integration = databaseUrl ? describe : describe.skip;
const ISSUER = 'https://auth.topomare.example/realms/topomare';
const CLIENT_ID = 'topomare-registration-provisioner';
const principal = {
  issuer: ISSUER,
  audience: 'topomare-api',
  clientId: CLIENT_ID,
  subject: 'service-account-subject',
  tokenId: 'test-token'
};

integration('Topomare registration links with real PostgreSQL transactions', () => {
  const schema = `registration_link_test_${randomUUID().replaceAll('-', '')}`;
  let admin: PrismaClient;
  let db: PrismaClient;
  let service: TopomareRegistrationLinkService;

  beforeAll(async () => {
    admin = new PrismaClient({ datasourceUrl: databaseUrl! });
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', schema);
    db = new PrismaClient({ datasourceUrl: url.toString() });
    // Use the actual table definitions without unrelated baseline foreign keys.
    const baseline = readFileSync('tests/fixtures/unit-schema/20260721000000_account_runtime_baseline/migration.sql', 'utf8');
    for (const table of ['WaIdentity', 'AuditLog']) {
      const statement = baseline.match(new RegExp(`CREATE TABLE "${table}" \\([\\s\\S]*?\\n\\);`, 'u'))?.[0];
      if (!statement) throw new Error(`Missing baseline table: ${table}`);
      await db.$executeRawUnsafe(statement);
    }
    const linkMigration = readFileSync('prisma/upgrades/20260816022706_add_federated_subject_links/migration.sql', 'utf8');
    for (const statement of linkMigration.split(';').map((part) => part.trim()).filter(Boolean)) {
      if (!statement.includes('ALTER INDEX')) await db.$executeRawUnsafe(statement);
    }
    await db.$executeRawUnsafe('ALTER TABLE "FederatedSubjectLink" ADD COLUMN "topomareUserId" UUID, ADD COLUMN "accountId" TEXT');
    await db.$executeRawUnsafe(readFileSync('prisma/upgrades/20260827020000_topomare_registration_link_receipts/migration.sql', 'utf8'));
    service = new TopomareRegistrationLinkService({
      config: { issuer: ISSUER, audience: 'topomare-api', clientId: CLIENT_ID, providerNamespace: 'wabp-test' },
      tokenVerifier: new PiwigoGalleryCallbackTokenVerifier({ issuer: ISSUER, audience: 'topomare-api', clientId: CLIENT_ID }),
      db
    });
  });

  afterAll(async () => {
    await db?.$disconnect();
    if (admin) {
      await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.$disconnect();
    }
  });

  async function request() {
    const identityId = randomUUID();
    await db.waIdentity.create({ data: { id: identityId, wid: `${identityId}@lid` } });
    return {
      schemaVersion: 1 as const,
      idempotencyKey: `registration:${randomUUID()}:wabp-link`,
      providerNamespace: 'wabp-test',
      wabpIdentityId: identityId,
      topomareUserId: randomUUID(),
      keycloakIssuer: ISSUER,
      keycloakSubject: randomUUID()
    };
  }

  it('acquires its transaction lock and commits the explicit link, audit, and receipt', async () => {
    const input = await request();
    await service.process(input, input.idempotencyKey, principal);

    expect(await db.federatedSubjectLink.findUnique({
      where: { issuer_identityId: { issuer: ISSUER, identityId: input.wabpIdentityId } }
    })).toMatchObject({
      issuer: ISSUER,
      identityId: input.wabpIdentityId,
      subject: input.keycloakSubject,
      topomareUserId: input.topomareUserId,
      revokedAt: null,
      verifiedAt: expect.any(Date)
    });
    expect(await db.topomareRegistrationLinkReceipt.findUnique({ where: { idempotencyKey: input.idempotencyKey } }))
      .toMatchObject({ requestSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(await db.auditLog.findMany({ where: { targetJson: { path: ['identityId'], equals: input.wabpIdentityId } } }))
      .toMatchObject([{ action: 'identity.federated_subject.provision' }]);
  });

  it('serializes concurrent identical requests and rejects divergent receipt reuse', async () => {
    const input = await request();
    await Promise.all([
      service.process(input, input.idempotencyKey, principal),
      service.process(input, input.idempotencyKey, principal)
    ]);
    expect(await db.federatedSubjectLink.count({ where: { identityId: input.wabpIdentityId } })).toBe(1);
    expect(await db.topomareRegistrationLinkReceipt.count({ where: { idempotencyKey: input.idempotencyKey } })).toBe(1);
    expect(await db.auditLog.count({ where: { targetJson: { path: ['identityId'], equals: input.wabpIdentityId } } })).toBe(1);
    await expect(service.process({ ...input, keycloakSubject: randomUUID() }, input.idempotencyKey, principal))
      .rejects.toMatchObject({ statusCode: 409, publicCode: 'idempotency_conflict' });
    expect(await db.federatedSubjectLink.findFirst({ where: { identityId: input.wabpIdentityId } }))
      .toMatchObject({ subject: input.keycloakSubject, topomareUserId: input.topomareUserId });
  });

  it.each(['keycloakSubject', 'topomareUserId'] as const)(
    'allows only one identity to claim a shared %s concurrently',
    async (field) => {
      const first = await request();
      const second = { ...await request(), [field]: first[field] };
      const results = await Promise.allSettled([
        service.process(first, first.idempotencyKey, principal),
        service.process(second, second.idempotencyKey, principal)
      ]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((result) => result.status === 'rejected')).toMatchObject({
        reason: { statusCode: 409, publicCode: 'link_collision' }
      });
      expect(await db.federatedSubjectLink.count({ where: { identityId: { in: [first.wabpIdentityId, second.wabpIdentityId] } } })).toBe(1);
      expect(await db.topomareRegistrationLinkReceipt.count({ where: { idempotencyKey: { in: [first.idempotencyKey, second.idempotencyKey] } } })).toBe(1);
    }
  );
});
