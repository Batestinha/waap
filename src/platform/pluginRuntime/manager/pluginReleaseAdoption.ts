import { workspaceDependency, managerId } from './workspacePluginCutover';
import { createHash } from 'node:crypto';
import { Prisma, type PluginInstallation, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { BUNDLED_PLUGIN_SOURCES } from '../registry';
import { PLUGIN_CORE_API_VERSION } from '../coreApiVersion';
import { satisfiesSemverRange } from '../semver';
import { isPackageCompatibleWithCore, packageManifestToStoredManifest } from './pluginPackageManifest';
import type { PreparedPluginPackage } from './pluginPackageSource';
import { PluginRuntimeLoader } from './pluginRuntimeLoader';
import type { PluginLoadPolicy } from './pluginTrust';

const JOURNAL_PREFIX = 'plugin-release-adoption.v1.';
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const sourceCommit = z.string().regex(/^[a-f0-9]{40}$/);
const json = z.unknown().refine(value => value !== undefined, 'A JSON value is required');
const nullableText = z.string().nullable();
const packageReferenceSchema = z.object({
  version: z.string(), sourceKind: z.enum(['BUNDLED', 'DIRECTORY', 'ARCHIVE', 'NPM', 'GIT']),
  sourceUri: nullableText, installedPath: nullableText, packageName: nullableText,
  checksumSha256: nullableText,
  trustLevel: z.enum(['OFFICIAL', 'VERIFIED', 'LOCAL_DEV', 'UNSAFE']),
  manifestJson: json, packageManifestJson: json, compatibilityJson: json, dependencyJson: json
}).strict();
type PackageReference = z.infer<typeof packageReferenceSchema>;
const changeSchema = z.object({ id: z.string().min(1), pluginId: z.string().min(1),
  before: packageReferenceSchema, after: packageReferenceSchema }).strict();
export const pluginAdoptionPlanSchema = z.object({
  schemaVersion: z.literal('wabs.plugin-adoption.v1'),
  previousSourceCommit: sourceCommit, sourceCommit,
  coordinatedReleaseSha256: sha256, recoveryReceiptSha256: sha256,
  beforeInventorySha256: sha256, afterInventorySha256: sha256, protectedStateSha256: sha256,
  changes: z.array(changeSchema), preservedUnavailablePluginIds: z.array(z.string().min(1)),
  targetPluginIds: z.array(z.string().min(1)).min(1).optional()
}).strict().superRefine((value, context) => {
  for (const values of [value.changes.map(row => row.id), value.changes.map(row => row.pluginId), value.preservedUnavailablePluginIds]) {
    if (new Set(values).size !== values.length) context.addIssue({ code: z.ZodIssueCode.custom, message: 'Duplicate adoption identity' });
  }
  if (value.targetPluginIds) {
    const targets = new Set(value.targetPluginIds);
    if (targets.size !== value.targetPluginIds.length || targets.size !== value.changes.length ||
        value.changes.some(change => !targets.has(change.pluginId))) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['targetPluginIds'], message: 'Adoption targets must match package changes' });
    }
  }
});
export type PluginAdoptionPlan = z.infer<typeof pluginAdoptionPlanSchema>;
const journalSchema = z.object({
  schemaVersion: z.literal('wabs.plugin-adoption-journal.v1'), plan: pluginAdoptionPlanSchema,
  state: z.enum(['adopted', 'rolled-back']), adoptedAt: z.string().datetime(), rolledBackAt: z.string().datetime().nullable()
}).strict();

export interface PluginAdoptionSnapshot {
  installations: PluginInstallation[];
  enabledPluginIds: string[];
  protectedStateSha256: string;
  inventorySha256: string;
  targetPluginIds?: string[];
}

/** Full adoptions examine global state; a single plugin upgrade has a bounded snapshot. */
export async function capturePluginAdoptionSnapshot(
  db: Prisma.TransactionClient, targetPluginIds?: readonly string[]
): Promise<PluginAdoptionSnapshot> {
  if (targetPluginIds?.length) {
    const target = [...new Set(targetPluginIds)].sort();
    const where = { pluginId: { in: target } };
    const [installations, instances, identityConfigs, records, migrations] = await Promise.all([
      db.pluginInstallation.findMany({
        where: { status: { in: ['INSTALLED', 'REMOVING'] } }, orderBy: { id: 'asc' }
      }),
      db.pluginInstance.findMany({ where, orderBy: { id: 'asc' } }),
      db.pluginIdentityConfig.findMany({ where, orderBy: { id: 'asc' } }),
      db.pluginDataRecord.count({ where }),
      db.pluginDataMigration.count({ where })
    ]);
    return {
      installations,
      targetPluginIds: target,
      enabledPluginIds: [...new Set(instances.filter(row => row.enabled).map(row => row.pluginId))].sort(),
      protectedStateSha256: adoptionDigest({
        instances: instances.map(storedKeys), identityConfigs: identityConfigs.map(storedKeys), records, migrations
      }),
      inventorySha256: installationInventoryDigest(installations)
    };
  }
  const [installations, instances, identityConfigs, scopes, scopeGroups, records, migrations, packs, locales, settings, runtimeSettings] = await Promise.all([
    db.pluginInstallation.findMany({ orderBy: { id: 'asc' } }),
    db.pluginInstance.findMany({ orderBy: { id: 'asc' } }),
    db.pluginIdentityConfig.findMany({ orderBy: { id: 'asc' } }),
    db.botProfile.findMany({ orderBy: { id: 'asc' } }),
    db.chatProfile.findMany({ orderBy: { id: 'asc' } }),
    db.pluginDataRecord.findMany({ orderBy: { id: 'asc' } }),
    db.pluginDataMigration.findMany({ orderBy: { id: 'asc' } }),
    db.languagePackInstallation.findMany({ orderBy: { id: 'asc' } }),
    db.localePreference.findMany({ orderBy: { id: 'asc' } }),
    db.botSetting.findMany({ where: { NOT: { key: { startsWith: JOURNAL_PREFIX } } }, orderBy: { key: 'asc' } }),
    db.runtimeSetting.findMany({ orderBy: { id: 'asc' } })
  ]);
  return { installations,
    enabledPluginIds: [...new Set(instances.filter(row => row.enabled).map(row => row.pluginId))].sort(),
    // Stored keys: journals written before the Bot Profiles rename hashed `unitId`, so rollback must still match.
    protectedStateSha256: adoptionDigest({ instances: instances.map(storedKeys), identityConfigs: identityConfigs.map(storedKeys), scopes,
      scopeGroups: scopeGroups.map(storedKeys), records, migrations, packs, locales, settings, runtimeSettings }),
    inventorySha256: installationInventoryDigest(installations)
  };
}

/**
 * Prepares checksum-verified archives only. No install hooks, schema migrations, config writes or runtime activation.
 * The release compatibility stage must validate resolved configurations through PluginManager:
 * individual stored layers can contain legacy fields and depend on inheritance and derived clocks.
 */
export async function preparePluginAdoption(input: {
  snapshot: PluginAdoptionSnapshot;
  packages: PreparedPluginPackage[];
  policy: PluginLoadPolicy;
  previousSourceCommit: string; sourceCommit: string;
  coordinatedReleaseSha256: string; recoveryReceiptSha256: string;
  preservedUnavailablePluginIds?: string[];
  /** A release can adopt one bundled plugin while preserving all unrelated installations. */
  targetPluginIds?: readonly string[];
}): Promise<PluginAdoptionPlan> {
  const snapshot = input.snapshot;
  if (snapshot.inventorySha256 !== installationInventoryDigest(snapshot.installations)) throw new Error('Adoption snapshot inventory changed');
  const targetPluginIds = input.targetPluginIds ? [...new Set(input.targetPluginIds)].sort() : undefined;
  if (JSON.stringify(snapshot.targetPluginIds) !== JSON.stringify(targetPluginIds)) throw new Error('Adoption snapshot targets differ from the requested targets');
  const bundled = new Set(BUNDLED_PLUGIN_SOURCES.map(source => source.plugin.manifest.pluginId));
  const unavailable = new Set(input.preservedUnavailablePluginIds ?? []);
  for (const pluginId of unavailable) {
    if (snapshot.enabledPluginIds.includes(pluginId)) throw new Error(`Enabled plugin ${pluginId} cannot be left unavailable`);
  }
  const preparedById = new Map(input.packages.map(prepared => [prepared.packageManifest.pluginId, prepared]));
  if (preparedById.size !== input.packages.length) throw new Error('Duplicate prepared plugin');
  const active = snapshot.installations.filter(row => row.status === 'INSTALLED' && !bundled.has(row.pluginId) && !unavailable.has(row.pluginId));
  const activeIds = new Set(active.map(row => row.pluginId));
  if (activeIds.size !== active.length) throw new Error('Resolve duplicate active installations before adoption');
  if (snapshot.installations.some(row => row.status === 'REMOVING')) throw new Error('Plugin removal must finish before adoption');
  const targetIds = new Set(targetPluginIds ?? activeIds);
  const targets = active.filter(row => targetIds.has(row.pluginId));
  if (targets.length !== targetIds.size || targets.length !== preparedById.size ||
      targets.some(row => !preparedById.has(row.pluginId))) {
    throw new Error('Adoption packages must exactly cover the selected installed optional plugins');
  }
  for (const pluginId of snapshot.enabledPluginIds) {
    if (!bundled.has(pluginId) && !activeIds.has(pluginId)) throw new Error(`Enabled plugin ${pluginId} has no installation to adopt`);
  }
  const versions = new Map([
    ...BUNDLED_PLUGIN_SOURCES.map(source => [source.plugin.manifest.pluginId, source.plugin.manifest.version] as const),
    ...active.map(row => [row.pluginId, preparedById.get(row.pluginId)?.packageManifest.version ?? row.version] as const)
  ]);
  for (const prepared of input.packages) for (const declared of prepared.packageManifest.dependencies) {
    const dependency = workspaceDependency(declared, versions.has(managerId));
    const version = versions.get(dependency.pluginId);
    if ((!version && !dependency.optional) || (version && !satisfiesSemverRange(version, dependency.versionRange))) {
      throw new Error(`Plugin ${prepared.packageManifest.pluginId} has an unsatisfied dependency: ${dependency.pluginId}`);
    }
  }
  const loader = new PluginRuntimeLoader({ policy: input.policy });
  const changes: PluginAdoptionPlan['changes'] = [];
  for (const installation of targets) {
    const prepared = preparedById.get(installation.pluginId)!;
    if (prepared.sourceKind !== 'ARCHIVE' || !/^[a-f0-9]{64}$/.test(prepared.checksumSha256) ||
      !isPackageCompatibleWithCore(prepared.packageManifest)) {
      throw new Error(`Plugin ${installation.pluginId} needs a compatible archive with a SHA-256 checksum`);
    }
    const loaded = await loader.loadInstallation({ ...installation, version: prepared.packageManifest.version,
      installedPath: prepared.packageDir, trustLevel: prepared.trustLevel, sourceKind: prepared.sourceKind,
      checksumSha256: prepared.checksumSha256, packageManifestJson: cleanJson(prepared.packageManifest) as Prisma.JsonValue });
    if (!loaded || loaded.plugin.manifest.pluginId !== installation.pluginId) throw new Error('Adoption runtime package did not load');
    const after = packageReferenceSchema.parse({
      version: prepared.packageManifest.version, sourceKind: prepared.sourceKind, sourceUri: prepared.sourceUri,
      installedPath: prepared.packageDir, packageName: prepared.packageName ?? null, checksumSha256: prepared.checksumSha256,
      trustLevel: prepared.trustLevel,
      manifestJson: cleanJson({ ...packageManifestToStoredManifest(prepared.packageManifest),
        defaultMessages: loaded.plugin.manifest.defaultMessages }), packageManifestJson: cleanJson(prepared.packageManifest),
      compatibilityJson: { coreApiRange: prepared.packageManifest.coreApiRange, coreApiVersion: PLUGIN_CORE_API_VERSION, compatible: true },
      dependencyJson: cleanJson(prepared.packageManifest.dependencies)
    });
    changes.push({ id: installation.id, pluginId: installation.pluginId, before: packageReference(installation), after });
  }
  const afterById = new Map(changes.map(change => [change.id, change.after]));
  return pluginAdoptionPlanSchema.parse({ schemaVersion: 'wabs.plugin-adoption.v1',
    previousSourceCommit: input.previousSourceCommit, sourceCommit: input.sourceCommit,
    coordinatedReleaseSha256: input.coordinatedReleaseSha256, recoveryReceiptSha256: input.recoveryReceiptSha256,
    beforeInventorySha256: snapshot.inventorySha256,
    afterInventorySha256: installationInventoryDigest(snapshot.installations.map(row => ({ ...row, ...afterById.get(row.id) }))),
    protectedStateSha256: snapshot.protectedStateSha256, changes,
    preservedUnavailablePluginIds: [...unavailable].sort(),
    ...(targetPluginIds ? { targetPluginIds } : {})
  });
}

/**
 * Called only by the restricted release adapter while every waap writer is fenced.
 * The controller owns signed release/recovery admission and filesystem/session recovery.
 * Artifact publication precedes this atomic database transaction. Orphaned staged
 * artifacts and predecessor paths remain retained if activation is interrupted.
 */
export async function adoptPluginRelease(db: PrismaClient, rawPlan: unknown, verifyArtifacts: (plan: PluginAdoptionPlan, direction: 'forward' | 'rollback') => Promise<void>) {
  const plan = pluginAdoptionPlanSchema.parse(rawPlan);
  await verifyArtifacts(plan, 'forward');
  const planSha256 = adoptionDigest(plan);
  return db.$transaction(async tx => {
    await lockAdoptionState(tx, plan.targetPluginIds !== undefined);
    const key = JOURNAL_PREFIX+planSha256;
    const previous = await tx.botSetting.findUnique({ where: { key } });
    const snapshot = await capturePluginAdoptionSnapshot(tx, plan.targetPluginIds);
    if (previous) {
      const journal = journalSchema.parse(previous.valueJson);
      if (adoptionDigest(journal.plan) !== planSha256 || journal.state !== 'adopted' || snapshot.inventorySha256 !== plan.afterInventorySha256) {
        throw new Error('Adoption journal or installed inventory diverged; existing state was retained');
      }
      return { planSha256, state: 'adopted' as const, changed: false };
    }
    if (snapshot.inventorySha256 !== plan.beforeInventorySha256 || snapshot.protectedStateSha256 !== plan.protectedStateSha256) {
      throw new Error('Plugin inventory or protected settings changed after capture; recapture before adoption');
    }
    await applyPackageReferences(tx, plan, 'after');
    const after = await capturePluginAdoptionSnapshot(tx, plan.targetPluginIds);
    if (after.inventorySha256 !== plan.afterInventorySha256 || after.protectedStateSha256 !== snapshot.protectedStateSha256) {
      throw new Error('Package adoption changed protected state');
    }
    await tx.botSetting.create({ data: { key, description: 'Immutable package adoption identity and recovery references',
      valueJson: toJson({ schemaVersion: 'wabs.plugin-adoption-journal.v1', plan, state: 'adopted', adoptedAt: new Date().toISOString(), rolledBackAt: null }) } });
    return { planSha256, state: 'adopted' as const, changed: true };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 5_000, timeout: 30_000 });
}

/** Restore package references only; accepted settings, records, migrations and SQLite writes remain intact. */
export async function rollbackPluginRelease(db: PrismaClient, rawPlan: unknown, verifyArtifacts: (plan: PluginAdoptionPlan, direction: 'forward' | 'rollback') => Promise<void>) {
  const plan = pluginAdoptionPlanSchema.parse(rawPlan);
  await verifyArtifacts(plan, 'rollback');
  const planSha256 = adoptionDigest(plan);
  return db.$transaction(async tx => {
    await lockAdoptionState(tx, plan.targetPluginIds !== undefined);
    const key = JOURNAL_PREFIX+planSha256;
    const row = await tx.botSetting.findUnique({ where: { key } });
    if (!row) throw new Error('No committed package adoption to roll back');
    const journal = journalSchema.parse(row.valueJson);
    if (adoptionDigest(journal.plan) !== planSha256) throw new Error('Adoption journal identity mismatch');
    const before = await capturePluginAdoptionSnapshot(tx, plan.targetPluginIds);
    if (journal.state === 'rolled-back' && before.inventorySha256 === plan.beforeInventorySha256) {
      return { planSha256, state: 'rolled-back' as const, changed: false };
    }
    if (journal.state !== 'adopted' || before.inventorySha256 !== plan.afterInventorySha256) throw new Error('Installed package inventory drifted before rollback');
    await applyPackageReferences(tx, plan, 'before');
    const after = await capturePluginAdoptionSnapshot(tx, plan.targetPluginIds);
    if (after.inventorySha256 !== plan.beforeInventorySha256 || after.protectedStateSha256 !== before.protectedStateSha256) {
      throw new Error('Package rollback changed protected state');
    }
    await tx.botSetting.update({ where: { key }, data: { valueJson: toJson({ ...journal, state: 'rolled-back', rolledBackAt: new Date().toISOString() }) } });
    return { planSha256, state: 'rolled-back' as const, changed: true };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 5_000, timeout: 30_000 });
}

async function lockAdoptionState(tx: Prisma.TransactionClient, targeted: boolean) {
  if (targeted) {
    await tx.$executeRaw(Prisma.sql`LOCK TABLE "PluginInstallation", "PluginInstance", "PluginIdentityConfig", "BotSetting" IN SHARE ROW EXCLUSIVE MODE`);
    return;
  }
  // Static table names; serializes metadata and every protected state writer.
  await tx.$executeRaw(Prisma.sql`LOCK TABLE "PluginInstallation", "PluginInstance", "PluginIdentityConfig", "BotProfile", "ChatProfile",
    "PluginDataRecord", "PluginDataMigration", "LanguagePackInstallation", "LocalePreference", "BotSetting", "RuntimeSetting" IN SHARE ROW EXCLUSIVE MODE`);
}

async function applyPackageReferences(tx: Prisma.TransactionClient, plan: PluginAdoptionPlan, direction: 'before' | 'after') {
  for (const change of plan.changes) {
    const reference = change[direction];
    const result = await tx.pluginInstallation.updateMany({ where: { id: change.id, pluginId: change.pluginId, status: 'INSTALLED' },
      data: { ...reference,
        manifestJson: toJson(reference.manifestJson), packageManifestJson: toJson(reference.packageManifestJson),
        compatibilityJson: toJson(reference.compatibilityJson), dependencyJson: toJson(reference.dependencyJson),
        lastVerifiedAt: new Date(), lastError: null }
    });
    if (result.count !== 1) throw new Error('Package installation identity changed during adoption');
  }
}

function packageReference(row: Pick<PluginInstallation, keyof PackageReference>): PackageReference {
  return packageReferenceSchema.parse(Object.fromEntries(Object.keys(packageReferenceSchema.shape).map(key => [key, row[key as keyof PackageReference]])));
}

export function installationInventoryDigest(rows: Array<Pick<PluginInstallation, 'id' | 'pluginId' | 'status'> & Record<string, unknown>>): string {
  return adoptionDigest([...rows].sort((left, right) => compare(left.id, right.id)).map(row => ({
    id: row.id, pluginId: row.pluginId, status: row.status, reference: packageReference(row as PluginInstallation)
  })));
}

export function adoptionDigest(value: unknown): string {
  const canonical = (item: unknown): unknown => Array.isArray(item) ? item.map(canonical)
    : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => compare(left, right)).map(([key, entry]) => [key, canonical(entry)]))
      : item;
  return createHash('sha256').update(JSON.stringify(canonical(cleanJson(value)))).digest('hex');
}
function cleanJson(value: unknown): unknown { return JSON.parse(JSON.stringify(value)); }
/** A row as stored: the Prisma field `botProfileId` is the column `unitId`. */
function storedKeys<T extends { botProfileId?: string | null }>(row: T): Omit<T, 'botProfileId'> & { unitId: string | null | undefined } {
  const { botProfileId, ...rest } = row;
  return { ...rest, unitId: botProfileId };
}
function toJson(value: unknown): Prisma.InputJsonValue { return cleanJson(value) as Prisma.InputJsonValue; }
function compare(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
