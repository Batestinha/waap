import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ConfigRestartRequirement,
  Prisma,
  PrismaClient
} from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS } from '../src/platform/config/configModel';
import type { TopomareMfaRuntimeReadiness } from '../src/platform/integrations/topomareMfaWhatsapp/releaseReceipt';
import {
  applyTopomareMfaRuntimeBindingConfigPlan,
  createTopomareMfaRuntimeBindingConfigPlan,
  rollbackTopomareMfaRuntimeBindingConfigPlan,
  type MfaRuntimeBindingConfigValues,
  type RuntimeIdentity,
  type TopomareMfaRuntimeBindingConfigPlan
} from '../src/tools/syncTopomareMfaRuntimeBindingConfig';

const databaseUrl = process.env.WABP_MFA_POSTGRES_TEST_DATABASE_URL?.trim() ?? '';
const describePostgres = databaseUrl ? describe : describe.skip;
const BASELINE_MIGRATION = resolve(
  'tests/fixtures/unit-schema/20260721000000_account_runtime_baseline/migration.sql'
);
const PLAN_TIME = new Date('2026-08-22T10:00:00.000Z');
const PRIOR_IMPORT_TIME = new Date('2026-08-20T09:00:00.000Z');

const DESIRED: MfaRuntimeBindingConfigValues = {
  TOPOMARE_MFA_WHATSAPP_CONFIG_GID: 1002,
  TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '/run/wabp-topomare-mfa/bearer-token',
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '/run/wabp-topomare-mfa/fingerprint-key',
  TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp-topomare-mfa/runtime-release-receipt.json',
  TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: 5,
  TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: 60,
  TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: 600,
  TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: 2500
};

const RELEASE_EVIDENCE: TopomareMfaRuntimeReadiness = {
  schemaVersion: 1,
  kind: 'topomare-external-runtime-readiness',
  component: 'wabp-mfa-sender',
  releaseReceiptSha256: '1'.repeat(64),
  artifactSha256: '2'.repeat(64),
  configurationSha256: '3'.repeat(64),
  componentEvidenceSha256: '4'.repeat(64)
};

describePostgres('Topomare MFA runtime-binding config sync with real PostgreSQL', () => {
  const schema = `wabp_mfa_config_${randomUUID().replaceAll('-', '')}`;
  let admin!: PrismaClient;
  let db!: PrismaClient;

  beforeAll(async () => {
    admin = new PrismaClient({ datasourceUrl: databaseUrl });
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const scopedUrl = new URL(databaseUrl);
    scopedUrl.searchParams.set('schema', schema);
    db = new PrismaClient({ datasourceUrl: scopedUrl.toString() });
    await installRuntimeConfigMigrationSlice(db);
  });

  afterAll(async () => {
    await db?.$disconnect();
    if (admin) {
      await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.$disconnect();
    }
  });

  it('preserves unrelated JSON and row metadata across apply/rollback and makes both operations replay-safe', async () => {
    const identity = await seedRuntime(db, 'round-trip');
    const beforeConfig = {
      UNRELATED: { preserved: true, nested: ['one', 2] },
      TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '',
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
      TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: 3
    };
    await db.runtimeBindingConfig.create({
      data: {
        runtimeBindingId: identity.runtimeBindingId,
        configJson: beforeConfig,
        restartRequirement: ConfigRestartRequirement.NO_RESTART,
        importedFromEnvAt: PRIOR_IMPORT_TIME
      }
    });

    const plan = await createPlan(db, identity);
    const applied = await applyPlan(db, identity, plan);
    expect(applied).toMatchObject({
      operation: 'apply',
      outcome: 'changed',
      keyCount: 8,
      planSha256: plan.planSha256
    });

    const appliedRow = await db.runtimeBindingConfig.findUniqueOrThrow({
      where: { runtimeBindingId: identity.runtimeBindingId }
    });
    const appliedConfig = jsonRecord(appliedRow.configJson);
    expect(appliedConfig.UNRELATED).toEqual(beforeConfig.UNRELATED);
    expect(pickMfaValues(appliedConfig)).toEqual(DESIRED);
    expect(appliedRow.restartRequirement).toBe(ConfigRestartRequirement.RUNTIME_RESTART);
    expect(appliedRow.importedFromEnvAt).toEqual(PLAN_TIME);

    const syncedAudits = await exactPlanAudits(
      db,
      'topomare_mfa.runtime_binding_config.synced',
      plan
    );
    expect(syncedAudits).toHaveLength(1);
    expect(syncedAudits[0]).toMatchObject({
      targetJson: { bindingIdentitySha256: plan.bindingIdentitySha256 },
      metadataJson: {
        source: 'reviewed-account-runtime-release',
        operation: 'changed',
        keyNames: [...TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS],
        keyCount: 8,
        planSha256: plan.planSha256,
        beforeConfigSha256: plan.beforeConfigSha256,
        afterConfigSha256: plan.afterConfigSha256,
        releaseReceiptSha256: RELEASE_EVIDENCE.releaseReceiptSha256,
        valuesOmitted: true
      }
    });

    await expect(applyPlan(db, identity, plan)).resolves.toMatchObject({
      operation: 'apply',
      outcome: 'already_applied'
    });
    await expect(exactPlanAudits(
      db,
      'topomare_mfa.runtime_binding_config.synced',
      plan
    )).resolves.toHaveLength(1);

    const rolledBack = await rollbackPlan(db, identity, plan);
    expect(rolledBack).toMatchObject({
      operation: 'rollback',
      outcome: 'restored',
      planSha256: plan.planSha256
    });
    const restoredRow = await db.runtimeBindingConfig.findUniqueOrThrow({
      where: { runtimeBindingId: identity.runtimeBindingId }
    });
    expect(restoredRow.configJson).toEqual(beforeConfig);
    expect(restoredRow.restartRequirement).toBe(ConfigRestartRequirement.NO_RESTART);
    expect(restoredRow.importedFromEnvAt).toEqual(PRIOR_IMPORT_TIME);

    const rollbackAudits = await exactPlanAudits(
      db,
      'topomare_mfa.runtime_binding_config.rolled_back',
      plan
    );
    expect(rollbackAudits).toHaveLength(1);
    expect(rollbackAudits[0]?.metadataJson).toMatchObject({
      operation: 'restored',
      planSha256: plan.planSha256,
      valuesOmitted: true
    });
    await expect(rollbackPlan(db, identity, plan)).resolves.toMatchObject({
      operation: 'rollback',
      outcome: 'already_rolled_back'
    });
    await expect(exactPlanAudits(
      db,
      'topomare_mfa.runtime_binding_config.rolled_back',
      plan
    )).resolves.toHaveLength(1);
  });

  it('fails closed when PostgreSQL state becomes stale before apply or rollback', async () => {
    const staleApplyIdentity = await seedRuntime(db, 'stale-apply');
    await db.runtimeBindingConfig.create({
      data: {
        runtimeBindingId: staleApplyIdentity.runtimeBindingId,
        configJson: { UNRELATED: 'planned' },
        restartRequirement: ConfigRestartRequirement.NO_RESTART
      }
    });
    const staleApplyPlan = await createPlan(db, staleApplyIdentity);
    await db.runtimeBindingConfig.update({
      where: { runtimeBindingId: staleApplyIdentity.runtimeBindingId },
      data: { configJson: { UNRELATED: 'changed-after-plan' } }
    });

    await expect(applyPlan(db, staleApplyIdentity, staleApplyPlan)).rejects.toThrow(
      'changed after the approved plan was created'
    );
    await expect(exactPlanAudits(
      db,
      'topomare_mfa.runtime_binding_config.synced',
      staleApplyPlan
    )).resolves.toHaveLength(0);
    await expect(db.runtimeBindingConfig.findUniqueOrThrow({
      where: { runtimeBindingId: staleApplyIdentity.runtimeBindingId }
    })).resolves.toMatchObject({ configJson: { UNRELATED: 'changed-after-plan' } });

    const staleRollbackIdentity = await seedRuntime(db, 'stale-rollback');
    await db.runtimeBindingConfig.create({
      data: {
        runtimeBindingId: staleRollbackIdentity.runtimeBindingId,
        configJson: { UNRELATED: 'preserve-through-apply' },
        restartRequirement: ConfigRestartRequirement.NO_RESTART
      }
    });
    const staleRollbackPlan = await createPlan(db, staleRollbackIdentity);
    await applyPlan(db, staleRollbackIdentity, staleRollbackPlan);
    const driftedConfig = {
      ...DESIRED,
      UNRELATED: 'changed-after-apply'
    };
    await db.runtimeBindingConfig.update({
      where: { runtimeBindingId: staleRollbackIdentity.runtimeBindingId },
      data: { configJson: driftedConfig }
    });

    await expect(rollbackPlan(db, staleRollbackIdentity, staleRollbackPlan)).rejects.toThrow(
      'no longer matches the applied plan'
    );
    await expect(exactPlanAudits(
      db,
      'topomare_mfa.runtime_binding_config.rolled_back',
      staleRollbackPlan
    )).resolves.toHaveLength(0);
    const retained = await db.runtimeBindingConfig.findUniqueOrThrow({
      where: { runtimeBindingId: staleRollbackIdentity.runtimeBindingId }
    });
    expect(retained.configJson).toEqual(driftedConfig);
    expect(retained.restartRequirement).toBe(ConfigRestartRequirement.RUNTIME_RESTART);
    expect(retained.importedFromEnvAt).toEqual(PLAN_TIME);
  });
});

async function installRuntimeConfigMigrationSlice(db: PrismaClient): Promise<void> {
  const migration = readFileSync(BASELINE_MIGRATION, 'utf8');
  const statements = migration.split(/;\s*(?:\n|$)/u)
    .map((value) => value.trim())
    .filter(Boolean);
  const fragments = [
    'CREATE TYPE "ConfigRestartRequirement"',
    'CREATE TYPE "WhatsAppSessionState"',
    'CREATE TYPE "WhatsAppSessionRole"',
    'CREATE TABLE "WhatsAppAccount" (',
    'CREATE TABLE "WhatsAppSession" (',
    'CREATE TABLE "RuntimeBinding" (',
    'CREATE TABLE "RuntimeBindingConfig" (',
    'CREATE TABLE "AuditLog" (',
    'CREATE UNIQUE INDEX "RuntimeBinding_whatsAppAccountId_key"',
    'CREATE UNIQUE INDEX "RuntimeBindingConfig_runtimeBindingId_key"',
    'CREATE INDEX "AuditLog_action_createdAt_idx"',
    'ALTER TABLE "WhatsAppSession" ADD CONSTRAINT "WhatsAppSession_whatsAppAccountId_fkey"',
    'ALTER TABLE "RuntimeBinding" ADD CONSTRAINT "RuntimeBinding_whatsAppAccountId_fkey"',
    'ALTER TABLE "RuntimeBinding" ADD CONSTRAINT "RuntimeBinding_whatsAppSessionId_fkey"',
    'ALTER TABLE "RuntimeBindingConfig" ADD CONSTRAINT "RuntimeBindingConfig_runtimeBindingId_fkey"'
  ];
  for (const fragment of fragments) {
    const matches = statements.filter((statement) => statement.includes(fragment));
    if (matches.length !== 1) {
      throw new Error(`Expected one baseline migration statement for ${fragment}.`);
    }
    await db.$executeRawUnsafe(matches[0] as string);
  }
}

async function seedRuntime(db: PrismaClient, label: string): Promise<RuntimeIdentity> {
  const suffix = randomUUID().replaceAll('-', '');
  const identity: RuntimeIdentity = {
    whatsAppAccountId: `mfa-config-account-${label}-${suffix}`,
    whatsAppSessionId: `mfa-config-session-${label}-${suffix}`,
    runtimeBindingId: `mfa-config-binding-${label}-${suffix}`
  };
  const now = new Date('2026-08-22T09:00:00.000Z');
  await db.$transaction([
    db.$executeRaw`
      INSERT INTO "WhatsAppAccount" ("id", "createdAt", "updatedAt")
      VALUES (${identity.whatsAppAccountId}, ${now}, ${now})
    `,
    db.$executeRaw`
      INSERT INTO "WhatsAppSession" (
        "id", "whatsAppAccountId", "localAuthPath", "createdAt", "updatedAt"
      ) VALUES (
        ${identity.whatsAppSessionId}, ${identity.whatsAppAccountId},
        ${`/tmp/${label}`}, ${now}, ${now}
      )
    `,
    db.$executeRaw`
      INSERT INTO "RuntimeBinding" (
        "id", "whatsAppAccountId", "whatsAppSessionId", "createdAt", "updatedAt"
      ) VALUES (
        ${identity.runtimeBindingId}, ${identity.whatsAppAccountId},
        ${identity.whatsAppSessionId}, ${now}, ${now}
      )
    `
  ]);
  return identity;
}

async function createPlan(db: PrismaClient, identity: RuntimeIdentity) {
  return createTopomareMfaRuntimeBindingConfigPlan({
    db,
    identity,
    desired: DESIRED,
    releaseEvidence: RELEASE_EVIDENCE,
    now: PLAN_TIME
  });
}

async function applyPlan(
  db: PrismaClient,
  identity: RuntimeIdentity,
  plan: TopomareMfaRuntimeBindingConfigPlan
) {
  return applyTopomareMfaRuntimeBindingConfigPlan({
    db,
    identity,
    desired: DESIRED,
    releaseEvidence: RELEASE_EVIDENCE,
    plan,
    expectedPlanSha256: plan.planSha256
  });
}

async function rollbackPlan(
  db: PrismaClient,
  identity: RuntimeIdentity,
  plan: TopomareMfaRuntimeBindingConfigPlan
) {
  return rollbackTopomareMfaRuntimeBindingConfigPlan({
    db,
    identity,
    releaseEvidence: RELEASE_EVIDENCE,
    plan,
    expectedPlanSha256: plan.planSha256
  });
}

function exactPlanAudits(
  db: PrismaClient,
  action: string,
  plan: TopomareMfaRuntimeBindingConfigPlan
) {
  return db.auditLog.findMany({
    where: {
      action,
      AND: [
        {
          targetJson: {
            path: ['bindingIdentitySha256'],
            equals: plan.bindingIdentitySha256
          }
        },
        {
          metadataJson: {
            path: ['planSha256'],
            equals: plan.planSha256
          }
        }
      ]
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
  });
}

function jsonRecord(value: Prisma.JsonValue): Record<string, Prisma.JsonValue> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a JSON object.');
  }
  return value as Record<string, Prisma.JsonValue>;
}

function pickMfaValues(config: Record<string, Prisma.JsonValue>): Record<string, Prisma.JsonValue> {
  return Object.fromEntries(TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS.map((key) => [
    key,
    config[key] as Prisma.JsonValue
  ]));
}
