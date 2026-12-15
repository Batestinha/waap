import { Prisma, type PrismaClient } from '@prisma/client';
import { stat } from 'node:fs/promises';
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
const eventsId = 'official.community-events';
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

export async function requireStopped(tx: Tx) {
  await tx.$executeRaw`LOCK TABLE "PluginRuntimeActivation" IN SHARE ROW EXCLUSIVE MODE`;
  const live = await tx.$queryRaw<Array<{ consumerKey: string }>>`
    SELECT a."consumerKey" FROM "PluginRuntimeActivation" a
    LEFT JOIN "RuntimeBinding" b ON b.id = a."runtimeBindingId"
    WHERE a.state IN ('ACTIVE','LOADING','DRAINING') AND NOT (
      a."consumerKind" = 'ACCOUNT_RUNTIME' AND b.id IS NOT NULL AND NOT b."desiredRunning" AND NOT b."autoRecoverEnabled"
      AND a."heartbeatAt" < now() - interval '5 minutes'
      AND NOT EXISTS (SELECT 1 FROM "RuntimeLease" l WHERE l."runtimeBindingId" = b.id AND l."expiresAt" > now())
    ) LIMIT 1`;
  if (live[0]) throw new Error(`Drain the WABP plugin runtime before cutover: ${live[0].consumerKey}`);
}

export function packageData(p: PreparedPluginPackage, defaultMessages: Record<string, string> = {}) {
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
  const targets = ids.includes(eventsId) ? [...releaseIds, eventsId] : releaseIds;
  if (!isDeepStrictEqual([...ids].sort(), [...targets].sort())) throw new Error('The cutover needs the four app-owned releases and optionally the matching Community Events update.');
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
    const others = await tx.pluginInstallation.findMany({ where: { status: 'INSTALLED', pluginId: { notIn: [connectorId, ...targets] } } });
    validateWorkspaceOwners([...manifests, ...others.map(row => {
      const m = object(row.manifestJson);
      return { pluginId: row.pluginId, commands: z.array(z.string()).parse(m.commands ?? []),
        workspaceCapabilities: z.array(workspaceCapabilitySchema).optional().parse(m.workspaceCapabilities) };
    })]);
    const previous = await tx.pluginInstallation.findMany({ where: { pluginId: { in: [connectorId, ...targets] }, status: 'INSTALLED' } });
    if (await tx.pluginInstallation.findFirst({ where: { pluginId: { in: [connectorId, ...targets] }, status: 'REMOVING' } })) {
      throw new Error('Complete the pending plugin removal before changing Workspace ownership.');
    }
    const old = previous.find(row => row.pluginId === connectorId);
    if (!old && previous.length === packages.length && packages.every(p => previous.some(row =>
      row.pluginId === p.packageManifest.pluginId && row.version === p.packageManifest.version && row.checksumSha256 === p.checksumSha256))) {
      const receipt = await tx.auditLog.findFirst({ where: { action: receiptAction }, orderBy: { createdAt: 'desc' } });
      const saved = z.object({ stagedIds: z.array(z.string()), roots: z.array(z.string()) }).safeParse(receipt?.metadataJson);
      if (receipt && saved.success && isDeepStrictEqual(saved.data.stagedIds.sort(), previous.map(row => row.id).sort()) &&
        isDeepStrictEqual(saved.data.roots.sort(), [...roots].sort())) return receipt.id;
      throw new Error('The installed Workspace packages have no matching activation receipt.');
    }
    const legacyPiwigo = previous.find(row => row.pluginId === piwigoId);
    if ((!old && !legacyPiwigo) || previous.some(row => ![connectorId, piwigoId, eventsId].includes(row.pluginId)) ||
      new Set(previous.map(row => row.pluginId)).size !== previous.length) throw new Error('Expected a single active installation per legacy owner.');
    const events = packages.find(p => p.packageManifest.pluginId === eventsId);
    if (events) {
      const prior = previous.find(p => p.pluginId === eventsId);
      if (!prior || prior.dataVersion !== events.packageManifest.dataVersion ||
          !isDeepStrictEqual(object(prior.packageManifestJson).databases, events.packageManifest.databases)) {
        throw new Error('The included Community Events update must preserve the installed event database and data version.');
      }
    }
    const scopes = await tx.pluginInstance.findMany({ where: { pluginId: { in: [connectorId, piwigoId] } },
      include: { botProfile: { select: { whatsAppAccountId: true, kind: true } } } });
    const identities = await tx.pluginIdentityConfig.findMany({ where: { pluginId: connectorId } });
    const accountIds = accounts.map(item => item.accountId);
    const deployed = await tx.whatsAppAccount.findMany({ select: { id: true } });
    if (new Set(accountIds).size !== accounts.length || deployed.length !== accounts.length || deployed.some(item => !accountIds.includes(item.id))) {
      throw new Error('Supply the media root and archive allowlist for every account sharing this installation ledger.');
    }
    const stagedIds: string[] = [];
    const createdInstances: string[] = [];
    const standaloneManagerInstances: string[] = [];
    const oldSettings = scopes.map(row => ({ id: row.id, config: row.configJson, enabled: row.enabled }));
    const endpoints = new Map<string, StandaloneGalleryTarget>();
    const standaloneSettings = new Map<string, Record<string, unknown>>();
    const galleryIdentities = legacyPiwigo ? await tx.pluginIdentityConfig.findMany({ where: { pluginId: piwigoId } }) : [];
    const galleryOverrides: Array<{ accountId: string; scopeId: string; identityId: string; mapped: ReturnType<typeof mapStandaloneGallery> }> = [];
    if (legacyPiwigo) {
      if (!standalone || !legacyPiwigo.version.startsWith('0.')) throw new Error('Verify the active standalone Piwigo installation before cutover.');
      const loaded = await loader.loadInstallation(legacyPiwigo);
      if (!loaded) throw new Error('Cannot resolve the active standalone Piwigo settings.');
      const { PluginManager } = await import('./pluginManager');
      const pendingCallbacks = await tx.piwigoGalleryCallbackReceipt.count({ where: { state: { not: 'PROCESSED' } } });
      if (pendingCallbacks) throw new Error('Drain outstanding standalone Piwigo callbacks before cutover.');
      const declaration = packages.find(p => p.packageManifest.pluginId === piwigoId)!.packageManifest.databases.find(d => d.name === 'gallery')!;
      for (const account of accounts) {
        const rows = scopes.filter(s => s.pluginId === piwigoId && s.botProfile.whatsAppAccountId === account.accountId);
        const databasePath = pluginDatabaseFilePath(account.pluginDatabaseDir, account.accountId, piwigoId, declaration);
        const present = await stat(databasePath).then(() => true).catch(error => {
          if (error.code === 'ENOENT') return false;
          throw error;
        });
        if (!rows.length && !present) continue;
        if (present || rows.some(s => s.enabled)) verifyStandaloneGalleryDrain(databasePath);
        const target = await standalone.verifyEndpoint(account);
        endpoints.set(account.accountId, target);
        // Read effective settings inside the same transaction as the ownership change.
        const resolver = new PluginManager(tx as PrismaClient, [loaded.plugin.manifest], undefined, { whatsAppAccountId: account.accountId });
        for (const row of rows) standaloneSettings.set(row.id, (await resolver.resolveConfig(piwigoId, row.botProfileId)).config);
        const overrides = galleryIdentities.filter(i => i.whatsAppAccountId === account.accountId);
        for (const identityId of new Set(overrides.map(i => i.identityId))) {
          const candidates = await tx.botProfile.findMany({ where: { whatsAppAccountId: account.accountId }, select: { id: true } });
          for (const scope of candidates) {
            if (!await resolver.isEnabled(piwigoId, scope.id)) continue;
            const { config } = await resolver.resolveConfig(piwigoId, scope.id, identityId);
            galleryOverrides.push({ accountId: account.accountId, scopeId: scope.id, identityId, mapped: mapStandaloneGallery(config, target) });
          }
        }
      }
    }
    for (const row of scopes.filter(row => row.pluginId === connectorId)) {
      const account = accounts.find(item => item.accountId === row.botProfile.whatsAppAccountId)!;
      const split = splitWorkspaceConfig(object(row.configJson));
      await tx.pluginInstance.update({ where: { id: row.id }, data: { configJson: asJson(split.manager) } });
      const exposed = row.enabled && row.botProfile.kind !== 'GLOBAL' && account.archiveScopeIds.includes(row.botProfileId);
      const appRows = [[calendarId, split.calendar], [piwigoId, split.piwigo], [archiveId, exposed ? { externalAccess: true } : undefined]] as const;
      for (const [pluginId, settings] of appRows) {
        if (!settings || (pluginId === piwigoId && legacyPiwigo && scopes.some(s => s.pluginId === piwigoId && s.botProfileId === row.botProfileId))) continue;
        const where = { pluginId_botProfileId: { pluginId, botProfileId: row.botProfileId } };
        const prior = await tx.pluginInstance.findUnique({ where });
        if (prior && !oldSettings.some(s => s.id === prior.id)) oldSettings.push({ id: prior.id, enabled: prior.enabled, config: prior.configJson });
        const values = { enabled: row.enabled, configJson: asJson({ ...object(prior?.configJson ?? {}), ...settings }) };
        const saved = await tx.pluginInstance.upsert({ where, create: { pluginId, botProfileId: row.botProfileId, ...values }, update: values });
        if (!prior) createdInstances.push(saved.id);
      }
    }
    for (const row of scopes.filter(row => row.pluginId === piwigoId && legacyPiwigo)) {
      if (!row.botProfile.whatsAppAccountId) throw new Error("Select an account for the legacy gallery before migrating.");
      const mapped = mapStandaloneGallery(standaloneSettings.get(row.id)!, endpoints.get(row.botProfile.whatsAppAccountId)!);
      if (!scopes.some(s => s.pluginId === connectorId && s.botProfileId === row.botProfileId) && row.enabled) {
        const manager = await tx.pluginInstance.create({ data: { pluginId: managerId, botProfileId: row.botProfileId,
          enabled: true, configJson: { enabled: true, websiteAccountAccess: false } } });
        standaloneManagerInstances.push(manager.id);
      }
      await tx.pluginInstance.update({ where: { id: row.id }, data: { configJson: asJson(mapped) } });
    }
    const addedGalleryOverrides: string[] = [];
    for (const item of galleryOverrides) {
      const where = { pluginId: piwigoId, botProfileId: item.scopeId, whatsAppAccountId: item.accountId, identityId: item.identityId };
      const prior = galleryIdentities.find(i => i.botProfileId === item.scopeId && i.identityId === item.identityId && i.whatsAppAccountId === item.accountId);
      if (prior) await tx.pluginIdentityConfig.update({ where: { id: prior.id }, data: { configJson: asJson(item.mapped) } });
      else addedGalleryOverrides.push((await tx.pluginIdentityConfig.create({ data: { ...where, configJson: asJson(item.mapped) } })).id);
    }
    for (const row of identities) {
      const split = splitWorkspaceConfig(object(row.configJson));
      await tx.pluginIdentityConfig.update({ where: { id: row.id }, data: { configJson: asJson(split.manager) } });
      for (const [pluginId, settings] of [[calendarId, split.calendar], [piwigoId, split.piwigo]] as const) {
        if (!settings) continue;
        const where = { pluginId, whatsAppAccountId: row.whatsAppAccountId, botProfileId: row.botProfileId, identityId: row.identityId };
        if (!await tx.pluginIdentityConfig.findFirst({ where })) await tx.pluginIdentityConfig.create({ data: { ...where, configJson: asJson(settings) } });
      }
    }
    await migrateWorkspaceRuntimeOwner(tx);
    // Keep the exact prior installations and artifacts available for rollback.
    for (const row of previous) await tx.pluginInstallation.update({ where: { id: row.id }, data: { status: 'REMOVED', removedAt: new Date() } });
    for (const p of packages) stagedIds.push((await tx.pluginInstallation.create({ data: packageData(p, manifests.find(m => m.pluginId === p.packageManifest.pluginId)!.defaultMessages) })).id);
    for (const root of roots) await moveWorkspaceStagedMedia(root, false, true);
    const receipt = await tx.auditLog.create({ data: { action: receiptAction, metadataJson: asJson({
      targetIds: targets, previous: previous.map(row => row.id), stagedIds, oldSettings, createdInstances, standaloneManagerInstances, addedGalleryOverrides, identities: [...identities, ...galleryIdentities].map(row => ({ id: row.id, config: row.configJson })),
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
    const snapshot = z.object({ targetIds: z.array(z.string()).default(releaseIds), previous: z.array(z.string()), stagedIds: z.array(z.string()), roots: z.array(z.string()),
      createdInstances: z.array(z.string()), standaloneManagerInstances: z.array(z.string()), addedGalleryOverrides: z.array(z.string()), oldSettings: z.array(z.object({ id: z.string(), enabled: z.boolean(), config: z.record(z.unknown()) })),
      identities: z.array(z.object({ id: z.string(), config: z.record(z.unknown()) })) }).parse(receipt.metadataJson);
    const active = await tx.pluginInstallation.findMany({ where: { status: 'INSTALLED', pluginId: { in: [connectorId, ...snapshot.targetIds] } }, select: { id: true } });
    if (isDeepStrictEqual(active.map(row => row.id).sort(), [...snapshot.previous].sort())) {
      const rolledBack = await tx.auditLog.findFirst({ where: { action: 'plugin.workspace-split.rollback',
        metadataJson: { path: ['receiptId'], equals: receiptId } }, select: { id: true } });
      if (rolledBack) return snapshot.roots;
    }
    if (!isDeepStrictEqual(active.map(i => i.id).sort(), snapshot.stagedIds.sort())) throw new Error('Active package set changed after cutover.');
    // Move current state, including receipts and locks created after activation, back to the old owner.
    // A standalone installation may have had no connection owner before the cutover.
    // Keep its scope inert if a historical connector is reinstalled later.
    await tx.pluginInstance.updateMany({ where: { id: { in: snapshot.standaloneManagerInstances } }, data: { enabled: false, configJson: { enabled: false } } });
    await migrateWorkspaceRuntimeOwner(tx, true);
    await tx.pluginInstance.updateMany({ where: { id: { in: snapshot.createdInstances } }, data: { enabled: false } });
    for (const row of snapshot.oldSettings) await tx.pluginInstance.update({ where: { id: row.id }, data: { configJson: asJson(row.config), enabled: row.enabled } });
    // New override rows contain scoped policy only. The old schema ignores the managed fields.
    await tx.pluginIdentityConfig.updateMany({ where: { id: { in: snapshot.addedGalleryOverrides } }, data: { configJson: {} } });
    for (const row of snapshot.identities) await tx.pluginIdentityConfig.update({ where: { id: row.id }, data: { configJson: asJson(row.config) } });
    await tx.pluginInstallation.updateMany({ where: { id: { in: snapshot.stagedIds } }, data: { status: 'REMOVED', removedAt: new Date() } });
    await tx.pluginInstallation.updateMany({ where: { id: { in: snapshot.previous } }, data: { status: 'INSTALLED', removedAt: null } });
    for (const root of snapshot.roots) await moveWorkspaceStagedMedia(root, true, true);
    await tx.auditLog.create({ data: { action: 'plugin.workspace-split.rollback', metadataJson: { receiptId } } });
    return snapshot.roots;
  }, { timeout: 120_000, isolationLevel: 'Serializable' });
  for (const root of roots) await moveWorkspaceStagedMedia(root, true);
}
