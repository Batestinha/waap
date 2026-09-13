import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import {
  FlowPromptStatus,
  FlowSessionStatus,
  PluginInstallationStatus,
  PluginRuntimeActivationState,
  Prisma,
  PrismaClient
} from '@prisma/client';
import { z } from 'zod';
import { PIWIGO_GALLERY_UPLOAD_FLOW_TYPE } from '../plugins/official/piwigo-gallery/flow';
import { PIWIGO_GALLERY_PLUGIN_ID, piwigoGalleryDatabases } from '../plugins/official/piwigo-gallery/manifest';
import {
  WORKSPACE_CONNECTOR_PLUGIN_ID,
  workspaceConnectorManifest
} from '../plugins/official/workspace-connector/manifest';
import {
  workspaceConnectorConfigSchema,
  type WorkspaceConnectorConfig
} from '../plugins/official/workspace-connector/config';
import { pluginDatabaseFilePath } from '../platform/pluginRuntime/runtime/pluginDatabase';

const TARGET_CAPABILITY = 'gallery.media.upload.v1';
const ACTIVATION_AUDIT_ACTION = 'piwigo-gallery.workspace-v2.cutover';
const ROLLBACK_AUDIT_ACTION = 'piwigo-gallery.workspace-v2.rollback';
const targetPluginVersion = workspaceConnectorManifest.version;
const legacyDatabase = piwigoGalleryDatabases[0]!;
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const idSchema = z.string().trim().min(1).max(512);
const canonicalUtcSecondsSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/).refine(
  (value) => !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().replace('.000Z', 'Z') === value,
  'timestamp must be canonical UTC seconds'
);
const modeSchema = z.enum([
  'preview',
  'plan-activate',
  'apply-activate',
  'check-activate',
  'plan-rollback',
  'apply-rollback',
  'check-rollback'
]);

const { values } = parseArgs({
  options: {
    mode: { type: 'string' },
    'expected-plan-sha256': { type: 'string' },
    'activation-plan-sha256': { type: 'string' },
    'activation-not-before': { type: 'string' },
    'activation-deadline': { type: 'string' }
  },
  strict: true,
  allowPositionals: false
});
const mode = modeSchema.parse(values.mode);
const expectedPlanSha256 = values['expected-plan-sha256'];
const activationPlanSha256 = values['activation-plan-sha256'];
if (mode.startsWith('apply-') && !sha256Schema.safeParse(expectedPlanSha256).success) {
  throw new Error('--expected-plan-sha256 is required for apply modes');
}
if ((mode.endsWith('rollback') || mode === 'check-activate') &&
    !sha256Schema.safeParse(activationPlanSha256).success) {
  throw new Error('--activation-plan-sha256 is required for checks and rollback');
}

const accountId = idSchema.parse(process.env.WHATSAPP_ACCOUNT_ID);
const runtimeBindingId = idSchema.parse(process.env.RUNTIME_BINDING_ID);
const pluginDatabaseDir = path.resolve(idSchema.parse(process.env.PLUGIN_DATABASE_DIR));
const mediaStorageDir = path.resolve(idSchema.parse(process.env.MEDIA_STORAGE_DIR));
const databaseFile = pluginDatabaseFilePath(
  pluginDatabaseDir,
  accountId,
  PIWIGO_GALLERY_PLUGIN_ID,
  legacyDatabase
);
const sqlite = new DatabaseSync(databaseFile);
sqlite.exec('PRAGMA foreign_keys = ON');
sqlite.exec('PRAGMA busy_timeout = 5000');
const prisma = new PrismaClient();

interface ActivationWindow {
  activationNotBefore: string;
  activationDeadline: string;
  rollbackUntil: string;
}

interface TargetScopeSnapshot {
  scopeId: string;
  existedBefore: boolean;
  enabledBefore: boolean;
  configBefore: WorkspaceConnectorConfig;
}

interface CutoverPlan {
  schemaVersion: 2;
  operation: 'legacy-piwigo-gallery-to-workspace-connector-v2';
  whatsAppAccountId: string;
  runtimeBindingId: string;
  activationWindow: ActivationWindow;
  sourcePlugin: { pluginId: string; enabledScopeIds: string[] };
  targetPlugin: { pluginId: string; version: string; scopeSnapshots: TargetScopeSnapshot[] };
  activeFlowSessionIds: string[];
  draftFlowSessionIds: string[];
  activeBatches: Array<{
    id: string;
    scopeId: string;
    status: 'collecting' | 'finalizing' | 'cancelled';
    mediaIds: string[];
  }>;
  actions: string[];
}

const ActivationAuditMetadataSchema = z.object({
  schemaVersion: z.literal(2),
  activationPlanSha256: sha256Schema,
  activationWindow: z.object({
    activationNotBefore: canonicalUtcSecondsSchema,
    activationDeadline: canonicalUtcSecondsSchema,
    rollbackUntil: canonicalUtcSecondsSchema
  }).strict(),
  sourceScopeIds: z.array(idSchema),
  targetScopeSnapshots: z.array(z.object({
    scopeId: idSchema,
    existedBefore: z.boolean(),
    enabledBefore: z.boolean(),
    configBefore: workspaceConnectorConfigSchema
  }).strict()),
  cancelledFlowSessionIds: z.array(idSchema),
  cancelledBatchIds: z.array(idSchema)
}).strict();
type ActivationAuditMetadata = z.infer<typeof ActivationAuditMetadataSchema>;

async function main(): Promise<void> {
  try {
    if (mode === 'preview') {
      const preview = await buildActivationPlan(prisma, sqlite, previewWindow());
      writeReceipt({ mode, applicable: false, preview });
      return;
    }
    await requireStoppedRuntime(prisma);
    if (mode === 'plan-activate' || mode === 'apply-activate') {
      const window = parseActivationWindow();
      if (mode === 'apply-activate') assertInsideActivationWindow(window);
      const plan = await buildActivationPlan(prisma, sqlite, window);
      if (plan.sourcePlugin.enabledScopeIds.length === 0) {
        throw new Error('No enabled legacy Gallery scopes were found for activation');
      }
      const planSha256 = digest(plan);
      if (mode === 'apply-activate') {
        if (planSha256 !== expectedPlanSha256) {
          throw new Error('Legacy Gallery cutover plan changed after approval');
        }
        const auditId = await applyActivation(prisma, sqlite, plan, planSha256);
        writeReceipt({
          schemaVersion: 2,
          kind: 'wabp-gallery-workspace-activation-receipt',
          planSha256,
          auditId,
          activationWindow: plan.activationWindow
        });
        return;
      }
      writeReceipt({ mode, planSha256, plan });
      return;
    }

    const activation = await loadActivation(prisma, activationPlanSha256!);
    if (mode === 'check-activate') {
      await assertActivatedState(prisma, activation);
      writeReceipt(checkReceipt('activation', activation));
      return;
    }
    if (mode === 'check-rollback') {
      await assertRolledBackState(prisma, activation);
      writeReceipt(checkReceipt('rollback', activation));
      return;
    }
    assertRollbackOpen(activation.activationWindow);
    const rollbackPlan = await buildRollbackPlan(prisma, activation);
    const planSha256 = digest(rollbackPlan);
    if (mode === 'plan-rollback') {
      writeReceipt({ mode, planSha256, plan: rollbackPlan });
      return;
    }
    if (mode === 'apply-rollback') {
      if (planSha256 !== expectedPlanSha256) {
        throw new Error('Legacy Gallery rollback plan changed after approval');
      }
      const auditId = await applyRollback(prisma, activation, planSha256);
      writeReceipt({
        schemaVersion: 2,
        kind: 'wabp-gallery-workspace-rollback-receipt',
        activationPlanSha256,
        planSha256,
        auditId,
        rollbackUntil: activation.activationWindow.rollbackUntil
      });
      return;
    }
  } finally {
    sqlite.close();
    await prisma.$disconnect();
  }
}

void main();

function writeReceipt(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function parseActivationWindow(): ActivationWindow {
  const activationNotBefore = canonicalUtcSecondsSchema.parse(values['activation-not-before']);
  const activationDeadline = canonicalUtcSecondsSchema.parse(values['activation-deadline']);
  const notBefore = Date.parse(activationNotBefore);
  const deadline = Date.parse(activationDeadline);
  const now = Date.now();
  if (deadline <= notBefore || deadline - notBefore > 2 * 60 * 60_000) {
    throw new Error('activation window must be positive and no longer than two hours');
  }
  if (deadline <= now || notBefore > now + 7 * 86400_000) {
    throw new Error('activation window must end in the future and begin within seven days');
  }
  return {
    activationNotBefore,
    activationDeadline,
    rollbackUntil: canonicalUtcSeconds(new Date(deadline + 7 * 86400_000))
  };
}

function previewWindow(): ActivationWindow {
  const now = new Date();
  const deadline = new Date(now.getTime() + 60 * 60_000);
  return {
    activationNotBefore: canonicalUtcSeconds(now),
    activationDeadline: canonicalUtcSeconds(deadline),
    rollbackUntil: canonicalUtcSeconds(new Date(deadline.getTime() + 7 * 86400_000))
  };
}

function canonicalUtcSeconds(value: Date): string {
  return value.toISOString().replace('.000Z', 'Z');
}

function assertInsideActivationWindow(window: ActivationWindow): void {
  const now = Date.now();
  if (now < Date.parse(window.activationNotBefore) || now > Date.parse(window.activationDeadline)) {
    throw new Error('activation apply is outside the reviewed activation window');
  }
}

function assertRollbackOpen(window: ActivationWindow): void {
  if (Date.now() > Date.parse(window.rollbackUntil)) {
    throw new Error('the reviewed rollback window has closed');
  }
}

async function requireStoppedRuntime(db: PrismaClient): Promise<void> {
  const freshnessCutoff = new Date(Date.now() - 120_000);
  const live = await db.pluginRuntimeActivation.findMany({
    where: {
      OR: [{ runtimeBindingId }, { whatsAppAccountId: accountId }],
      state: { in: [
        PluginRuntimeActivationState.LOADING,
        PluginRuntimeActivationState.ACTIVE,
        PluginRuntimeActivationState.DRAINING
      ] },
      heartbeatAt: { gte: freshnessCutoff }
    },
    select: { consumerKey: true, processInstanceId: true, state: true }
  });
  if (live.length > 0) {
    throw new Error(
      `Stop account runtimes and workers before Gallery cutover: ${live.map((row) => row.consumerKey).join(', ')}`
    );
  }
}

async function buildActivationPlan(
  db: PrismaClient,
  gallery: DatabaseSync,
  activationWindow: ActivationWindow
): Promise<CutoverPlan> {
  const [legacyInstallation, targetInstallation, sourceInstances, flows] = await Promise.all([
    db.pluginInstallation.findFirst({
      where: { pluginId: PIWIGO_GALLERY_PLUGIN_ID, status: PluginInstallationStatus.INSTALLED },
      orderBy: { updatedAt: 'desc' },
      select: { pluginId: true }
    }),
    db.pluginInstallation.findFirst({
      where: {
        pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID,
        version: targetPluginVersion,
        status: PluginInstallationStatus.INSTALLED
      },
      orderBy: { updatedAt: 'desc' },
      select: { pluginId: true, version: true }
    }),
    db.pluginInstance.findMany({
      where: {
        pluginId: PIWIGO_GALLERY_PLUGIN_ID,
        enabled: true,
        scope: { whatsAppAccountId: accountId }
      },
      orderBy: { scopeId: 'asc' },
      select: { scopeId: true }
    }),
    db.flowSession.findMany({
      where: {
        runtimeBindingId,
        flowType: PIWIGO_GALLERY_UPLOAD_FLOW_TYPE,
        status: FlowSessionStatus.ACTIVE
      },
      orderBy: { id: 'asc' },
      select: { id: true }
    })
  ]);
  if (!legacyInstallation) throw new Error('The legacy Piwigo Gallery plugin is not installed');
  if (!targetInstallation) {
    throw new Error(`Install ${WORKSPACE_CONNECTOR_PLUGIN_ID}@${targetPluginVersion} before cutover`);
  }
  const enabledScopeIds = sourceInstances.map((row) => row.scopeId);
  const targetInstances = enabledScopeIds.length === 0 ? [] : await db.pluginInstance.findMany({
    where: { pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID, scopeId: { in: enabledScopeIds } },
    orderBy: { scopeId: 'asc' },
    select: { scopeId: true, enabled: true, configJson: true }
  });
  const targetByScope = new Map(targetInstances.map((row) => [row.scopeId, row]));
  const targetScopeSnapshots = enabledScopeIds.map((scopeId): TargetScopeSnapshot => {
    const existing = targetByScope.get(scopeId);
    return {
      scopeId,
      existedBefore: existing !== undefined,
      enabledBefore: existing?.enabled ?? false,
      configBefore: workspaceConnectorConfigSchema.parse(existing?.configJson ?? {})
    };
  });
  const drafts = gallery.prepare(
    'SELECT flow_session_id FROM gallery_upload_drafts ORDER BY flow_session_id'
  ).all() as Array<{ flow_session_id: string }>;
  const batches = gallery.prepare(
    `SELECT DISTINCT batch.id, batch.scope_id, batch.status
       FROM gallery_upload_batches AS batch
       LEFT JOIN gallery_upload_batch_files AS file ON file.batch_id = batch.id
      WHERE batch.status IN ('collecting', 'finalizing')
         OR (batch.status = 'cancelled' AND file.cleanup_pending = 1)
      ORDER BY batch.id`
  ).all() as Array<{
    id: string;
    scope_id: string;
    status: 'collecting' | 'finalizing' | 'cancelled';
  }>;
  const activeBatches = batches.map((batch) => ({
    id: batch.id,
    scopeId: batch.scope_id,
    status: batch.status,
    mediaIds: (gallery.prepare(
      `SELECT media_id FROM gallery_upload_batch_files
        WHERE batch_id = ? AND (? <> 'cancelled' OR cleanup_pending = 1)
        ORDER BY media_id`
    ).all(batch.id, batch.status) as Array<{ media_id: string }>).map((file) => file.media_id)
  }));
  const actions: string[] = [];
  if (flows.length > 0) actions.push('cancel-active-flow-sessions');
  if (drafts.length > 0) actions.push('discard-legacy-drafts');
  if (activeBatches.some((batch) => batch.status !== 'cancelled')) actions.push('cancel-legacy-batches');
  if (activeBatches.some((batch) => batch.mediaIds.length > 0)) actions.push('delete-legacy-staged-media');
  if (enabledScopeIds.length > 0) {
    actions.push('enable-workspace-connector-scopes', 'disable-legacy-gallery-scopes');
  }
  return {
    schemaVersion: 2,
    operation: 'legacy-piwigo-gallery-to-workspace-connector-v2',
    whatsAppAccountId: accountId,
    runtimeBindingId,
    activationWindow,
    sourcePlugin: { pluginId: PIWIGO_GALLERY_PLUGIN_ID, enabledScopeIds },
    targetPlugin: {
      pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID,
      version: targetInstallation.version,
      scopeSnapshots: targetScopeSnapshots
    },
    activeFlowSessionIds: flows.map((row) => row.id),
    draftFlowSessionIds: drafts.map((row) => row.flow_session_id),
    activeBatches,
    actions
  };
}

async function applyActivation(
  db: PrismaClient,
  gallery: DatabaseSync,
  plan: CutoverPlan,
  planSha256: string
): Promise<string> {
  const now = new Date().toISOString();
  gallery.exec('BEGIN IMMEDIATE');
  try {
    for (const batch of plan.activeBatches) {
      if (batch.status !== 'cancelled') {
        const changed = gallery.prepare(
          `UPDATE gallery_upload_batches
              SET status = 'cancelled', updated_at = ?, deadline_generation = deadline_generation + 1,
                  version = version + 1, finalization_claim_id = NULL,
                  finalization_claimed_at = NULL, finalization_claim_expires_at = NULL
            WHERE id = ? AND scope_id = ? AND status = ?`
        ).run(now, batch.id, batch.scopeId, batch.status);
        if (changed.changes !== 1) throw new Error(`Legacy Gallery batch changed: ${batch.id}`);
        gallery.prepare(
          `UPDATE gallery_upload_batch_files
              SET cleanup_pending = 1, cleanup_completed_at = NULL
            WHERE batch_id = ?`
        ).run(batch.id);
        gallery.prepare('DELETE FROM gallery_active_batch_identities WHERE batch_id = ?').run(batch.id);
      }
    }
    for (const flowSessionId of plan.draftFlowSessionIds) {
      const changed = gallery.prepare(
        'DELETE FROM gallery_upload_drafts WHERE flow_session_id = ?'
      ).run(flowSessionId);
      if (changed.changes !== 1) throw new Error(`Legacy Gallery draft changed: ${flowSessionId}`);
    }
    gallery.exec('COMMIT');
  } catch (error) {
    gallery.exec('ROLLBACK');
    throw error;
  }

  for (const batch of plan.activeBatches) {
    for (const mediaId of batch.mediaIds) await deleteStagedMedia(mediaId);
    gallery.prepare(
      `UPDATE gallery_upload_batch_files
          SET cleanup_pending = 0, cleanup_completed_at = ?
        WHERE batch_id = ?`
    ).run(now, batch.id);
  }

  return db.$transaction(async (transaction) => {
    if (plan.activeFlowSessionIds.length > 0) {
      await transaction.flowPrompt.updateMany({
        where: {
          flowSessionId: { in: plan.activeFlowSessionIds },
          status: { in: [FlowPromptStatus.PENDING_DELIVERY, FlowPromptStatus.OPEN] }
        },
        data: { status: FlowPromptStatus.CANCELLED }
      });
      const cancelled = await transaction.flowSession.updateMany({
        where: {
          id: { in: plan.activeFlowSessionIds },
          runtimeBindingId,
          flowType: PIWIGO_GALLERY_UPLOAD_FLOW_TYPE,
          status: FlowSessionStatus.ACTIVE
        },
        data: { status: FlowSessionStatus.CANCELLED }
      });
      if (cancelled.count !== plan.activeFlowSessionIds.length) {
        throw new Error('Legacy Gallery flow sessions changed during apply');
      }
    }
    for (const snapshot of plan.targetPlugin.scopeSnapshots) {
      const config = activatedConfig(snapshot.configBefore);
      await transaction.pluginInstance.upsert({
        where: { pluginId_scopeId: { pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID, scopeId: snapshot.scopeId } },
        create: {
          pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID,
          scopeId: snapshot.scopeId,
          enabled: true,
          configJson: config as Prisma.InputJsonValue
        },
        update: { enabled: true, configJson: config as Prisma.InputJsonValue }
      });
    }
    const disabled = await transaction.pluginInstance.updateMany({
      where: {
        pluginId: PIWIGO_GALLERY_PLUGIN_ID,
        scopeId: { in: plan.sourcePlugin.enabledScopeIds },
        enabled: true
      },
      data: { enabled: false }
    });
    if (disabled.count !== plan.sourcePlugin.enabledScopeIds.length) {
      throw new Error('Legacy Gallery scope state changed during apply');
    }
    const audit = await transaction.auditLog.create({
      data: {
        action: ACTIVATION_AUDIT_ACTION,
        targetJson: {
          whatsAppAccountId: accountId,
          runtimeBindingId,
          sourcePluginId: PIWIGO_GALLERY_PLUGIN_ID,
          targetPluginId: WORKSPACE_CONNECTOR_PLUGIN_ID
        },
        metadataJson: {
          schemaVersion: 2,
          activationPlanSha256: planSha256,
          activationWindow: plan.activationWindow,
          sourceScopeIds: plan.sourcePlugin.enabledScopeIds,
          targetScopeSnapshots: plan.targetPlugin.scopeSnapshots,
          cancelledFlowSessionIds: plan.activeFlowSessionIds,
          cancelledBatchIds: plan.activeBatches.map((batch) => batch.id)
        } as unknown as Prisma.InputJsonValue
      },
      select: { id: true }
    });
    return audit.id;
  });
}

async function loadActivation(db: PrismaClient, planSha256: string): Promise<ActivationAuditMetadata> {
  const candidates = await db.auditLog.findMany({
    where: { action: ACTIVATION_AUDIT_ACTION },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 100,
    select: { targetJson: true, metadataJson: true }
  });
  for (const candidate of candidates) {
    const target = z.object({
      whatsAppAccountId: z.literal(accountId),
      runtimeBindingId: z.literal(runtimeBindingId)
    }).passthrough().safeParse(candidate.targetJson);
    const metadata = ActivationAuditMetadataSchema.safeParse(candidate.metadataJson);
    if (target.success && metadata.success && metadata.data.activationPlanSha256 === planSha256) {
      return metadata.data;
    }
  }
  throw new Error('The requested Gallery activation audit was not found for this account and binding');
}

function activatedConfig(before: WorkspaceConnectorConfig): WorkspaceConnectorConfig {
  return workspaceConnectorConfigSchema.parse({
    ...before,
    enabled: true,
    allowedCapabilities: [...new Set([...before.allowedCapabilities, TARGET_CAPABILITY])].sort()
  });
}

async function assertActivatedState(db: PrismaClient, activation: ActivationAuditMetadata): Promise<void> {
  const installation = await db.pluginInstallation.findFirst({
    where: {
      pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID,
      version: targetPluginVersion,
      status: PluginInstallationStatus.INSTALLED
    },
    select: { id: true }
  });
  if (!installation) {
    throw new Error(`Workspace connector ${targetPluginVersion} is not installed`);
  }
  const legacy = await db.pluginInstance.findMany({
    where: { pluginId: PIWIGO_GALLERY_PLUGIN_ID, scopeId: { in: activation.sourceScopeIds } },
    select: { scopeId: true, enabled: true }
  });
  const legacyByScope = new Map(legacy.map((row) => [row.scopeId, row]));
  const targets = await db.pluginInstance.findMany({
    where: { pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID, scopeId: { in: activation.sourceScopeIds } },
    select: { scopeId: true, enabled: true, configJson: true }
  });
  const targetByScope = new Map(targets.map((row) => [row.scopeId, row]));
  for (const snapshot of activation.targetScopeSnapshots) {
    if (legacyByScope.get(snapshot.scopeId)?.enabled !== false) {
      throw new Error(`Legacy Gallery scope is not disabled: ${snapshot.scopeId}`);
    }
    const target = targetByScope.get(snapshot.scopeId);
    if (!target?.enabled || JSON.stringify(workspaceConnectorConfigSchema.parse(target.configJson)) !==
      JSON.stringify(activatedConfig(snapshot.configBefore))) {
      throw new Error(`Workspace Gallery scope differs from the activation receipt: ${snapshot.scopeId}`);
    }
  }
}

async function buildRollbackPlan(db: PrismaClient, activation: ActivationAuditMetadata): Promise<object> {
  await assertActivatedState(db, activation);
  return {
    schemaVersion: 2,
    operation: 'workspace-connector-v2-to-legacy-piwigo-gallery',
    whatsAppAccountId: accountId,
    runtimeBindingId,
    activationPlanSha256: activation.activationPlanSha256,
    rollbackUntil: activation.activationWindow.rollbackUntil,
    sourceScopeIds: activation.sourceScopeIds,
    targetScopeSnapshots: activation.targetScopeSnapshots,
    actions: ['restore-workspace-connector-scopes', 'enable-legacy-gallery-scopes']
  };
}

async function applyRollback(
  db: PrismaClient,
  activation: ActivationAuditMetadata,
  rollbackPlanSha256: string
): Promise<string> {
  await assertActivatedState(db, activation);
  return db.$transaction(async (transaction) => {
    for (const snapshot of activation.targetScopeSnapshots) {
      if (snapshot.existedBefore) {
        await transaction.pluginInstance.update({
          where: {
            pluginId_scopeId: { pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID, scopeId: snapshot.scopeId }
          },
          data: {
            enabled: snapshot.enabledBefore,
            configJson: snapshot.configBefore as Prisma.InputJsonValue
          }
        });
      } else {
        const removed = await transaction.pluginInstance.deleteMany({
          where: { pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID, scopeId: snapshot.scopeId }
        });
        if (removed.count !== 1) throw new Error(`Workspace scope changed during rollback: ${snapshot.scopeId}`);
      }
    }
    const enabled = await transaction.pluginInstance.updateMany({
      where: { pluginId: PIWIGO_GALLERY_PLUGIN_ID, scopeId: { in: activation.sourceScopeIds }, enabled: false },
      data: { enabled: true }
    });
    if (enabled.count !== activation.sourceScopeIds.length) {
      throw new Error('Legacy Gallery scope state changed during rollback');
    }
    const audit = await transaction.auditLog.create({
      data: {
        action: ROLLBACK_AUDIT_ACTION,
        targetJson: { whatsAppAccountId: accountId, runtimeBindingId },
        metadataJson: {
          schemaVersion: 2,
          activationPlanSha256: activation.activationPlanSha256,
          rollbackPlanSha256,
          restoredScopeIds: activation.sourceScopeIds,
          rollbackUntil: activation.activationWindow.rollbackUntil
        }
      },
      select: { id: true }
    });
    return audit.id;
  });
}

async function assertRolledBackState(db: PrismaClient, activation: ActivationAuditMetadata): Promise<void> {
  const legacy = await db.pluginInstance.findMany({
    where: { pluginId: PIWIGO_GALLERY_PLUGIN_ID, scopeId: { in: activation.sourceScopeIds } },
    select: { scopeId: true, enabled: true }
  });
  const legacyByScope = new Map(legacy.map((row) => [row.scopeId, row]));
  const targets = await db.pluginInstance.findMany({
    where: { pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID, scopeId: { in: activation.sourceScopeIds } },
    select: { scopeId: true, enabled: true, configJson: true }
  });
  const targetByScope = new Map(targets.map((row) => [row.scopeId, row]));
  for (const snapshot of activation.targetScopeSnapshots) {
    if (legacyByScope.get(snapshot.scopeId)?.enabled !== true) {
      throw new Error(`Legacy Gallery scope is not restored: ${snapshot.scopeId}`);
    }
    const target = targetByScope.get(snapshot.scopeId);
    if (!snapshot.existedBefore && target !== undefined) {
      throw new Error(`Workspace scope created by activation still exists: ${snapshot.scopeId}`);
    }
    if (snapshot.existedBefore && (!target || target.enabled !== snapshot.enabledBefore ||
      JSON.stringify(workspaceConnectorConfigSchema.parse(target.configJson)) !== JSON.stringify(snapshot.configBefore))) {
      throw new Error(`Workspace scope pre-state is not restored: ${snapshot.scopeId}`);
    }
  }
}

function checkReceipt(
  state: 'activation' | 'rollback',
  activation: ActivationAuditMetadata
): object {
  return {
    schemaVersion: 2,
    kind: `wabp-gallery-workspace-${state}-check-receipt`,
    activationPlanSha256: activation.activationPlanSha256,
    checkedScopeIds: activation.sourceScopeIds,
    outcome: 'passed',
    checkedAt: new Date().toISOString()
  };
}

async function deleteStagedMedia(mediaId: string): Promise<void> {
  const safeMediaId = z.string().uuid().parse(mediaId);
  const pluginDirectory = path.join(mediaStorageDir, 'plugin-staging', PIWIGO_GALLERY_PLUGIN_ID);
  await Promise.all([
    rm(path.join(pluginDirectory, `${safeMediaId}.bin`), { force: true }),
    rm(path.join(pluginDirectory, `${safeMediaId}.json`), { force: true })
  ]);
}
