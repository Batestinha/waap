import { Prisma, type PrismaClient } from '@prisma/client';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { pluginDatabaseFilePath } from '../runtime/pluginDatabase';
import { PLUGIN_CORE_API_VERSION } from '../coreApiVersion';
import { migrateWorkspaceRuntimeOwner } from './officialPluginIdMigration';
import { packageManifestToStoredManifest } from './pluginPackageManifest';
import type { PreparedPluginPackage } from './pluginPackageSource';
import { PluginRuntimeLoader } from './pluginRuntimeLoader';
import { archiveId, calendarId, connectorId, managerId, moveWorkspaceStagedMedia, piwigoId, splitWorkspaceConfig } from './workspacePluginCutover';
import { validateWorkspaceOwners, workspaceCapabilitySchema } from '../../../../packages/plugin-sdk/src/workspace-capabilities';

const releaseIds = [managerId, calendarId, piwigoId, archiveId];
const receiptAction = 'plugin.workspace-split.activate';
const asJson = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value));
const object = (value: unknown): Record<string, unknown> => z.record(z.unknown()).parse(value);
export interface WorkspaceCutoverAccount {
  accountId: string;
  archiveScopeIds: readonly string[];
  mediaRoot: string;
  pluginDatabaseDir: string;
}
type Tx = Prisma.TransactionClient;

async function requireStopped(tx: Tx) {
  const live = await tx.pluginRuntimeActivation.findFirst({
    where: { state: { in: ['ACTIVE', 'LOADING', 'DRAINING'] } }, select: { consumerKey: true }
  });
  if (live) throw new Error(`Drain the WABP plugin runtime before cutover: ${live.consumerKey}`);
}

function packageData(p: PreparedPluginPackage, defaultMessages: Record<string, string> = {}) {
  const m = p.packageManifest;
  return {
    pluginId: m.pluginId, version: m.version, sourceKind: p.sourceKind, sourceUri: p.sourceUri,
    installedPath: p.packageDir, checksumSha256: p.checksumSha256, trustLevel: p.trustLevel,
    packageName: p.packageName ?? null, manifestJson: asJson({ ...packageManifestToStoredManifest(m), defaultMessages }),
    packageManifestJson: asJson(m), compatibilityJson: asJson({ coreApiVersion: PLUGIN_CORE_API_VERSION,
      coreApiRange: m.coreApiRange, compatible: true }), dependencyJson: asJson(m.dependencies), dataVersion: m.dataVersion ?? null
  };
}

export function verifyStandaloneGalleryDrain(databasePath: string): void {
  const gallery = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const work = gallery.prepare(`SELECT EXISTS(SELECT 1 FROM gallery_upload_drafts)
      OR EXISTS(SELECT 1 FROM gallery_upload_batches WHERE status IN ('collecting','finalizing'))
      OR EXISTS(SELECT 1 FROM gallery_album_announcements WHERE status='pending') AS pending`).get();
    if (work?.pending !== 0) throw new Error('Finish outstanding Gallery uploads and callbacks before upgrading Piwigo.');
  } finally { gallery.close(); }
}

export interface StandaloneGalleryTarget {
  installationId: string; maximumFileBytes: number; inactivitySeconds: number; announcementDelaySeconds: number;
  announcementsEnabled: boolean; announcementTarget: { chatId: string; scopeId: string } | null;
  announcementTemplate: string; albumHintsEnabled: boolean; albumHintText: string;
}

export function mapStandaloneGallery(config: Record<string, unknown>, target: StandaloneGalleryTarget) {
  const max = Number(config.maxFileBytes ?? 0);
  const announcements = config.newAlbumAnnouncementsEnabled === true;
  const hint = String(config.mediaDumpDocumentsHint ?? '');
  if (target.inactivitySeconds !== Number(config.autoFinalizeMinutes ?? 30) * 60 ||
    (announcements && (!target.announcementsEnabled || !target.announcementTarget ||
      target.announcementTarget.chatId !== config.announcementGroupWid ||
      target.announcementTemplate !== (config.newAlbumAnnouncementTemplate ?? '') ||
      target.announcementDelaySeconds !== Number(config.newAlbumAnnouncementDelayMinutes ?? 120) * 60)) ||
    (hint && (!target.albumHintsEnabled || target.albumHintText !== hint))) {
    throw new Error('Map the standalone timers, hint and announcement settings at the Workspace endpoint before upgrading.');
  }
  return { uploadsEnabled: config.enabled === true && object(config.access ?? {}).allowScopeMemberUploads === true,
    albumHintsEnabled: Boolean(hint), announcementsEnabled: announcements,
    maximumFileBytes: max > 0 ? Math.min(target.maximumFileBytes, max) : target.maximumFileBytes };
}

export async function activateWorkspaceSplit(db: PrismaClient, accounts: WorkspaceCutoverAccount[], packages: PreparedPluginPackage[],
  standalone?: { verifyEndpoint(account: WorkspaceCutoverAccount): Promise<StandaloneGalleryTarget> }) {
  const ids = packages.map(p => p.packageManifest.pluginId);
  if (!isDeepStrictEqual([...ids].sort(), [...releaseIds].sort())) throw new Error('The cutover needs the four app-owned releases.');
  const loader = new PluginRuntimeLoader({ db, policy: { allowLocalDev: false, allowUnverifiedLoad: false } });
  const manifests: import('../manifest').PluginManifest[] = [];
  for (const p of packages) {
    if (p.sourceKind !== 'ARCHIVE' || !['OFFICIAL','VERIFIED'].includes(p.trustLevel)) throw new Error('A verified immutable archive is required.');
    const loaded = await loader.loadInstallation({ ...packageData(p), packageManifestJson: asJson(p.packageManifest) as Prisma.JsonValue, status: 'INSTALLED' });
    if (!loaded) throw new Error('Workspace package is incompatible with this WABP runtime.');
    manifests.push(loaded.plugin.manifest);
  }
  validateWorkspaceOwners(manifests);
  const roots = [...new Set(accounts.map(a => a.mediaRoot))];
  const receiptId = await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(6114027, 1)`;
    await requireStopped(tx);
    const others = await tx.pluginInstallation.findMany({ where: { status: 'INSTALLED', pluginId: { notIn: [connectorId, ...releaseIds] } } });
    validateWorkspaceOwners([...manifests, ...others.map(row => {
      const m = object(row.manifestJson);
      return { pluginId: row.pluginId, commands: z.array(z.string()).parse(m.commands ?? []),
        workspaceCapabilities: z.array(workspaceCapabilitySchema).optional().parse(m.workspaceCapabilities) };
    })]);
    const previous = await tx.pluginInstallation.findMany({ where: { pluginId: { in: [connectorId, ...releaseIds] }, status: 'INSTALLED' } });
    const old = previous.find(row => row.pluginId === connectorId);
    if (!old || previous.some(row => ![connectorId, piwigoId].includes(row.pluginId)) ||
      previous.filter(row => row.pluginId === connectorId).length !== 1) throw new Error('Expected one active legacy connector before cutover.');
    const legacyPiwigo = previous.find(row => row.pluginId === piwigoId);
    const scopes = await tx.pluginInstance.findMany({ where: { pluginId: { in: [connectorId, piwigoId] } },
      include: { scope: { select: { whatsAppAccountId: true, kind: true } } } });
    const identities = await tx.pluginIdentityConfig.findMany({ where: { pluginId: connectorId } });
    const accountIds = accounts.map(item => item.accountId);
    const deployed = await tx.whatsAppAccount.findMany({ select: { id: true } });
    if (new Set(accountIds).size !== accounts.length || deployed.length !== accounts.length || deployed.some(item => !accountIds.includes(item.id))) {
      throw new Error('Supply the media root and archive allowlist for every account sharing this installation ledger.');
    }
    const stagedIds: string[] = [];
    const createdInstances: string[] = [];
    const oldSettings = scopes.map(row => ({ id: row.id, config: row.configJson, enabled: row.enabled }));
    const targets = new Map<string, StandaloneGalleryTarget>();
    if (legacyPiwigo) {
      if (!standalone || !legacyPiwigo.version.startsWith('0.')) throw new Error('Verify the active standalone Piwigo installation before cutover.');
      for (const account of accounts.filter(item => scopes.some(s => s.pluginId === piwigoId && s.scope.whatsAppAccountId === item.accountId))) {
        const declaration = packages.find(p => p.packageManifest.pluginId === piwigoId)!.packageManifest.databases.find(d => d.name === 'gallery')!;
        verifyStandaloneGalleryDrain(pluginDatabaseFilePath(account.pluginDatabaseDir, account.accountId, piwigoId, declaration));
        targets.set(account.accountId, await standalone.verifyEndpoint(account));
      }
    }
    for (const row of scopes.filter(row => row.pluginId === connectorId)) {
      const account = accounts.find(item => item.accountId === row.scope.whatsAppAccountId)!;
      const split = splitWorkspaceConfig(object(row.configJson));
      await tx.pluginInstance.update({ where: { id: row.id }, data: { configJson: asJson(split.manager) } });
      const exposed = row.enabled && row.scope.kind !== 'GLOBAL' && account.archiveScopeIds.includes(row.scopeId);
      const appRows = [[calendarId, split.calendar], [piwigoId, split.piwigo], [archiveId, exposed ? { externalAccess: true } : undefined]] as const;
      for (const [pluginId, settings] of appRows) {
        if (!settings || (pluginId === piwigoId && legacyPiwigo && scopes.some(s => s.pluginId === piwigoId && s.scopeId === row.scopeId))) continue;
        const where = { pluginId_scopeId: { pluginId, scopeId: row.scopeId } };
        const prior = await tx.pluginInstance.findUnique({ where });
        if (prior && !oldSettings.some(s => s.id === prior.id)) oldSettings.push({ id: prior.id, enabled: prior.enabled, config: prior.configJson });
        const values = { enabled: row.enabled, configJson: asJson({ ...object(prior?.configJson ?? {}), ...settings }) };
        const saved = await tx.pluginInstance.upsert({ where, create: { pluginId, scopeId: row.scopeId, ...values }, update: values });
        if (!prior) createdInstances.push(saved.id);
      }
    }
    for (const row of scopes.filter(row => row.pluginId === piwigoId && legacyPiwigo)) {
      const mapped = mapStandaloneGallery(object(row.configJson), targets.get(row.scope.whatsAppAccountId)!);
      await tx.pluginInstance.update({ where: { id: row.id }, data: { configJson: asJson(mapped) } });
    }
    for (const row of identities) {
      const split = splitWorkspaceConfig(object(row.configJson));
      await tx.pluginIdentityConfig.update({ where: { id: row.id }, data: { configJson: asJson(split.manager) } });
      for (const [pluginId, settings] of [[calendarId, split.calendar], [piwigoId, split.piwigo]] as const) {
        if (!settings) continue;
        const where = { pluginId, whatsAppAccountId: row.whatsAppAccountId, scopeId: row.scopeId, identityId: row.identityId };
        if (!await tx.pluginIdentityConfig.findFirst({ where })) await tx.pluginIdentityConfig.create({ data: { ...where, configJson: asJson(settings) } });
      }
    }
    await migrateWorkspaceRuntimeOwner(tx);
    // Keep the exact prior installations and artifacts available for rollback.
    for (const row of previous) await tx.pluginInstallation.update({ where: { id: row.id }, data: { status: 'REMOVED', removedAt: new Date() } });
    for (const p of packages) stagedIds.push((await tx.pluginInstallation.create({ data: packageData(p, manifests.find(m => m.pluginId === p.packageManifest.pluginId)!.defaultMessages) })).id);
    for (const root of roots) await moveWorkspaceStagedMedia(root, false, true);
    const receipt = await tx.auditLog.create({ data: { action: receiptAction, metadataJson: asJson({
      previous: previous.map(row => row.id), stagedIds, oldSettings, createdInstances, identities: identities.map(row => ({ id: row.id, config: row.configJson })),
      roots
    }) } });
    return receipt.id;
  }, { timeout: 120_000, isolationLevel: 'Serializable' });
  for (const root of roots) await moveWorkspaceStagedMedia(root);
  return receiptId;
}

export async function rollbackWorkspaceSplit(db: PrismaClient, receiptId: string) {
  const roots = await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(6114027, 1)`;
    await requireStopped(tx);
    const receipt = await tx.auditLog.findUniqueOrThrow({ where: { id: receiptId } });
    if (receipt.action !== receiptAction) throw new Error('Expected an Integration Manager activation receipt.');
    const snapshot = z.object({ previous: z.array(z.string()), stagedIds: z.array(z.string()), roots: z.array(z.string()),
      createdInstances: z.array(z.string()), oldSettings: z.array(z.object({ id: z.string(), enabled: z.boolean(), config: z.record(z.unknown()) })),
      identities: z.array(z.object({ id: z.string(), config: z.record(z.unknown()) })) }).parse(receipt.metadataJson);
    const active = await tx.pluginInstallation.findMany({ where: { status: 'INSTALLED', pluginId: { in: releaseIds } }, select: { id: true } });
    if (!isDeepStrictEqual(active.map(i => i.id).sort(), snapshot.stagedIds.sort())) throw new Error('Active package set changed after cutover.');
    // Move current state, including receipts and locks created after activation, back to the old owner.
    await migrateWorkspaceRuntimeOwner(tx, true);
    await tx.pluginInstance.updateMany({ where: { id: { in: snapshot.createdInstances } }, data: { enabled: false } });
    for (const row of snapshot.oldSettings) await tx.pluginInstance.update({ where: { id: row.id }, data: { configJson: asJson(row.config), enabled: row.enabled } });
    for (const row of snapshot.identities) await tx.pluginIdentityConfig.update({ where: { id: row.id }, data: { configJson: asJson(row.config) } });
    await tx.pluginInstallation.updateMany({ where: { id: { in: snapshot.stagedIds } }, data: { status: 'REMOVED', removedAt: new Date() } });
    await tx.pluginInstallation.updateMany({ where: { id: { in: snapshot.previous } }, data: { status: 'INSTALLED', removedAt: null } });
    for (const root of snapshot.roots) await moveWorkspaceStagedMedia(root, true, true);
    await tx.auditLog.create({ data: { action: 'plugin.workspace-split.rollback', metadataJson: { receiptId } } });
    return snapshot.roots;
  }, { timeout: 120_000, isolationLevel: 'Serializable' });
  for (const root of roots) await moveWorkspaceStagedMedia(root, true);
}
