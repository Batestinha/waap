import { Prisma, type PrismaClient } from '@prisma/client';
import type { PluginConfigurationMigrator, PluginConfigurationLayer, PluginConfigurationLayerPatch } from '../../../../packages/plugin-sdk/src/plugin-lifecycle';

/** Called only during an authorized plugin lifecycle operation; never by a console read. */
export function pluginConfigurationMigrator(db: PrismaClient, pluginId: string, whatsAppAccountId: string): PluginConfigurationMigrator {
  return async (key, transform) => {
    if (!/^[a-z][a-z0-9.-]{0,120}$/u.test(key)) throw new Error('Invalid configuration migration key.');
    const backupKey = `configuration-migration:${whatsAppAccountId}:${key}`;
    return db.$transaction(async tx => {
      const previous = await tx.pluginDataRecord.findFirst({ where: { pluginId, scopeId: null, key: backupKey }, select: { id: true } });
      if (previous) return { changed: 0, backupKey };
      const scopes = await tx.botProfile.findMany({ where: { whatsAppAccountId }, select: { id: true, parentScopeId: true } });
      const scopeIds = new Set(scopes.map(scope => scope.id));
      const instances = await tx.pluginInstance.findMany({ where: { pluginId, botProfileId: { in: [...scopeIds] } } });
      const identities = await tx.pluginIdentityConfig.findMany({ where: { pluginId, whatsAppAccountId } });
      const languagePacks = (await tx.languagePackInstallation.findMany({ where: { whatsAppAccountId, enabled: true } }))
        .map(row => ({ scopeKind: row.scopeKind, profileId: row.scopeId, scopeId: row.scopeId, locale: row.locale,
          catalogs: Object.fromEntries(Object.entries(record(row.catalogsJson))
            .filter(([namespace]) => namespace === pluginId || namespace.startsWith(`${pluginId}.`))) as Record<string, Record<string, string>> }));
      const layers: PluginConfigurationLayer[] = [
        ...instances.map(row => ({ id: row.id, profileId: row.botProfileId, scopeId: row.botProfileId, config: record(row.configJson) })),
        ...identities.map(row => ({ id: row.id, profileId: row.botProfileId, scopeId: row.botProfileId, identityId: row.identityId, config: record(row.configJson) }))
      ];
      const patches = transform(structuredClone({ scopes: scopes.map(row => ({ ...row, parentProfileId: row.parentScopeId })), layers, languagePacks }))
        .map(patch => ({ ...patch, scopeId: patch.profileId === undefined ? patch.scopeId : patch.profileId }));
      validateConfigurationPatches(patches, scopeIds, new Set(identities.map(row => row.identityId)), new Set(instances.map(row => row.botProfileId)));
      for (const patch of patches) {
        if (patch.identityId) {
          const existing = identities.find(row => row.identityId === patch.identityId && row.botProfileId === patch.scopeId);
          if (existing) await tx.pluginIdentityConfig.update({ where: { id: existing.id }, data: { configJson: patch.config as Prisma.InputJsonObject } });
          else await tx.pluginIdentityConfig.create({ data: { whatsAppAccountId, pluginId, identityId: patch.identityId, botProfileId: patch.scopeId, configJson: patch.config as Prisma.InputJsonObject } });
        } else {
          const existing = instances.find(row => row.botProfileId === patch.scopeId)!;
          await tx.pluginInstance.update({ where: { id: existing.id }, data: { configJson: patch.config as Prisma.InputJsonObject } });
        }
      }
      await tx.pluginDataRecord.create({ data: { pluginId, scopeId: null, key: backupKey,
        valueJson: { version: 2, migratedAt: new Date().toISOString(), scopes, layers, languagePacks, changed: patches.length } as unknown as Prisma.InputJsonObject } });
      return { changed: patches.length, backupKey };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 });
  };
}
export function validateConfigurationPatches(patches: PluginConfigurationLayerPatch[], scopeIds: Set<string>, identityIds: Set<string>, instanceScopeIds: Set<string>): void {
  if (!Array.isArray(patches) || patches.length > 100_000) throw new Error('Invalid configuration migration result.');
  const seen = new Set<string>();
  for (const patch of patches) {
    if (patch.scopeId !== null && !scopeIds.has(patch.scopeId)) throw new Error('Configuration migration crossed the account scope boundary.');
    if (patch.identityId ? !identityIds.has(patch.identityId) : !patch.scopeId || !instanceScopeIds.has(patch.scopeId)) throw new Error('Configuration migration requested an unknown owner.');
    if (!patch.config || typeof patch.config !== 'object' || Array.isArray(patch.config)) throw new Error('Configuration migration must produce objects.');
    const key = JSON.stringify([patch.scopeId, patch.identityId ?? null]);
    if (seen.has(key)) throw new Error('Configuration migration produced duplicate layers.');
    seen.add(key);
  }
}
function record(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }

/** Maintenance rollback: take a new atomic backup before restoring the original
 * layers. Runtime/code rollback must be coordinated separately while stopped. */
export async function restorePluginConfigurationSnapshot(db: PrismaClient, pluginId: string, whatsAppAccountId: string, backupKey: string) {
  const prefix = `configuration-migration:${whatsAppAccountId}:`;
  if (!backupKey.startsWith(prefix)) throw new Error('Snapshot belongs to another account.');
  const snapshot = await db.pluginDataRecord.findFirst({ where: { pluginId, scopeId: null, key: backupKey } });
  const data = record(snapshot?.valueJson);
  if (!Array.isArray(data.layers)) throw new Error('Configuration snapshot is unavailable.');
  const layers = data.layers as PluginConfigurationLayer[];
  return pluginConfigurationMigrator(db, pluginId, whatsAppAccountId)(`restore-${backupKey.slice(prefix.length)}`, () => layers.map(layer => ({
    scopeId: layer.scopeId, ...(layer.identityId ? { identityId: layer.identityId } : {}), config: layer.config
  })));
}
