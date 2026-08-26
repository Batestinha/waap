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
import { PIWIGO_GALLERY_PLUGIN_ID } from '../plugins/official/piwigo-gallery/manifest';
import { WORKSPACE_CONNECTOR_PLUGIN_ID } from '../plugins/official/workspace-connector/manifest';
import { workspaceConnectorConfigSchema } from '../plugins/official/workspace-connector/config';
import { pluginDatabaseFilePath } from '../platform/pluginRuntime/runtime/pluginDatabase';
import { piwigoGalleryDatabases } from '../plugins/official/piwigo-gallery/manifest';

const TARGET_CAPABILITY = 'gallery.media.upload.v1';
const targetPluginVersion = '0.4.0';
const legacyDatabase = piwigoGalleryDatabases[0]!;
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const idSchema = z.string().trim().min(1).max(512);

const { values } = parseArgs({
  options: {
    mode: { type: 'string' },
    'expected-plan-sha256': { type: 'string' }
  },
  strict: true,
  allowPositionals: false
});
if (
  !['plan', 'apply', 'check'].includes(values.mode ?? '')
  || (values.mode === 'apply' && !sha256Schema.safeParse(values['expected-plan-sha256']).success)
) {
  throw new Error(
    'usage: npm run gallery:workspace-cutover -- --mode plan|apply|check ' +
    '[--expected-plan-sha256 SHA256]'
  );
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

async function main(): Promise<void> {
  try {
    await requireStoppedRuntime(prisma);
    const plan = await buildPlan(prisma, sqlite);
    const planSha256 = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
    if (values.mode === 'check') {
      if (plan.actions.length !== 0) {
        throw new Error(`Legacy Gallery cutover is incomplete: ${plan.actions.join(', ')}`);
      }
    } else if (values.mode === 'apply') {
      if (planSha256 !== values['expected-plan-sha256']) {
        throw new Error('Legacy Gallery cutover plan changed after approval');
      }
      await applyPlan(prisma, sqlite, plan, planSha256);
    }
    process.stdout.write(`${JSON.stringify({ mode: values.mode, planSha256, ...plan })}\n`);
  } finally {
    sqlite.close();
    await prisma.$disconnect();
  }
}

void main();

async function requireStoppedRuntime(db: PrismaClient): Promise<void> {
  const freshnessCutoff = new Date(Date.now() - 120_000);
  const live = await db.pluginRuntimeActivation.findMany({
    where: {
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

interface CutoverPlan {
  schemaVersion: 1;
  operation: 'legacy-piwigo-gallery-to-workspace-connector-v2';
  whatsAppAccountId: string;
  runtimeBindingId: string;
  sourcePlugin: { pluginId: string; enabledScopeIds: string[] };
  targetPlugin: { pluginId: string; version: string; enabledScopeIds: string[] };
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

async function buildPlan(db: PrismaClient, gallery: DatabaseSync): Promise<CutoverPlan> {
  const [legacyInstallation, targetInstallation, sourceInstances, targetInstances, flows] = await Promise.all([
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
    db.pluginInstance.findMany({
      where: {
        pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID,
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
  const targetScopeIds = targetInstances.map((row) => row.scopeId);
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
  if (activeBatches.some((batch) => batch.status !== 'cancelled')) {
    actions.push('cancel-legacy-batches');
  }
  if (activeBatches.some((batch) => batch.mediaIds.length > 0)) {
    actions.push('delete-legacy-staged-media');
  }
  if (enabledScopeIds.some((scopeId) => !targetScopeIds.includes(scopeId))) {
    actions.push('enable-workspace-connector-scopes');
  }
  if (enabledScopeIds.length > 0) actions.push('disable-legacy-gallery-scopes');
  return {
    schemaVersion: 1,
    operation: 'legacy-piwigo-gallery-to-workspace-connector-v2',
    whatsAppAccountId: accountId,
    runtimeBindingId,
    sourcePlugin: { pluginId: PIWIGO_GALLERY_PLUGIN_ID, enabledScopeIds },
    targetPlugin: {
      pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID,
      version: targetInstallation.version,
      enabledScopeIds: targetScopeIds
    },
    activeFlowSessionIds: flows.map((row) => row.id),
    draftFlowSessionIds: drafts.map((row) => row.flow_session_id),
    activeBatches,
    actions
  };
}

async function applyPlan(
  db: PrismaClient,
  gallery: DatabaseSync,
  plan: CutoverPlan,
  planSha256: string
): Promise<void> {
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

  await db.$transaction(async (transaction) => {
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
    for (const scopeId of plan.sourcePlugin.enabledScopeIds) {
      const currentTarget = await transaction.pluginInstance.findUnique({
        where: { pluginId_scopeId: { pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID, scopeId } },
        select: { configJson: true }
      });
      const existing = workspaceConnectorConfigSchema.parse(currentTarget?.configJson ?? {});
      const config = workspaceConnectorConfigSchema.parse({
        ...existing,
        enabled: true,
        allowedCapabilities: [...new Set([...existing.allowedCapabilities, TARGET_CAPABILITY])].sort()
      });
      await transaction.pluginInstance.upsert({
        where: { pluginId_scopeId: { pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID, scopeId } },
        create: {
          pluginId: WORKSPACE_CONNECTOR_PLUGIN_ID,
          scopeId,
          enabled: true,
          configJson: config as Prisma.InputJsonValue
        },
        update: { enabled: true, configJson: config as Prisma.InputJsonValue }
      });
    }
    await transaction.pluginInstance.updateMany({
      where: {
        pluginId: PIWIGO_GALLERY_PLUGIN_ID,
        scopeId: { in: plan.sourcePlugin.enabledScopeIds },
        enabled: true
      },
      data: { enabled: false }
    });
    await transaction.auditLog.create({
      data: {
        action: 'piwigo-gallery.workspace-v2.cutover',
        targetJson: {
          whatsAppAccountId: accountId,
          runtimeBindingId,
          sourcePluginId: PIWIGO_GALLERY_PLUGIN_ID,
          targetPluginId: WORKSPACE_CONNECTOR_PLUGIN_ID
        },
        metadataJson: {
          planSha256,
          cancelledFlowSessionIds: plan.activeFlowSessionIds,
          cancelledBatchIds: plan.activeBatches.map((batch) => batch.id),
          migratedScopeIds: plan.sourcePlugin.enabledScopeIds
        }
      }
    });
  });
}

async function deleteStagedMedia(mediaId: string): Promise<void> {
  const safeMediaId = z.string().uuid().parse(mediaId);
  const pluginDirectory = path.join(
    mediaStorageDir,
    'plugin-staging',
    PIWIGO_GALLERY_PLUGIN_ID
  );
  await Promise.all([
    rm(path.join(pluginDirectory, `${safeMediaId}.bin`), { force: true }),
    rm(path.join(pluginDirectory, `${safeMediaId}.json`), { force: true })
  ]);
}
