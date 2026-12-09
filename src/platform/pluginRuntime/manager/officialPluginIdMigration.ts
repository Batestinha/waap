import { isDeepStrictEqual } from 'node:util';
import { connectorId, managerId } from './workspacePluginCutover';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, readdir, rename, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PluginInstallationStatus, type PrismaClient, Prisma } from '@prisma/client';
import { PLUGIN_CORE_API_VERSION } from '../coreApiVersion';
import { pluginDatabaseDirectory } from '../runtime/pluginDatabase';
import {
  packageManifestToStoredManifest,
  readPluginPackageManifest,
  type PluginPackageManifest
} from './pluginPackageManifest';

interface OfficialPluginIdRename {
  oldPluginId: string;
  newPluginId: string;
}

export interface OfficialPluginIdMigrationOptions {
  pluginDatabaseDir?: string | undefined;
  whatsAppAccountId?: string | undefined;
  /** Offline migration adapters may supply an already verified package; never fetch during startup. */
  packageDirectoryFor?: ((pluginId: string) => Promise<string | undefined>) | undefined;
}

export interface OfficialPluginIdMigrationResult {
  pluginId: string;
  previousPluginId: string;
  pluginInstancesRenamed: number;
  pluginInstancesMerged: number;
  pluginInstallationsPromoted: number;
  pluginInstallationsRemoved: number;
  pluginDefinitionsRenamed: number;
  pluginDefinitionsMerged: number;
  pluginIdentityConfigsRenamed: number;
  pluginIdentityConfigsMerged: number;
  pluginDataRecordsRenamed: number;
  pluginDataRecordsMerged: number;
  pluginDataMigrationsRenamed: number;
  pluginDataMigrationsMerged: number;
  pluginQuotaUsagesRenamed: number;
  pluginQuotaUsagesMerged: number;
  pluginConfigsMigrated: number;
  pluginDatabaseDirectoriesMoved: number;
  pluginDatabaseFilesMoved: number;
  pluginDatabaseFileConflicts: number;
}

type MigrationDb = Pick<
  PrismaClient,
  | 'pluginInstance'
  | 'pluginInstallation'
  | 'pluginDefinition'
  | 'pluginIdentityConfig'
  | 'pluginDataRecord'
  | 'pluginDataMigration'
  | 'pluginQuotaUsage'
>;

const OFFICIAL_PLUGIN_ID_RENAMES: OfficialPluginIdRename[] = [
  {
    oldPluginId: 'official.archive-history-on-join',
    newPluginId: 'official.archive-courier'
  },
  {
    oldPluginId: 'official.events',
    newPluginId: 'official.event-manager'
  }
];

export async function migrateOfficialPluginIds(
  db: MigrationDb,
  options: OfficialPluginIdMigrationOptions = {}
): Promise<OfficialPluginIdMigrationResult[]> {
  const results: OfficialPluginIdMigrationResult[] = [];
  // Resolve every required package before changing rows or moving database files.
  const pending = await Promise.all(OFFICIAL_PLUGIN_ID_RENAMES.map(async rename => ({
    rename,
    metadata: await hasLegacyPluginRows(db, rename.oldPluginId)
      ? await installedPackageMetadata(db, rename, options)
      : undefined
  })));
  for (const { rename, metadata } of pending) {
    const result = emptyResult(rename);
    if (!metadata) { results.push(result); continue; }
    await migratePluginInstallations(db, rename, metadata, result);
    await migratePluginDefinitions(db, rename, metadata.packageManifest, result);
    await migratePluginInstances(db, rename, result);
    await migratePluginIdentityConfigs(db, rename, result);
    await migratePluginDataRecords(db, rename, result);
    await migratePluginDataMigrations(db, rename, result);
    await migratePluginQuotaUsage(db, rename, result);
    if (options.pluginDatabaseDir && options.whatsAppAccountId) {
      const moved = await migratePluginDatabaseDirectory(options.pluginDatabaseDir, options.whatsAppAccountId, rename);
      result.pluginDatabaseDirectoriesMoved += moved.directoriesMoved;
      result.pluginDatabaseFilesMoved += moved.filesMoved;
      result.pluginDatabaseFileConflicts += moved.fileConflicts;
    }
    results.push(result);
  }
  const configMigrations = await migrateCommunityEventsConfigShapes(db);
  const eventsResult = results.find((result) => result.pluginId === 'official.event-manager');
  if (eventsResult) {
    eventsResult.pluginConfigsMigrated = configMigrations;
  }
  return results;
}

/** Called under the release transaction after every package and the stopped runtime have been checked.
 * Prompt purpose, subject envelopes, session IDs, store keys and provider receipts are stable wire identities. */
export async function migrateWorkspaceRuntimeOwner(db: MigrationDb, rollback = false) {
  const rename = rollback ? { oldPluginId: managerId, newPluginId: connectorId } :
    { oldPluginId: connectorId, newPluginId: managerId };
  const result = emptyResult(rename);
  await migratePluginInstances(db, rename, result);
  await migratePluginIdentityConfigs(db, rename, result);
  await migratePluginDataRecords(db, rename, result);
  await migratePluginDataMigrations(db, rename, result);
  await migratePluginQuotaUsage(db, rename, result);
  return result;
}

/** Run only against the drained release transaction after checking all merge conflicts. */
export async function migrateCommunityAdminOwner(db: MigrationDb, oldPluginId: string) {
  const rename = { oldPluginId, newPluginId: 'official.community-admin' };
  const result = emptyResult(rename);
  await migratePluginDataRecords(db, rename, result);
  await migratePluginDataMigrations(db, rename, result);
  await migratePluginQuotaUsage(db, rename, result);
  return result;
}

async function migrateCommunityEventsConfigShapes(db: MigrationDb): Promise<number> {
  let migrated = 0;
  const instances = await db.pluginInstance.findMany({
    where: { pluginId: { in: ['official.event-manager', 'official.community-events'] } }
  });
  for (const instance of instances) {
    const configJson = migratedCommunityEventsConfig(instance.configJson);
    if (!configJson) {
      continue;
    }
    await db.pluginInstance.update({
      where: { id: instance.id },
      data: { configJson: toJsonInput(configJson) }
    });
    migrated += 1;
  }
  const identityConfigs = await db.pluginIdentityConfig.findMany({
    where: { pluginId: { in: ['official.event-manager', 'official.community-events'] } }
  });
  for (const identityConfig of identityConfigs) {
    const configJson = migratedCommunityEventsConfig(identityConfig.configJson);
    if (!configJson) {
      continue;
    }
    await db.pluginIdentityConfig.update({
      where: { id: identityConfig.id },
      data: { configJson: toJsonInput(configJson) }
    });
    migrated += 1;
  }
  return migrated;
}

function migratedCommunityEventsConfig(value: unknown): Record<string, unknown> | undefined {
  const config = asRecord(value);
  let changed = false;
  let nextConfig = config;
  if (Array.isArray(config.eventProfiles)) {
    const eventProfiles = config.eventProfiles.map((candidate) => {
      const profile = asRecord(candidate);
      if (!Object.keys(profile).length) {
        return candidate;
      }
      const calendar = asRecord(profile.calendar);
      const weather = asRecord(profile.weather);
      const {
        locationQuestionKey: legacyLocationQuestionKey,
        ...nextCalendar
      } = calendar;
      const {
        locationSource: legacyLocationSource,
        location: legacyWeatherLocation,
        metrics: _legacyMetrics,
        ...nextWeather
      } = weather;
      const hasCanonicalLocation = Object.keys(asRecord(profile.location)).length > 0;
      const location = hasCanonicalLocation
        ? profile.location
        : migratedEventLocation(profile, legacyLocationSource, legacyWeatherLocation, legacyLocationQuestionKey);
      if (
        !hasCanonicalLocation ||
        legacyLocationQuestionKey !== undefined ||
        legacyLocationSource !== undefined ||
        legacyWeatherLocation !== undefined ||
        _legacyMetrics !== undefined
      ) {
        changed = true;
      }
      return {
        ...profile,
        location,
        ...(Object.keys(calendar).length ? { calendar: nextCalendar } : {}),
        ...(Object.keys(weather).length ? { weather: nextWeather } : {})
      };
    });
    nextConfig = { ...nextConfig, eventProfiles };
  }
  if (Array.isArray(config.calendars)) {
    const calendars = config.calendars.map((candidate) => {
      const calendar = asRecord(candidate);
      const publication = asRecord(calendar.publication);
      if (!Object.keys(calendar).length || !Object.keys(publication).length) {
        return candidate;
      }
      const {
        secret: legacyInlineSecret,
        secretSource: legacySecretSource,
        ...nextPublication
      } = publication;
      if (legacyInlineSecret === undefined && legacySecretSource === undefined) {
        return candidate;
      }
      changed = true;
      return { ...calendar, publication: nextPublication };
    });
    nextConfig = { ...nextConfig, calendars };
  }
  return changed ? nextConfig : undefined;
}

function migratedEventLocation(
  profile: Record<string, unknown>,
  legacyLocationSource: unknown,
  legacyWeatherLocation: unknown,
  legacyLocationQuestionKey: unknown
): Record<string, unknown> {
  const weatherLocation = asRecord(legacyWeatherLocation);
  if (
    legacyLocationSource === 'profile-override' &&
    typeof weatherLocation.label === 'string' &&
    typeof weatherLocation.latitude === 'number' &&
    Number.isFinite(weatherLocation.latitude) &&
    typeof weatherLocation.longitude === 'number' &&
    Number.isFinite(weatherLocation.longitude) &&
    typeof weatherLocation.timezone === 'string'
  ) {
    return {
      source: 'fixed',
      label: weatherLocation.label,
      latitude: weatherLocation.latitude,
      longitude: weatherLocation.longitude,
      timezone: weatherLocation.timezone
    };
  }
  const questionKeys = Array.isArray(profile.questions)
    ? profile.questions
        .map((question) => asRecord(question))
        .filter((question) => question.type === 'text' || question.type === 'choice' || question.type === undefined)
        .map((question) => question.key)
        .filter((key): key is string => typeof key === 'string' && Boolean(key.trim()))
    : [];
  const requestedKey = typeof legacyLocationQuestionKey === 'string'
    ? legacyLocationQuestionKey.trim()
    : '';
  const questionKey = questionKeys.includes(requestedKey)
    ? requestedKey
    : questionKeys.includes('place')
      ? 'place'
      : questionKeys[0] ?? 'place';
  return {
    source: 'question',
    questionKey
  };
}

async function migratePluginInstallations(
  db: MigrationDb,
  rename: OfficialPluginIdRename,
  metadata: InstalledPackageMetadata,
  result: OfficialPluginIdMigrationResult
): Promise<void> {
  const rows = await db.pluginInstallation.findMany({
    where: {
      pluginId: rename.oldPluginId,
      status: PluginInstallationStatus.INSTALLED
    },
    orderBy: [{ installedAt: 'desc' }]
  });
  let promoted = await db.pluginInstallation.findFirst({
    where: {
      pluginId: rename.newPluginId,
      status: PluginInstallationStatus.INSTALLED
    }
  });
  for (const row of rows) {
    if (promoted?.id === row.id) {
      continue;
    }
    if (!promoted) {
      promoted = await db.pluginInstallation.update({
        where: { id: row.id },
        data: {
          pluginId: rename.newPluginId,
          version: metadata.packageManifest.version,
          sourceUri: metadata.catalogUri,
          installedPath: metadata.catalogPath,
          manifestJson: metadata.manifestJson,
          packageManifestJson: metadata.packageManifestJson,
          compatibilityJson: metadata.compatibilityJson,
          dependencyJson: metadata.dependencyJson,
          dataVersion: metadata.packageManifest.dataVersion ?? null,
          lastVerifiedAt: null,
          lastError: null
        }
      });
      result.pluginInstallationsPromoted += 1;
      continue;
    }
    await db.pluginInstallation.update({
      where: { id: row.id },
      data: {
        status: PluginInstallationStatus.REMOVED,
        removedAt: new Date()
      }
    });
    result.pluginInstallationsRemoved += 1;
  }
}

async function migratePluginDefinitions(
  db: MigrationDb,
  rename: OfficialPluginIdRename,
  packageManifest: PluginPackageManifest,
  result: OfficialPluginIdMigrationResult
): Promise<void> {
  const rows = await db.pluginDefinition.findMany({ where: { pluginId: rename.oldPluginId } });
  for (const row of rows) {
    const existing = await db.pluginDefinition.findFirst({
      where: {
        pluginId: rename.newPluginId,
        version: row.version
      }
    });
    if (existing && existing.id !== row.id) {
      await db.pluginDefinition.delete({ where: { id: row.id } });
      result.pluginDefinitionsMerged += 1;
      continue;
    }
    await db.pluginDefinition.update({
      where: { id: row.id },
      data: {
        pluginId: rename.newPluginId,
        name: packageManifest.name,
        description: packageManifest.description,
        manifestJson: toJsonInput(packageManifestToStoredManifest(packageManifest)),
        compatibilityJson: toJsonInput({
          coreApiVersion: PLUGIN_CORE_API_VERSION,
          coreApiRange: packageManifest.coreApiRange
        }),
        dependencyJson: toJsonInput(packageManifest.dependencies)
      }
    });
    result.pluginDefinitionsRenamed += 1;
  }
}

async function migratePluginInstances(
  db: MigrationDb,
  rename: OfficialPluginIdRename,
  result: OfficialPluginIdMigrationResult
): Promise<void> {
  const rows = await db.pluginInstance.findMany({ where: { pluginId: rename.oldPluginId } });
  for (const row of rows) {
    const existing = await db.pluginInstance.findFirst({
      where: {
        pluginId: rename.newPluginId,
        botProfileId: row.botProfileId
      }
    });
    if (existing && existing.id !== row.id) {
      if ([connectorId, managerId].includes(rename.oldPluginId)) throw new Error('Conflicting Integration Manager scope configuration.');
      await db.pluginInstance.update({
        where: { id: existing.id },
        data: {
          enabled: Boolean(existing.enabled || row.enabled),
          configJson: mergeConfig(row.configJson, existing.configJson)
        }
      });
      await db.pluginInstance.delete({ where: { id: row.id } });
      result.pluginInstancesMerged += 1;
      continue;
    }
    await db.pluginInstance.update({
      where: { id: row.id },
      data: { pluginId: rename.newPluginId }
    });
    result.pluginInstancesRenamed += 1;
  }
}

async function migratePluginIdentityConfigs(
  db: MigrationDb,
  rename: OfficialPluginIdRename,
  result: OfficialPluginIdMigrationResult
): Promise<void> {
  const rows = await db.pluginIdentityConfig.findMany({ where: { pluginId: rename.oldPluginId } });
  for (const row of rows) {
    const existing = await db.pluginIdentityConfig.findFirst({
      where: {
        whatsAppAccountId: row.whatsAppAccountId,
        pluginId: rename.newPluginId,
        identityId: row.identityId,
        botProfileId: row.botProfileId
      }
    });
    if (existing && existing.id !== row.id) {
      if ([connectorId, managerId].includes(rename.oldPluginId)) throw new Error('Conflicting Integration Manager identity configuration.');
      await db.pluginIdentityConfig.update({
        where: { id: existing.id },
        data: { configJson: mergeConfig(row.configJson, existing.configJson) }
      });
      await db.pluginIdentityConfig.delete({ where: { id: row.id } });
      result.pluginIdentityConfigsMerged += 1;
      continue;
    }
    await db.pluginIdentityConfig.update({
      where: { id: row.id },
      data: { pluginId: rename.newPluginId }
    });
    result.pluginIdentityConfigsRenamed += 1;
  }
}

async function migratePluginDataRecords(
  db: MigrationDb,
  rename: OfficialPluginIdRename,
  result: OfficialPluginIdMigrationResult
): Promise<void> {
  const rows = await db.pluginDataRecord.findMany({ where: { pluginId: rename.oldPluginId } });
  for (const row of rows) {
    const existing = await db.pluginDataRecord.findFirst({
      where: {
        pluginId: rename.newPluginId,
        scopeId: row.scopeId,
        key: row.key
      }
    });
    if (existing && existing.id !== row.id) {
      if (([connectorId, managerId].includes(rename.oldPluginId) || rename.newPluginId === 'official.community-admin') && !isDeepStrictEqual(existing.valueJson, row.valueJson)) {
        throw new Error(`Conflicting ${rename.newPluginId === 'official.community-admin' ? 'community administration record' : 'Integration Manager session or delivery receipt'}; existing records were retained.`);
      }
      await db.pluginDataRecord.delete({ where: { id: row.id } });
      result.pluginDataRecordsMerged += 1;
      continue;
    }
    await db.pluginDataRecord.update({
      where: { id: row.id },
      data: { pluginId: rename.newPluginId }
    });
    result.pluginDataRecordsRenamed += 1;
  }
}

async function migratePluginDataMigrations(
  db: MigrationDb,
  rename: OfficialPluginIdRename,
  result: OfficialPluginIdMigrationResult
): Promise<void> {
  const rows = await db.pluginDataMigration.findMany({ where: { pluginId: rename.oldPluginId } });
  for (const row of rows) {
    const existing = await db.pluginDataMigration.findFirst({
      where: {
        whatsAppAccountId: row.whatsAppAccountId,
        pluginId: rename.newPluginId,
        toDataVersion: row.toDataVersion
      }
    });
    if (existing && existing.id !== row.id) {
      await db.pluginDataMigration.delete({ where: { id: row.id } });
      result.pluginDataMigrationsMerged += 1;
      continue;
    }
    await db.pluginDataMigration.update({
      where: { id: row.id },
      data: { pluginId: rename.newPluginId }
    });
    result.pluginDataMigrationsRenamed += 1;
  }
}

async function migratePluginQuotaUsage(
  db: MigrationDb,
  rename: OfficialPluginIdRename,
  result: OfficialPluginIdMigrationResult
): Promise<void> {
  const rows = await db.pluginQuotaUsage.findMany({ where: { pluginId: rename.oldPluginId } });
  for (const row of rows) {
    const existing = await db.pluginQuotaUsage.findFirst({
      where: {
        runtimeBindingId: row.runtimeBindingId,
        pluginId: rename.newPluginId,
        identityId: row.identityId,
        scopeKey: row.scopeKey,
        provider: row.provider,
        periodKind: row.periodKind,
        periodKey: row.periodKey
      }
    });
    if (existing && existing.id !== row.id) {
      await db.pluginQuotaUsage.update({
        where: { id: existing.id },
        data: { requestCount: existing.requestCount + row.requestCount }
      });
      await db.pluginQuotaUsage.delete({ where: { id: row.id } });
      result.pluginQuotaUsagesMerged += 1;
      continue;
    }
    await db.pluginQuotaUsage.update({
      where: { id: row.id },
      data: { pluginId: rename.newPluginId }
    });
    result.pluginQuotaUsagesRenamed += 1;
  }
}

async function migratePluginDatabaseDirectory(
  rootDir: string,
  whatsAppAccountId: string,
  renameInfo: OfficialPluginIdRename
): Promise<{ directoriesMoved: number; filesMoved: number; fileConflicts: number }> {
  const oldDir = pluginDatabaseDirectory(rootDir, whatsAppAccountId, renameInfo.oldPluginId);
  const newDir = pluginDatabaseDirectory(rootDir, whatsAppAccountId, renameInfo.newPluginId);
  if (!(await pathExists(oldDir))) {
    return { directoriesMoved: 0, filesMoved: 0, fileConflicts: 0 };
  }
  await mkdir(path.dirname(newDir), { recursive: true });
  if (!(await pathExists(newDir))) {
    try {
      await rename(oldDir, newDir);
      return { directoriesMoved: 1, filesMoved: 0, fileConflicts: 0 };
    } catch (error) {
      if (!(await pathExists(oldDir))) {
        return { directoriesMoved: 0, filesMoved: 0, fileConflicts: 0 };
      }
      if (!(await pathExists(newDir))) {
        throw error;
      }
    }
  }

  let filesMoved = 0;
  let fileConflicts = 0;
  for (const entry of await readdir(oldDir)) {
    const source = path.join(oldDir, entry);
    const target = path.join(newDir, entry);
    if (await pathExists(target)) {
      fileConflicts += 1;
      continue;
    }
    await rename(source, target);
    filesMoved += 1;
  }
  if ((await readdir(oldDir)).length === 0) {
    await rmdir(oldDir);
  }
  return { directoriesMoved: 0, filesMoved, fileConflicts };
}

interface InstalledPackageMetadata {
  catalogPath: string;
  catalogUri: string;
  packageManifest: PluginPackageManifest;
  manifestJson: Prisma.InputJsonValue;
  packageManifestJson: Prisma.InputJsonValue;
  compatibilityJson: Prisma.InputJsonValue;
  dependencyJson: Prisma.InputJsonValue;
}

async function hasLegacyPluginRows(db: MigrationDb, pluginId: string): Promise<boolean> {
  const where = { pluginId };
  const rows = await Promise.all([
    db.pluginInstallation.findMany({ where, select: { id: true } }),
    db.pluginDefinition.findMany({ where, select: { id: true } }),
    db.pluginInstance.findMany({ where, select: { id: true } }),
    db.pluginIdentityConfig.findMany({ where, select: { id: true } }),
    db.pluginDataRecord.findMany({ where, select: { id: true } }),
    db.pluginDataMigration.findMany({ where, select: { id: true } }),
    db.pluginQuotaUsage.findMany({ where, select: { id: true } })
  ]);
  return rows.some(entries => entries.length > 0);
}

async function installedPackageMetadata(db: MigrationDb, rename: OfficialPluginIdRename,
  options: OfficialPluginIdMigrationOptions): Promise<InstalledPackageMetadata> {
  const supplied = await options.packageDirectoryFor?.(rename.newPluginId);
  const installation = supplied ? undefined : await db.pluginInstallation.findFirst({
    where: { pluginId: rename.newPluginId, status: PluginInstallationStatus.INSTALLED,
      sourceKind: 'ARCHIVE', trustLevel: { in: ['OFFICIAL', 'VERIFIED'] } }, orderBy: { installedAt: 'desc' }
  });
  const catalogPath = supplied ?? installation?.installedPath;
  if (!catalogPath) throw new Error(`Legacy plugin ${rename.oldPluginId} requires a verified ${rename.newPluginId} package before state adoption. Existing state was retained.`);
  const packageManifest = await readPluginPackageManifest(catalogPath);
  if (packageManifest.pluginId !== rename.newPluginId) throw new Error('Legacy migration package owner mismatch.');
  return {
    catalogPath,
    catalogUri: pathToFileURL(catalogPath).href,
    packageManifest,
    manifestJson: toJsonInput(packageManifestToStoredManifest(packageManifest)),
    packageManifestJson: toJsonInput(packageManifest),
    compatibilityJson: toJsonInput({
      coreApiVersion: PLUGIN_CORE_API_VERSION,
      coreApiRange: packageManifest.coreApiRange,
      compatible: true
    }),
    dependencyJson: toJsonInput(packageManifest.dependencies)
  };
}

function emptyResult(rename: OfficialPluginIdRename): OfficialPluginIdMigrationResult {
  return {
    pluginId: rename.newPluginId,
    previousPluginId: rename.oldPluginId,
    pluginInstancesRenamed: 0,
    pluginInstancesMerged: 0,
    pluginInstallationsPromoted: 0,
    pluginInstallationsRemoved: 0,
    pluginDefinitionsRenamed: 0,
    pluginDefinitionsMerged: 0,
    pluginIdentityConfigsRenamed: 0,
    pluginIdentityConfigsMerged: 0,
    pluginDataRecordsRenamed: 0,
    pluginDataRecordsMerged: 0,
    pluginDataMigrationsRenamed: 0,
    pluginDataMigrationsMerged: 0,
    pluginQuotaUsagesRenamed: 0,
    pluginQuotaUsagesMerged: 0,
    pluginConfigsMigrated: 0,
    pluginDatabaseDirectoriesMoved: 0,
    pluginDatabaseFilesMoved: 0,
    pluginDatabaseFileConflicts: 0
  };
}

function mergeConfig(previous: unknown, current: unknown): Prisma.InputJsonObject {
  return {
    ...asRecord(previous),
    ...asRecord(current)
  } as Prisma.InputJsonObject;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function toJsonInput(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}
