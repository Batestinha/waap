#!/usr/bin/env node

import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { dirname, isAbsolute, normalize, resolve } from 'node:path';
import {
  ConfigRestartRequirement,
  Prisma,
  type PrismaClient
} from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../platform/db/prisma';
import { loadRuntimeEnv } from '../platform/config/env';
import {
  loadConfigWithDbOverrides,
  TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS
} from '../platform/config/configModel';
import {
  assertExplicitAccountRuntimeIdentity,
  parseAppConfigEnv,
  resolveRuntimeAdminTokenForStartup,
  type AppConfig
} from '../platform/config/runtimeConfig';
import { assertContainerRuntime } from '../platform/runtime/containerRuntime';
import { topomareMfaWhatsappConfigFromAppConfig } from '../platform/integrations/topomareMfaWhatsapp/config';
import {
  loadTopomareMfaReleaseBinding,
  topomareMfaRuntimeConfigurationProjection,
  topomareMfaRuntimeReadinessSchema,
  type TopomareMfaRuntimeReadiness
} from '../platform/integrations/topomareMfaWhatsapp/releaseReceipt';
import { PrismaTopomareMfaWhatsappReceiptStore } from '../platform/integrations/topomareMfaWhatsapp/receiptStore';
import { TopomareMfaWhatsappService } from '../platform/integrations/topomareMfaWhatsapp/service';

const PLAN_KIND = 'wabp-topomare-mfa-runtime-binding-config-plan' as const;
const RESULT_KIND = 'wabp-topomare-mfa-runtime-binding-config-result' as const;
const PREFLIGHT_RESULT_KIND = 'wabp-topomare-mfa-no-send-preflight-result' as const;
const OPERATION = 'topomare-mfa-runtime-binding-config-sync' as const;
const PLAN_ROOT = '/app/backups/topomare-mfa-runtime-config';
const PLAN_MAX_BYTES = 128 * 1024;
const LOCK_NAMESPACE = 7_091_641;
const PREFLIGHT_DB_MAX_WAIT_MS = 2_000;
const PREFLIGHT_DB_TIMEOUT_MS = 5_000;
const PREFLIGHT_STAGE_NAMESPACE = 'wabp-topomare-mfa-no-send-preflight-stage-v1';
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

type MfaRuntimeBindingConfigKey = (typeof TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS)[number];
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface RuntimeIdentity {
  runtimeBindingId: string;
  whatsAppAccountId: string;
  whatsAppSessionId: string;
}

export type MfaRuntimeBindingConfigValues = Record<MfaRuntimeBindingConfigKey, string | number>;

interface RuntimeBindingConfigSnapshot {
  rowPresent: boolean;
  configJson: Record<string, JsonValue>;
  restartRequirement: ConfigRestartRequirement | null;
  importedFromEnvAt: string | null;
}

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.array(jsonValueSchema),
  z.record(jsonValueSchema)
]));

const mfaKeySchema = z.enum(TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS);
const priorKeySchema = z.discriminatedUnion('present', [
  z.object({ key: mfaKeySchema, present: z.literal(false) }).strict(),
  z.object({ key: mfaKeySchema, present: z.literal(true), value: jsonValueSchema }).strict()
]);

const planBodySchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal(PLAN_KIND),
  operation: z.literal(OPERATION),
  bindingIdentitySha256: z.string().regex(SHA256_PATTERN),
  rowPresent: z.boolean(),
  priorKeys: z.array(priorKeySchema).length(TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS.length),
  priorRestartRequirement: z.nativeEnum(ConfigRestartRequirement).nullable(),
  priorImportedFromEnvAt: z.string().datetime().nullable(),
  beforeConfigSha256: z.string().regex(SHA256_PATTERN),
  afterConfigSha256: z.string().regex(SHA256_PATTERN),
  releaseEvidence: topomareMfaRuntimeReadinessSchema,
  createdAt: z.string().datetime()
}).strict();

const planSchema = planBodySchema.extend({
  planSha256: z.string().regex(SHA256_PATTERN)
}).strict();

export type TopomareMfaRuntimeBindingConfigPlan = z.infer<typeof planSchema>;

const cliSchema = z.object({
  mode: z.enum(['plan', 'apply', 'rollback', 'preflight']),
  planFile: z.string().min(1).optional(),
  expectedPlanSha256: z.string().regex(SHA256_PATTERN).optional()
}).strict().superRefine((input, context) => {
  if (input.mode === 'preflight') {
    if (input.planFile !== undefined || input.expectedPlanSha256 !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mode'],
        message: 'Preflight mode rejects plan files and expected plan digests.'
      });
    }
    return;
  }
  if (input.planFile === undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['planFile'],
      message: 'Plan, apply, and rollback require a private plan file.'
    });
  }
  if (input.mode === 'plan' && input.expectedPlanSha256 !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['expectedPlanSha256'],
      message: 'Plan mode does not accept an expected plan digest.'
    });
  }
  if (input.mode !== 'plan' && input.expectedPlanSha256 === undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['expectedPlanSha256'],
      message: 'Apply and rollback require an expected plan digest.'
    });
  }
});

export async function createTopomareMfaRuntimeBindingConfigPlan(input: {
  db: PrismaClient;
  identity: RuntimeIdentity;
  desired: MfaRuntimeBindingConfigValues;
  releaseEvidence: TopomareMfaRuntimeReadiness;
  now?: Date | undefined;
}): Promise<TopomareMfaRuntimeBindingConfigPlan> {
  const snapshot = await readSnapshot(input.db, input.identity);
  const nextConfig = mergeDesiredValues(snapshot.configJson, input.desired);
  const body = planBodySchema.parse({
    schemaVersion: 1,
    kind: PLAN_KIND,
    operation: OPERATION,
    bindingIdentitySha256: runtimeIdentitySha256(input.identity),
    rowPresent: snapshot.rowPresent,
    priorKeys: priorKeyEntries(snapshot.configJson),
    priorRestartRequirement: snapshot.restartRequirement,
    priorImportedFromEnvAt: snapshot.importedFromEnvAt,
    beforeConfigSha256: configSha256(snapshot.configJson),
    afterConfigSha256: configSha256(nextConfig),
    releaseEvidence: input.releaseEvidence,
    createdAt: (input.now ?? new Date()).toISOString()
  });
  return planSchema.parse({
    ...body,
    planSha256: planSha256(body)
  });
}

export async function applyTopomareMfaRuntimeBindingConfigPlan(input: {
  db: PrismaClient;
  identity: RuntimeIdentity;
  desired: MfaRuntimeBindingConfigValues;
  releaseEvidence: TopomareMfaRuntimeReadiness;
  plan: TopomareMfaRuntimeBindingConfigPlan;
  expectedPlanSha256: string;
}): Promise<SyncResult> {
  const plan = validateApprovedPlan(input.plan, input.expectedPlanSha256, input.identity);
  if (!deepEqual(plan.releaseEvidence, input.releaseEvidence)) {
    throw new Error('The approved release evidence no longer matches the mounted sender release.');
  }

  return serializableTransaction(input.db, async (transaction) => {
    await acquireLock(transaction, input.identity.runtimeBindingId);
    const snapshot = await readSnapshot(transaction, input.identity);
    const currentConfigSha256 = configSha256(snapshot.configJson);
    const appliedImportedFromEnvAt = plan.createdAt;
    const rollbackAuditExists = await hasPlanAudit(
      transaction,
      'topomare_mfa.runtime_binding_config.rolled_back',
      plan
    );
    if (rollbackAuditExists) {
      throw new Error('The approved runtime-binding plan was already rolled back.');
    }
    const syncAuditExists = await hasPlanAudit(
      transaction,
      'topomare_mfa.runtime_binding_config.synced',
      plan
    );
    if (syncAuditExists) {
      if (
        snapshot.rowPresent
        && currentConfigSha256 === plan.afterConfigSha256
        && snapshot.restartRequirement === ConfigRestartRequirement.RUNTIME_RESTART
        && snapshot.importedFromEnvAt === appliedImportedFromEnvAt
      ) {
        return resultFor(plan, 'apply', 'already_applied');
      }
      throw new Error('The approved runtime-binding plan was already applied and its state later changed.');
    }
    if (!snapshotMatchesPriorPlan(snapshot, plan)) {
      throw new Error('Runtime-binding configuration changed after the approved plan was created.');
    }
    const nextConfig = mergeDesiredValues(snapshot.configJson, input.desired);
    if (configSha256(nextConfig) !== plan.afterConfigSha256) {
      throw new Error('The reviewed account environment no longer matches the approved plan.');
    }

    if (snapshot.rowPresent) {
      await transaction.runtimeBindingConfig.update({
        where: { runtimeBindingId: input.identity.runtimeBindingId },
        data: {
          configJson: nextConfig as Prisma.InputJsonObject,
          restartRequirement: ConfigRestartRequirement.RUNTIME_RESTART,
          importedFromEnvAt: new Date(appliedImportedFromEnvAt)
        }
      });
    } else {
      await transaction.runtimeBindingConfig.create({
        data: {
          runtimeBindingId: input.identity.runtimeBindingId,
          configJson: nextConfig as Prisma.InputJsonObject,
          restartRequirement: ConfigRestartRequirement.RUNTIME_RESTART,
          importedFromEnvAt: new Date(appliedImportedFromEnvAt)
        }
      });
    }
    await recordAudit(transaction, {
      action: 'topomare_mfa.runtime_binding_config.synced',
      identitySha256: plan.bindingIdentitySha256,
      plan
    });
    const verified = await readSnapshot(transaction, input.identity);
    if (
      !verified.rowPresent
      || configSha256(verified.configJson) !== plan.afterConfigSha256
      || verified.restartRequirement !== ConfigRestartRequirement.RUNTIME_RESTART
      || verified.importedFromEnvAt !== appliedImportedFromEnvAt
    ) {
      throw new Error('Runtime-binding configuration post-verification failed.');
    }
    return resultFor(plan, 'apply', 'changed');
  });
}

export async function rollbackTopomareMfaRuntimeBindingConfigPlan(input: {
  db: PrismaClient;
  identity: RuntimeIdentity;
  releaseEvidence: TopomareMfaRuntimeReadiness;
  plan: TopomareMfaRuntimeBindingConfigPlan;
  expectedPlanSha256: string;
}): Promise<SyncResult> {
  const plan = validateApprovedPlan(input.plan, input.expectedPlanSha256, input.identity);
  if (!deepEqual(plan.releaseEvidence, input.releaseEvidence)) {
    throw new Error('The approved release evidence no longer matches the mounted sender release.');
  }
  return serializableTransaction(input.db, async (transaction) => {
    await acquireLock(transaction, input.identity.runtimeBindingId);
    const snapshot = await readSnapshot(transaction, input.identity);
    if (await hasPlanAudit(
      transaction,
      'topomare_mfa.runtime_binding_config.rolled_back',
      plan
    )) {
      if (snapshotMatchesPriorPlan(snapshot, plan)) {
        return resultFor(plan, 'rollback', 'already_rolled_back');
      }
      throw new Error('Runtime-binding configuration changed after the approved rollback.');
    }
    if (
      !snapshot.rowPresent
      || configSha256(snapshot.configJson) !== plan.afterConfigSha256
      || snapshot.restartRequirement !== ConfigRestartRequirement.RUNTIME_RESTART
      || snapshot.importedFromEnvAt !== plan.createdAt
      || !await hasPlanAudit(
        transaction,
        'topomare_mfa.runtime_binding_config.synced',
        plan
      )
    ) {
      throw new Error('Runtime-binding configuration no longer matches the applied plan.');
    }
    const restoredConfig = restorePriorValues(snapshot.configJson, plan.priorKeys);
    if (configSha256(restoredConfig) !== plan.beforeConfigSha256) {
      throw new Error('The private rollback plan does not reconstruct the prior configuration.');
    }

    if (plan.rowPresent) {
      if (plan.priorRestartRequirement === null) {
        throw new Error('The private rollback plan has invalid row metadata.');
      }
      await transaction.runtimeBindingConfig.update({
        where: { runtimeBindingId: input.identity.runtimeBindingId },
        data: {
          configJson: restoredConfig as Prisma.InputJsonObject,
          restartRequirement: plan.priorRestartRequirement,
          importedFromEnvAt: plan.priorImportedFromEnvAt === null
            ? null
            : new Date(plan.priorImportedFromEnvAt)
        }
      });
    } else {
      await transaction.runtimeBindingConfig.delete({
        where: { runtimeBindingId: input.identity.runtimeBindingId }
      });
    }
    await recordAudit(transaction, {
      action: 'topomare_mfa.runtime_binding_config.rolled_back',
      identitySha256: plan.bindingIdentitySha256,
      plan
    });
    const verified = await readSnapshot(transaction, input.identity);
    if (!snapshotMatchesPriorPlan(verified, plan)) {
      throw new Error('Runtime-binding configuration rollback post-verification failed.');
    }
    return resultFor(plan, 'rollback', 'restored');
  });
}

interface SyncResultBody {
  schemaVersion: 1;
  kind: typeof RESULT_KIND;
  operation: 'plan' | 'apply' | 'rollback';
  outcome: 'changed' | 'restored' | 'already_applied' | 'already_rolled_back';
  keyCount: number;
  planSha256: string;
  beforeConfigSha256: string;
  afterConfigSha256: string;
  releaseReceiptSha256: string;
  completedAt: string;
}

export interface SyncResult extends SyncResultBody {
  resultSha256: string;
}

interface NoSendPreflightStageSha256s {
  runtimeContract: string;
  dbMergedConfig: string;
  mfaConfig: string;
  releaseBinding: string;
  fingerprintNamespace: string;
  serviceConstructor: string;
}

interface NoSendPreflightResultBody {
  schemaVersion: 1;
  kind: typeof PREFLIGHT_RESULT_KIND;
  operation: 'preflight';
  stageSha256s: NoSendPreflightStageSha256s;
}

export interface NoSendPreflightResult extends NoSendPreflightResultBody {
  resultSha256: string;
}

export async function runTopomareMfaNoSendPreflight(input: {
  db: PrismaClient;
  env?: NodeJS.ProcessEnv | undefined;
  cwd?: string | undefined;
}): Promise<NoSendPreflightResult> {
  const bootstrapEnv = input.env ?? process.env;
  assertContainerRuntime(
    'Topomare MFA no-send preflight',
    'the release wrapper bot-only one-shot',
    { env: bootstrapEnv }
  );
  const loadedEnv = loadRuntimeEnv(bootstrapEnv, input.cwd ?? process.cwd()).env;
  assertExplicitAccountRuntimeIdentity(loadedEnv);
  const bootstrapIdentity: RuntimeIdentity = {
    runtimeBindingId: loadedEnv.RUNTIME_BINDING_ID?.trim() ?? '',
    whatsAppAccountId: loadedEnv.WHATSAPP_ACCOUNT_ID?.trim() ?? '',
    whatsAppSessionId: loadedEnv.WHATSAPP_SESSION_ID?.trim() ?? ''
  };
  const resolvedAdminToken = resolveRuntimeAdminTokenForStartup(loadedEnv);
  const runtimeContractSha256 = preflightStageSha256('runtime-contract', null, {
    bindingIdentitySha256: runtimeIdentitySha256(bootstrapIdentity),
    adminTokenResolutionSha256: digestCanonical(
      'wabp-topomare-mfa-admin-token-resolution-v1',
      { configured: resolvedAdminToken !== '' }
    )
  });

  return input.db.$transaction(async (transaction) => {
    const transactionDb = transaction as unknown as PrismaClient;
    const config = await loadConfigWithDbOverrides({
      ...loadedEnv,
      BOT_INTERNAL_ADMIN_TOKEN: resolvedAdminToken
    }, transactionDb);
    const identity = runtimeIdentity(config);
    await assertExactRuntimeBindingIdentity(transaction, identity);
    const dbMergedConfigSha256 = preflightStageSha256(
      'db-merged-config',
      runtimeContractSha256,
      {
        bindingIdentitySha256: runtimeIdentitySha256(identity),
        runtimeBindingConfigSha256: digestCanonical(
          'wabp-topomare-mfa-runtime-binding-values-v1',
          desiredValues(config)
        )
      }
    );

    const mfaConfig = topomareMfaWhatsappConfigFromAppConfig(config);
    if (!mfaConfig) {
      throw new Error('The DB-merged runtime configuration does not enable the Topomare MFA sender.');
    }
    const configurationProjection = topomareMfaRuntimeConfigurationProjection({
      config: mfaConfig,
      ...identity
    });
    const mfaConfigSha256 = preflightStageSha256(
      'mfa-config',
      dbMergedConfigSha256,
      configurationProjection
    );

    const releaseBinding = loadTopomareMfaReleaseBinding({
      config: mfaConfig,
      ...identity,
      releaseEnvironment: loadedEnv
    });
    const releaseReadiness = releaseBinding.readiness();
    const releaseBindingSha256 = preflightStageSha256(
      'release-binding',
      mfaConfigSha256,
      releaseReadiness
    );

    const receiptStore = new PrismaTopomareMfaWhatsappReceiptStore(transactionDb);
    await receiptStore.assertFingerprintKeyNamespace({
      whatsAppAccountId: identity.whatsAppAccountId,
      fingerprintKeyNamespace: mfaConfig.fingerprintKeyNamespace,
      fingerprintKeyId: mfaConfig.fingerprintKeyId
    });
    const fingerprintNamespaceSha256 = preflightStageSha256(
      'fingerprint-namespace',
      releaseBindingSha256,
      {
        bindingIdentitySha256: runtimeIdentitySha256(identity),
        fingerprintBindingSha256: digestCanonical(
          'wabp-topomare-mfa-fingerprint-binding-v1',
          {
            fingerprintKeyNamespace: mfaConfig.fingerprintKeyNamespace,
            fingerprintKeyId: mfaConfig.fingerprintKeyId
          }
        )
      }
    );

    const rejectInertDependency = (): never => {
      throw new Error('A no-send preflight inert dependency was invoked.');
    };
    const rejectInertDependencyAsync = async (): Promise<never> => rejectInertDependency();
    void new TopomareMfaWhatsappService({
      ...identity,
      config: mfaConfig,
      receipts: receiptStore,
      identities: {
        resolveSensitiveStableIdentityReference: rejectInertDependencyAsync
      },
      transport: {
        isKnownContact: rejectInertDependencyAsync,
        sendText: rejectInertDependencyAsync
      },
      i18n: {
        translatorForIdentity: rejectInertDependencyAsync
      },
      audit: {
        record: rejectInertDependencyAsync
      },
      releaseBinding
    });
    const serviceConstructorSha256 = preflightStageSha256(
      'service-constructor',
      fingerprintNamespaceSha256,
      {
        service: 'TopomareMfaWhatsappService',
        dependencies: 'inert-no-send'
      }
    );
    const body: NoSendPreflightResultBody = {
      schemaVersion: 1,
      kind: PREFLIGHT_RESULT_KIND,
      operation: 'preflight',
      stageSha256s: {
        runtimeContract: runtimeContractSha256,
        dbMergedConfig: dbMergedConfigSha256,
        mfaConfig: mfaConfigSha256,
        releaseBinding: releaseBindingSha256,
        fingerprintNamespace: fingerprintNamespaceSha256,
        serviceConstructor: serviceConstructorSha256
      }
    };
    return {
      ...body,
      resultSha256: sha256Canonical(body)
    };
  }, {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    maxWait: PREFLIGHT_DB_MAX_WAIT_MS,
    timeout: PREFLIGHT_DB_TIMEOUT_MS
  });
}

export function writePrivatePlan(planFile: string, plan: TopomareMfaRuntimeBindingConfigPlan): void {
  const parsed = validatePlan(plan);
  const bytes = Buffer.from(`${prettyCanonicalJson(parsed)}\n`, 'utf8');
  if (bytes.byteLength > PLAN_MAX_BYTES) {
    throw new Error('The private runtime-binding plan exceeds its size limit.');
  }
  const parent = lstatSync(dirname(planFile));
  if (
    !parent.isDirectory()
    || parent.isSymbolicLink()
    || (parent.mode & 0o077) !== 0
    || (process.getuid !== undefined && parent.uid !== process.getuid())
  ) {
    throw new Error('The private runtime-binding plan directory is unsafe.');
  }
  let descriptor: number | undefined;
  let ownedFile: { dev: number; ino: number } | undefined;
  try {
    descriptor = openSync(
      planFile,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o400
    );
    const created = fstatSync(descriptor);
    ownedFile = { dev: created.dev, ino: created.ino };
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    const written = fstatSync(descriptor);
    if (
      !written.isFile()
      || written.nlink !== 1
      || (written.mode & 0o777) !== 0o400
      || (written.mode & 0o7000) !== 0
    ) {
      throw new Error('The private runtime-binding plan file has unsafe metadata.');
    }
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    descriptor = undefined;
    if (ownedFile !== undefined) {
      try {
        const current = lstatSync(planFile);
        if (
          !current.isSymbolicLink()
          && current.isFile()
          && current.dev === ownedFile.dev
          && current.ino === ownedFile.ino
        ) {
          unlinkSync(planFile);
        }
      } catch {
        // Preserve any path that is no longer the inode created by this process.
      }
    }
    throw error;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function readPrivatePlan(planFile: string): TopomareMfaRuntimeBindingConfigPlan {
  const parent = lstatSync(dirname(planFile));
  if (
    !parent.isDirectory()
    || parent.isSymbolicLink()
    || (parent.mode & 0o077) !== 0
    || (process.getuid !== undefined && parent.uid !== process.getuid())
  ) {
    throw new Error('The private runtime-binding plan directory is unsafe.');
  }
  const pathStat = lstatSync(planFile);
  if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
    throw new Error('The private runtime-binding plan file is unsafe.');
  }
  let descriptor: number | undefined;
  try {
    descriptor = openSync(planFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = fstatSync(descriptor);
    if (
      !before.isFile()
      || before.nlink !== 1
      || before.dev !== pathStat.dev
      || before.ino !== pathStat.ino
      || (before.mode & 0o777) !== 0o400
      || (before.mode & 0o7000) !== 0
      || before.size < 1
      || before.size > PLAN_MAX_BYTES
      || (process.getuid !== undefined && before.uid !== process.getuid())
    ) {
      throw new Error('The private runtime-binding plan file has unsafe metadata.');
    }
    const bytes = readFileSync(descriptor);
    const after = fstatSync(descriptor);
    if (
      after.dev !== before.dev
      || after.ino !== before.ino
      || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs
      || bytes.byteLength !== before.size
    ) {
      throw new Error('The private runtime-binding plan changed while being read.');
    }
    const parsed = validatePlan(JSON.parse(bytes.toString('utf8')));
    if (!bytes.equals(Buffer.from(`${prettyCanonicalJson(parsed)}\n`, 'utf8'))) {
      throw new Error('The private runtime-binding plan bytes are not canonical.');
    }
    return parsed;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function validatedReleaseInput(): {
  identity: RuntimeIdentity;
  desired: MfaRuntimeBindingConfigValues;
  releaseEvidence: TopomareMfaRuntimeReadiness;
} {
  const loaded = loadRuntimeEnv();
  const config = parseAppConfigEnv(loaded.env);
  const identity = runtimeIdentity(config);
  const mfaConfig = topomareMfaWhatsappConfigFromAppConfig(config);
  if (!mfaConfig) {
    throw new Error('The reviewed account environment does not enable the Topomare MFA sender.');
  }
  const releaseEvidence = loadTopomareMfaReleaseBinding({
    config: mfaConfig,
    ...identity,
    releaseEnvironment: loaded.env
  }).readiness();
  return {
    identity,
    desired: desiredValues(config),
    releaseEvidence
  };
}

function runtimeIdentity(config: AppConfig): RuntimeIdentity {
  return {
    runtimeBindingId: config.RUNTIME_BINDING_ID,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
    whatsAppSessionId: config.WHATSAPP_SESSION_ID
  };
}

async function assertExactRuntimeBindingIdentity(
  db: Prisma.TransactionClient,
  identity: RuntimeIdentity
): Promise<void> {
  const binding = await db.runtimeBinding.findUnique({
    where: { id: identity.runtimeBindingId },
    select: { whatsAppAccountId: true, whatsAppSessionId: true }
  });
  if (
    !binding
    || binding.whatsAppAccountId !== identity.whatsAppAccountId
    || binding.whatsAppSessionId !== identity.whatsAppSessionId
  ) {
    throw new Error('The DB-merged runtime identity does not match its exact RuntimeBinding.');
  }
}

function desiredValues(config: AppConfig): MfaRuntimeBindingConfigValues {
  if (config.TOPOMARE_MFA_WHATSAPP_CONFIG_GID === undefined) {
    throw new Error('The reviewed account environment lacks its dedicated MFA configuration group.');
  }
  return {
    TOPOMARE_MFA_WHATSAPP_CONFIG_GID: config.TOPOMARE_MFA_WHATSAPP_CONFIG_GID,
    TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: config.TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE,
    TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: config.TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE,
    TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: config.TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE,
    TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: config.TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT,
    TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: config.TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT,
    TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: config.TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS,
    TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: config.TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS
  };
}

async function readSnapshot(
  db: PrismaClient | Prisma.TransactionClient,
  identity: RuntimeIdentity
): Promise<RuntimeBindingConfigSnapshot> {
  const binding = await db.runtimeBinding.findUnique({
    where: { id: identity.runtimeBindingId },
    select: { whatsAppAccountId: true, whatsAppSessionId: true }
  });
  if (
    !binding
    || binding.whatsAppAccountId !== identity.whatsAppAccountId
    || binding.whatsAppSessionId !== identity.whatsAppSessionId
  ) {
    throw new Error('The selected runtime binding does not match the reviewed account identity.');
  }
  const row = await db.runtimeBindingConfig.findUnique({
    where: { runtimeBindingId: identity.runtimeBindingId },
    select: { configJson: true, restartRequirement: true, importedFromEnvAt: true }
  });
  if (!row) {
    return {
      rowPresent: false,
      configJson: {},
      restartRequirement: null,
      importedFromEnvAt: null
    };
  }
  return {
    rowPresent: true,
    configJson: configRecord(row.configJson),
    restartRequirement: row.restartRequirement,
    importedFromEnvAt: row.importedFromEnvAt?.toISOString() ?? null
  };
}

async function acquireLock(
  transaction: Prisma.TransactionClient,
  runtimeBindingId: string
): Promise<void> {
  const rows = await transaction.$queryRaw<Array<{ locked: boolean }>>(
    Prisma.sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`topomare-mfa-runtime-config:${runtimeBindingId}`}, ${LOCK_NAMESPACE}::bigint)) AS locked`
  );
  if (rows.length !== 1 || rows[0]?.locked !== true) {
    throw new Error('The runtime-binding configuration lock is unavailable.');
  }
}

async function serializableTransaction<T>(
  db: PrismaClient,
  operation: (transaction: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await db.$transaction(operation, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 5_000,
        timeout: 15_000
      });
    } catch (error) {
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError)
        || error.code !== 'P2034'
        || attempt === maxAttempts
      ) {
        throw error;
      }
    }
  }
  throw new Error('Runtime-binding configuration transaction retry exhausted.');
}

async function hasPlanAudit(
  transaction: Prisma.TransactionClient,
  action: PlanAuditAction,
  plan: TopomareMfaRuntimeBindingConfigPlan
): Promise<boolean> {
  const rows = await transaction.auditLog.findMany({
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
    select: { targetJson: true, metadataJson: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 16
  });
  const expected = planAuditPayload(action, plan);
  return rows.some((row) => (
    deepEqual(row.targetJson, expected.targetJson)
    && deepEqual(row.metadataJson, expected.metadataJson)
  ));
}

type PlanAuditAction =
  | 'topomare_mfa.runtime_binding_config.synced'
  | 'topomare_mfa.runtime_binding_config.rolled_back';

async function recordAudit(
  transaction: Prisma.TransactionClient,
  input: {
    action: PlanAuditAction;
    identitySha256: string;
    plan: TopomareMfaRuntimeBindingConfigPlan;
  }
): Promise<void> {
  const expected = planAuditPayload(input.action, input.plan);
  if (expected.targetJson.bindingIdentitySha256 !== input.identitySha256) {
    throw new Error('Runtime-binding configuration audit identity is inconsistent.');
  }
  await transaction.auditLog.create({
    data: {
      action: input.action,
      targetJson: expected.targetJson,
      metadataJson: expected.metadataJson
    }
  });
}

function planAuditPayload(
  action: PlanAuditAction,
  plan: TopomareMfaRuntimeBindingConfigPlan
): {
  targetJson: Prisma.InputJsonObject;
  metadataJson: Prisma.InputJsonObject;
} {
  return {
    targetJson: {
      bindingIdentitySha256: plan.bindingIdentitySha256
    },
    metadataJson: {
      source: 'reviewed-account-runtime-release',
      operation: action === 'topomare_mfa.runtime_binding_config.synced'
        ? 'changed'
        : 'restored',
      keyNames: [...TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS],
      keyCount: TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS.length,
      planSha256: plan.planSha256,
      beforeConfigSha256: plan.beforeConfigSha256,
      afterConfigSha256: plan.afterConfigSha256,
      releaseReceiptSha256: plan.releaseEvidence.releaseReceiptSha256,
      valuesOmitted: true
    }
  };
}

function priorKeyEntries(config: Record<string, JsonValue>): Array<z.infer<typeof priorKeySchema>> {
  return TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS.map((key) => (
    Object.hasOwn(config, key)
      ? { key, present: true as const, value: config[key] as JsonValue }
      : { key, present: false as const }
  ));
}

function snapshotMatchesPriorPlan(
  snapshot: RuntimeBindingConfigSnapshot,
  plan: TopomareMfaRuntimeBindingConfigPlan
): boolean {
  return snapshot.rowPresent === plan.rowPresent
    && configSha256(snapshot.configJson) === plan.beforeConfigSha256
    && snapshot.restartRequirement === plan.priorRestartRequirement
    && snapshot.importedFromEnvAt === plan.priorImportedFromEnvAt;
}

function mergeDesiredValues(
  config: Record<string, JsonValue>,
  desired: MfaRuntimeBindingConfigValues
): Record<string, JsonValue> {
  const next = cloneJsonRecord(config);
  for (const key of TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS) {
    next[key] = desired[key];
  }
  return next;
}

function restorePriorValues(
  config: Record<string, JsonValue>,
  entries: TopomareMfaRuntimeBindingConfigPlan['priorKeys']
): Record<string, JsonValue> {
  const restored = cloneJsonRecord(config);
  for (const entry of entries) {
    if (entry.present) {
      restored[entry.key] = entry.value;
    } else {
      delete restored[entry.key];
    }
  }
  return restored;
}

function configRecord(value: Prisma.JsonValue): Record<string, JsonValue> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('RuntimeBindingConfig.configJson is not an object.');
  }
  return z.record(jsonValueSchema).parse(value);
}

function cloneJsonRecord(value: Record<string, JsonValue>): Record<string, JsonValue> {
  return JSON.parse(JSON.stringify(value)) as Record<string, JsonValue>;
}

function validateApprovedPlan(
  value: unknown,
  expectedPlanSha256: string,
  identity: RuntimeIdentity
): TopomareMfaRuntimeBindingConfigPlan {
  const plan = validatePlan(value);
  if (expectedPlanSha256 !== plan.planSha256) {
    throw new Error('The expected runtime-binding plan digest does not match.');
  }
  if (plan.bindingIdentitySha256 !== runtimeIdentitySha256(identity)) {
    throw new Error('The private runtime-binding plan targets another account runtime.');
  }
  return plan;
}

function validatePlan(value: unknown): TopomareMfaRuntimeBindingConfigPlan {
  const parsed = planSchema.parse(value);
  for (let index = 0; index < TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS.length; index += 1) {
    if (parsed.priorKeys[index]?.key !== TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS[index]) {
      throw new Error('The private runtime-binding plan does not contain the exact ordered key set.');
    }
  }
  const { planSha256: supplied, ...body } = parsed;
  if (planSha256(planBodySchema.parse(body)) !== supplied) {
    throw new Error('The private runtime-binding plan self-digest is invalid.');
  }
  if (
    parsed.rowPresent
      ? parsed.priorRestartRequirement === null
      : parsed.priorRestartRequirement !== null || parsed.priorImportedFromEnvAt !== null
  ) {
    throw new Error('The private runtime-binding plan row metadata is inconsistent.');
  }
  if (
    !parsed.rowPresent
    && (
      parsed.priorKeys.some((entry) => entry.present)
      || parsed.beforeConfigSha256 !== configSha256({})
    )
  ) {
    throw new Error('The private runtime-binding plan absent-row snapshot is inconsistent.');
  }
  return parsed;
}

function planSha256(body: z.infer<typeof planBodySchema>): string {
  return sha256Canonical(body);
}

function configSha256(config: Record<string, JsonValue>): string {
  return digestCanonical('wabp-runtime-binding-config-v1', config);
}

function runtimeIdentitySha256(identity: RuntimeIdentity): string {
  return digestCanonical('wabp-topomare-mfa-runtime-identity-v1', identity);
}

function digestCanonical(namespace: string, value: unknown): string {
  return createHash('sha256')
    .update(namespace, 'utf8')
    .update('\0', 'utf8')
    .update(canonicalJson(value), 'utf8')
    .digest('hex');
}

function preflightStageSha256(
  stage: string,
  previousStageSha256: string | null,
  evidence: unknown
): string {
  return digestCanonical(PREFLIGHT_STAGE_NAMESPACE, {
    stage,
    previousStageSha256,
    evidence
  });
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function prettyCanonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value), null, 2);
}

function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => compareUnicodeCodePoints(left, right))
      .map(([key, entry]) => [key, sortValue(entry)]));
  }
  return value;
}

function compareUnicodeCodePoints(left: string, right: string): number {
  const leftCodePoints = Array.from(left, (value) => value.codePointAt(0) as number);
  const rightCodePoints = Array.from(right, (value) => value.codePointAt(0) as number);
  const length = Math.min(leftCodePoints.length, rightCodePoints.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (leftCodePoints[index] as number) - (rightCodePoints[index] as number);
    if (difference !== 0) return difference;
  }
  return leftCodePoints.length - rightCodePoints.length;
}

function deepEqual(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function resultFor(
  plan: TopomareMfaRuntimeBindingConfigPlan,
  operation: SyncResultBody['operation'],
  outcome: SyncResultBody['outcome'],
  completedAt = new Date()
): SyncResult {
  const body: SyncResultBody = {
    schemaVersion: 1,
    kind: RESULT_KIND,
    operation,
    outcome,
    keyCount: TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS.length,
    planSha256: plan.planSha256,
    beforeConfigSha256: plan.beforeConfigSha256,
    afterConfigSha256: plan.afterConfigSha256,
    releaseReceiptSha256: plan.releaseEvidence.releaseReceiptSha256,
    completedAt: completedAt.toISOString()
  };
  return {
    ...body,
    resultSha256: sha256Canonical(body)
  };
}

function parseCli(argv: string[]): z.infer<typeof cliSchema> {
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag?.startsWith('--') || value === undefined || value.startsWith('--')) {
      throw new Error('Invalid runtime-binding config sync arguments.');
    }
    const key = flag.slice(2);
    if (!['mode', 'plan-file', 'expected-plan-sha256'].includes(key) || values[key] !== undefined) {
      throw new Error('Invalid runtime-binding config sync arguments.');
    }
    values[key] = value;
  }
  return cliSchema.parse({
    mode: values.mode,
    planFile: values['plan-file'],
    expectedPlanSha256: values['expected-plan-sha256']
  });
}

function assertProductionPlanPath(planFile: string): string {
  if (!isAbsolute(planFile) || normalize(planFile) !== planFile) {
    throw new Error('The private runtime-binding plan path is invalid.');
  }
  const normalizedRoot = resolve(PLAN_ROOT);
  if (dirname(planFile) !== normalizedRoot || !/^[A-Za-z0-9][A-Za-z0-9._-]{2,127}\.json$/u.test(planFile.slice(normalizedRoot.length + 1))) {
    throw new Error('The private runtime-binding plan path is outside its dedicated directory.');
  }
  return planFile;
}

function ensureProductionPlanDirectory(create: boolean): void {
  const base = dirname(PLAN_ROOT);
  const baseStat = lstatSync(base);
  if (
    !baseStat.isDirectory()
    || baseStat.isSymbolicLink()
    || (baseStat.mode & 0o022) !== 0
    || (process.getuid !== undefined && baseStat.uid !== process.getuid())
  ) {
    throw new Error('The runtime backup directory is unsafe.');
  }
  if (create) {
    try {
      mkdirSync(PLAN_ROOT, { mode: 0o700 });
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'EEXIST') throw error;
    }
  }
  const planRootStat = lstatSync(PLAN_ROOT);
  if (
    !planRootStat.isDirectory()
    || planRootStat.isSymbolicLink()
    || (planRootStat.mode & 0o777) !== 0o700
    || (process.getuid !== undefined && planRootStat.uid !== process.getuid())
  ) {
    throw new Error('The runtime-binding plan directory is unsafe.');
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

async function main(): Promise<void> {
  const input = parseCli(process.argv.slice(2));
  let result: SyncResult | NoSendPreflightResult;
  if (input.mode === 'preflight') {
    result = await runTopomareMfaNoSendPreflight({ db: prisma });
  } else if (input.mode === 'plan') {
    const planFile = assertProductionPlanPath(input.planFile as string);
    ensureProductionPlanDirectory(true);
    const release = validatedReleaseInput();
    const plan = await createTopomareMfaRuntimeBindingConfigPlan({ db: prisma, ...release });
    writePrivatePlan(planFile, plan);
    result = resultFor(plan, 'plan', 'changed');
  } else if (input.mode === 'apply') {
    const planFile = assertProductionPlanPath(input.planFile as string);
    ensureProductionPlanDirectory(false);
    const release = validatedReleaseInput();
    result = await applyTopomareMfaRuntimeBindingConfigPlan({
      db: prisma,
      ...release,
      plan: readPrivatePlan(planFile),
      expectedPlanSha256: input.expectedPlanSha256 as string
    });
  } else {
    const planFile = assertProductionPlanPath(input.planFile as string);
    ensureProductionPlanDirectory(false);
    const release = validatedReleaseInput();
    result = await rollbackTopomareMfaRuntimeBindingConfigPlan({
      db: prisma,
      identity: release.identity,
      releaseEvidence: release.releaseEvidence,
      plan: readPrivatePlan(planFile),
      expectedPlanSha256: input.expectedPlanSha256 as string
    });
  }
  process.stdout.write(`${canonicalJson(result)}\n`);
}

if (require.main === module) {
  void main()
    .catch(() => {
      process.stderr.write('Topomare MFA runtime configuration tool failed.\n');
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
