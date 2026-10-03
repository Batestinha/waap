import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';

const migrationPath = path.resolve(
  'prisma/migrations/20260805040000_authoritative_identity_address_invariants/migration.sql'
);
const accountIdentityMigrationPath = path.resolve(
  'prisma/migrations/20260805050000_authoritative_whatsapp_account_identity/migration.sql'
);
const clearUnprovenAccountIdentityMigrationPath = path.resolve(
  'prisma/migrations/20260805070000_clear_unproven_whatsapp_account_identity_bindings/migration.sql'
);

describe('authoritative identity persistence invariants', () => {
  it('rejects unknown flow-session principals with a real WaIdentity relation', () => {
    const migration = readFileSync(migrationPath, 'utf8');
    const flowSession = Prisma.dmmf.datamodel.models.find((model) => model.name === 'FlowSession');
    const identityField = flowSession?.fields.find((field) => field.name === 'identity');

    expect(migration).toContain('DELETE FROM "FlowSession" session');
    expect(migration).toContain('ADD CONSTRAINT "FlowSession_identityId_fkey"');
    expect(migration).toContain('FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id")');
    expect(identityField).toMatchObject({
      kind: 'object',
      type: 'WaIdentity',
      relationFromFields: ['identityId'],
      relationToFields: ['id'],
      relationOnDelete: 'Cascade'
    });
  });

  it('serializes primary and alias writes on the same WID before checking cross-table ownership', () => {
    const migration = readFileSync(migrationPath, 'utf8');
    const lockStatement = 'pg_advisory_xact_lock(hashtextextended(NEW."wid", 7649231::bigint))';

    expect(migration.split(lockStatement)).toHaveLength(3);
    expect(migration).toContain('BEFORE INSERT OR UPDATE OF "wid" ON "WaIdentity"');
    expect(migration).toContain('BEFORE INSERT OR UPDATE OF "wid", "identityId" ON "WaIdentityAlias"');
    expect(migration).toContain('alias."identityId" <> NEW."id"');
    expect(migration).toContain('identity."id" <> NEW."identityId"');
    expect(migration).toContain("USING ERRCODE = '23505'");
  });

  it('binds each WhatsApp account to at most one authoritative identity', () => {
    const migration = readFileSync(accountIdentityMigrationPath, 'utf8');
    const account = Prisma.dmmf.datamodel.models.find((model) => model.name === 'WhatsAppAccount');
    const identityId = account?.fields.find((field) => field.name === 'identityId');
    const identity = account?.fields.find((field) => field.name === 'identity');

    expect(migration).toContain('Multiple WhatsAppAccount rows resolve to one authoritative identity');
    expect(migration).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "WhatsAppAccount_identityId_key"');
    expect(migration).toContain('ADD CONSTRAINT "WhatsAppAccount_identityId_fkey"');
    expect(identityId).toMatchObject({ kind: 'scalar', type: 'String', isUnique: true });
    expect(identity).toMatchObject({
      kind: 'object',
      type: 'WaIdentity',
      relationFromFields: ['identityId'],
      relationToFields: ['id'],
      relationOnDelete: 'Restrict'
    });
  });

  it('records the historical exact-WID account backfill without projecting or deleting source data', () => {
    const migration = readFileSync(accountIdentityMigrationPath, 'utf8');

    expect(migration).toContain('ADD COLUMN IF NOT EXISTS "identityId" TEXT');
    expect(migration).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "WhatsAppAccount_identityId_key"');
    expect(migration).toContain("conname = 'WhatsAppAccount_identityId_fkey'");
    expect(migration).toContain('identity."wid" = account."wid"');
    expect(migration).toContain('alias."wid" = account."wid"');
    expect(migration).toContain('account."identityId" IS NULL');
    expect(migration).not.toContain('INSERT INTO "WaIdentity"');
    expect(migration).not.toContain('INSERT INTO "WaIdentityAlias"');
    expect(migration).not.toContain('regexp_replace');
    expect(migration).not.toContain('account."phoneNumber"');
    expect(migration).not.toMatch(/\bDELETE\s+FROM\b/);
    expect(migration).not.toContain('UPDATE "WhatsAppSession"');
    expect(migration).not.toContain('UPDATE "WhatsAppProviderLink"');
    expect(migration).not.toContain('SET "wid" = NULL');
  });

  it('clears every unproven account binding while preserving accounts and their source data', () => {
    const migration = readFileSync(clearUnprovenAccountIdentityMigrationPath, 'utf8');

    expect(migration).toContain('UPDATE "WhatsAppAccount"');
    expect(migration).toContain('SET "identityId" = NULL');
    expect(migration).toContain('WHERE "identityId" IS NOT NULL');
    expect(migration).not.toMatch(/\bDELETE\s+FROM\b/);
    expect(migration).not.toMatch(/\bTRUNCATE\b/);
    expect(migration).not.toContain('DROP INDEX');
    expect(migration).not.toContain('DROP CONSTRAINT');
    expect(migration).not.toContain('UPDATE "WhatsAppSession"');
    expect(migration).not.toContain('UPDATE "WhatsAppProviderLink"');
    expect(migration).not.toContain('UPDATE "WaIdentity"');
    expect(migration).not.toContain('UPDATE "WaIdentityAlias"');
    expect(migration).not.toContain('SET "wid" = NULL');
    expect(migration).not.toContain('SET "phoneNumber" = NULL');
  });

  it('leaves unmapped accounts nullable while rejecting invalid, ambiguous, and duplicate principal bindings', () => {
    const migration = readFileSync(accountIdentityMigrationPath, 'utf8');
    const account = Prisma.dmmf.datamodel.models.find((model) => model.name === 'WhatsAppAccount');
    const identityId = account?.fields.find((field) => field.name === 'identityId');

    expect(migration).toContain('WhatsAppAccount rows contain unknown authoritative identity ids');
    expect(migration).toContain('Cannot bind WhatsAppAccount rows to authoritative identities');
    expect(migration).toContain('Multiple WhatsAppAccount rows resolve to one authoritative identity');
    expect(migration).not.toContain('ALTER COLUMN "identityId" SET NOT NULL');
    expect(identityId).toMatchObject({ isRequired: false, isUnique: true });
  });
});
