import { Prisma, type LanguagePackInstallation, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { AppConfig } from '../config/runtimeConfig';
import { enqueueJob, JOB_PRIORITIES, type BotJobQueue } from '../jobs/queue';
import { collectDistributableCatalogs, collectInstalledLanguageCatalogs } from './sourceCatalogs';
import { languageCatalogsSha256, mergeLanguagePackCatalogs } from './languagePackRefresh';
import { buildTranslationEntry, sourceTextHash, type TranslationProvider } from './languagePackTranslation';
import { AssistantAccountsExhaustedError } from '../nlAssistant/accounts';
import { NoQualifiedTranslationRoute, PACK_TRANSLATION_TASK, RoutedTranslationProvider } from './routedTranslation';
import { languagePackCatalogsSchema, languagePackManifestSchema } from './schemas';
import { readLanguagePackDirectory } from './languagePackLoader';
import { installedPluginLanguageCatalogs } from './pluginLanguageCatalogs';

type Catalogs = z.infer<typeof languagePackCatalogsSchema>;
const changesSchema = z.array(z.object({ namespace: z.string(), key: z.string() }));
const generatedSchema = z.record(z.record(z.object({
  text: z.string(), sourceHash: z.string(), directoryHash: z.string().nullable(), provider: z.string(), model: z.string().optional()
})));

function revisionFailureCode(error: unknown): string {
  if (error instanceof NoQualifiedTranslationRoute) return 'no_qualified_model';
  if (error instanceof AssistantAccountsExhaustedError) {
    if (error.failures.some(item => item.code.includes('budget'))) return 'budget';
    if (error.failures.some(item => item.code.startsWith('locality'))) return 'local_only';
    if (error.failures.some(item => item.code === 'invalid_response')) return 'invalid_output';
    return 'account_unavailable';
  }
  return 'source_or_revision_changed';
}

export function sourceHashes(catalogs: Catalogs): Catalogs {
  return Object.fromEntries(Object.entries(catalogs).map(([namespace, catalog]) => [namespace,
    Object.fromEntries(Object.entries(catalog).map(([key, text]) => [key, sourceTextHash(text)]))]));
}

export function changedLanguageKeys(previous: Catalogs, next: Catalogs) {
  return Object.entries(next).flatMap(([namespace, catalog]) => Object.entries(catalog)
    .filter(([key, hash]) => previous[namespace]?.[key] !== hash)
    .map(([key]) => ({ namespace, key })));
}

function directoryHash(catalogs: Catalogs, ns: string, key: string): string | null {
  const value = catalogs[ns]?.[key];
  return value === undefined ? null : sourceTextHash(value);
}

/** A reviewed file edit supersedes any automatic wording based on its old value. */
export function applyGeneratedCatalogs(catalogs: Catalogs, raw: unknown): Catalogs {
  const result = structuredClone(catalogs);
  for (const [ns, entries] of Object.entries(generatedSchema.parse(raw))) {
    for (const [key, item] of Object.entries(entries)) {
      if (directoryHash(catalogs, ns, key) === item.directoryHash) (result[ns] ??= {})[key] = item.text;
    }
  }
  return result;
}

async function findOrCreateRevision(db: PrismaClient, data: Prisma.LanguagePackRevisionCreateManyInput & { previousId: string }) {
  // Prisma's compound upsert can race when two runtimes first see an install.
  // PostgreSQL arbitrates the insert and each caller reads the winning row.
  await db.languagePackRevision.createMany({ data: [data], skipDuplicates: true });
  const { installationId, previousId, sourceDigest } = data;
  return db.languagePackRevision.findUniqueOrThrow({ where: {
    installationId_previousId_sourceDigest: { installationId, previousId, sourceDigest }
  } });
}

export async function scheduleLanguageRevisions(db: PrismaClient, accountId: string, queue: BotJobQueue) {
  for (const revisionId of await pendingLanguageRevisions(db, accountId)) {
    await enqueueJob(queue, 'languagePack.prepare', { revisionId }, {
      jobId: `language-pack-${revisionId}`, priority: JOB_PRIORITIES.maintenance, removeOnComplete: true, removeOnFail: true
    });
  }
}

/**
 * Activates the text that updated plugins ship in a pack's language, before a replacement worker serves with them.
 * Otherwise a live update answers in English until its translation job has run. A pack that still needs machine
 * translation, or fails here, is left unchanged for that job.
 */
export async function activateShippedTranslations(db: PrismaClient, config: AppConfig, onError: (error: unknown) => void) {
  try {
    for (const id of await pendingLanguageRevisions(db, config.WHATSAPP_ACCOUNT_ID)) {
      try { await prepareLanguageRevision(db, config, id, undefined, { shippedOnly: true }); }
      catch (error) { onError(error); }
    }
  } catch (error) { onError(error); }
}

async function pendingLanguageRevisions(db: PrismaClient, accountId: string): Promise<string[]> {
  const pending: string[] = [];
  const packs = await db.languagePackInstallation.findMany({ where: { whatsAppAccountId: accountId, enabled: true } });
  if (!packs.length) return pending;
  const installedSources = await collectInstalledLanguageCatalogs(db);
  const hashes = sourceHashes(installedSources);
  const digest = languageCatalogsSha256(hashes);
  for (const pack of packs) {
    let active = pack.activeRevisionId ? await db.languagePackRevision.findFirstOrThrow({ where: { id: pack.activeRevisionId, installationId: pack.id } }) : null;
    if (!active) {
      // The first observation imports public pack inputs. A package installed before
      // this observation still needs a candidate if its source differs from the release.
      const published = await collectDistributableCatalogs();
      const baseline = languagePackCatalogsSchema.parse(pack.sourceCatalogsJson ?? {});
      const importedHashes = Object.fromEntries(Object.entries(installedSources).map(([namespace, catalog]) => [namespace,
        Object.fromEntries(Object.entries(catalog).filter(([key, source]) => baseline[namespace]?.[key] !== undefined &&
          (baseline[namespace]![key] !== '' || source === '')).map(([key, source]) => [key, sourceTextHash(published[namespace]?.[key] ?? source)]))]));
      const sourceDigest = languageCatalogsSha256(importedHashes);
      active = await findOrCreateRevision(db, { installationId: pack.id, previousId: '', sourceDigest, state: 'active',
        sourceHashesJson: importedHashes, changedKeysJson: [], generatedJson: {}, publicCatalogsJson: baseline });
      const installed = await db.languagePackInstallation.updateMany({ where: { id: pack.id, activeRevisionId: null }, data: { activeRevisionId: active.id } });
      if (!installed.count) continue;
    }
    if (active.sourceDigest === digest) continue;
    const previousId = active.id;
    const changes = changedLanguageKeys(languagePackCatalogsSchema.parse(active.sourceHashesJson), hashes);
    const revision = await findOrCreateRevision(db, { installationId: pack.id, previousId, sourceDigest: digest, state: 'pending',
      sourceHashesJson: hashes, changedKeysJson: changes, generatedJson: active.generatedJson as Prisma.InputJsonObject });
    if (revision.state === 'pending') pending.push(revision.id);
  }
  return pending;
}

async function publicDirectory(pack: LanguagePackInstallation): Promise<Catalogs> {
  if (!pack.source) return languagePackCatalogsSchema.parse(pack.sourceCatalogsJson ?? {});
  const definition = await readLanguagePackDirectory(pack.source);
  if (definition.manifest.locale !== pack.locale || definition.manifest.packId !== pack.packId || definition.manifest.version !== pack.version) {
    throw new Error('Language pack source identity changed');
  }
  return definition.catalogs;
}

/** Text the installed plugins ship in the pack's language, for namespaces the pack itself does not own (as at startup). */
async function shippedCatalogs(db: PrismaClient, pack: LanguagePackInstallation, directory: Catalogs): Promise<Catalogs> {
  if (!pack.source) return {};
  const contributions = await installedPluginLanguageCatalogs(db)(pack.whatsAppAccountId, pack.locale, new Set(Object.keys(directory)));
  return Object.fromEntries(contributions.map(item => [item.namespace, item.catalog]));
}

export async function prepareLanguageRevision(db: PrismaClient, config: AppConfig, id: string, provider?: TranslationProvider,
  options: { shippedOnly?: boolean } = {}) {
  const revision = await db.languagePackRevision.findFirst({ where: { id, installation: { whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID, enabled: true } }, include: { installation: true } });
  if (!revision || !['pending', 'failed'].includes(revision.state)) return;
  const pack = revision.installation;
  let fence = revision.updatedAt;
  try {
    const sources = await collectInstalledLanguageCatalogs(db);
    const digest = languageCatalogsSha256(sourceHashes(sources));
    if (digest !== revision.sourceDigest || pack.activeRevisionId !== revision.previousId) {
      await db.languagePackRevision.updateMany({ where: { id, state: { in: ['pending', 'failed'] } }, data: { state: 'superseded' } });
      return 'superseded' as const;
    }
    const generated = generatedSchema.parse(revision.generatedJson);
    const owned = await publicDirectory(pack);
    const shipped = await shippedCatalogs(db, pack, owned);
    const directory: Catalogs = { ...owned, ...shipped };
    const distributed = await collectDistributableCatalogs();
    const changes = changesSchema.parse(revision.changedKeysJson);
    const untranslated = [...new Set(changes.map(item => item.namespace))].map(namespace => ({ namespace,
      entries: changes.filter(item => item.namespace === namespace).flatMap(({ key }) => {
        const source = sources[namespace]?.[key];
        if (source === undefined || generated[namespace]?.[key]?.sourceHash === sourceTextHash(source)) return [];
        const reviewed = directory[namespace]?.[key];
        // A plugin's own translation comes in the same package as its source text.
        const current = shipped[namespace] !== undefined || distributed[namespace]?.[key] === source;
        if (source === '' || pack.locale === 'en' || (reviewed !== undefined && current)) {
          (generated[namespace] ??= {})[key] = { text: source === '' || pack.locale === 'en' ? source : reviewed!, sourceHash: sourceTextHash(source),
            directoryHash: directoryHash(directory, namespace, key), provider: 'catalog' };
          return [];
        }
        return [buildTranslationEntry({ namespace, key, source })];
      }) })).filter(({ entries }) => entries.length);
    if (options.shippedOnly && untranslated.length) return;
    for (const { namespace, entries } of untranslated) {
      const translator = provider ?? new RoutedTranslationProvider(db, config, {
        feature: namespace === 'core' ? PACK_TRANSLATION_TASK : namespace, accountId: pack.whatsAppAccountId,
        profileId: pack.scopeKind === 'PROFILE' ? pack.subjectId : undefined, localOnly: pack.scopeKind === 'IDENTITY' || pack.scopeKind === 'GROUP'
      });
      for (let offset = 0; offset < entries.length; offset += 8) {
        const batch = entries.slice(offset, offset + 8);
        const results = await translator.translateBatch({ sourceLocale: 'en', targetLocale: pack.locale, entries: batch });
        for (const entry of batch) {
          const result = results.find(item => item.namespace === namespace && item.key === entry.key);
          if (!result || result.warnings?.length) throw new Error('Incomplete translation batch');
          (generated[namespace] ??= {})[entry.key] = { text: result.translated, sourceHash: entry.sourceHash,
            directoryHash: directoryHash(directory, namespace, entry.key), provider: result.provider ?? translator.name, ...(result.model && { model: result.model }) };
        }
        const saved = await db.languagePackRevision.update({ where: { id, updatedAt: fence, state: { in: ['pending','failed'] } },
          data: { generatedJson: generated, state: 'pending', errorCode: null } });
        fence = saved.updatedAt;
      }
    }
    return await db.$transaction(async tx => {
      const current = await tx.languagePackInstallation.findFirstOrThrow({ where: { id: pack.id, whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID, enabled: true, activeRevisionId: revision.previousId } });
      if (languageCatalogsSha256(sourceHashes(await collectInstalledLanguageCatalogs(tx))) !== revision.sourceDigest) {
        await tx.languagePackRevision.update({ where: { id, updatedAt: fence }, data: { state: 'superseded' } });
        return 'superseded' as const;
      }
      const baseline = languagePackCatalogsSchema.parse(current.sourceCatalogsJson ?? {});
      const incoming = applyGeneratedCatalogs(directory, generated);
      const merged = mergeLanguagePackCatalogs({ current: current.catalogsJson, previousSource: current.sourceCatalogsJson,
        incoming, previousConflicts: current.refreshConflictsJson });
      await setActive(tx, current, revision.id, merged);
      await tx.languagePackRevision.update({ where: { id, updatedAt: fence }, data: {
        state: 'active', generatedJson: generated, publicCatalogsJson: merged.sourceCatalogs, errorCode: null } });
      await tx.languagePackRevision.update({ where: { id: revision.previousId }, data: { state: 'previous', publicCatalogsJson: baseline } });
      return 'active' as const;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    // The queued job still has to try: it only takes up pending revisions.
    if (!options.shippedOnly) await db.languagePackRevision.updateMany({ where: { id, updatedAt: fence, state: { in: ['pending','failed'] } },
      data: { state: 'failed', errorCode: revisionFailureCode(error) } });
    throw error;
  }
}

async function setActive(tx: Prisma.TransactionClient, pack: LanguagePackInstallation, activeRevisionId: string, merged: ReturnType<typeof mergeLanguagePackCatalogs>) {
  const manifest = languagePackManifestSchema.parse(pack.manifestJson);
  await tx.languagePackInstallation.update({ where: { id: pack.id, updatedAt: pack.updatedAt }, data: { activeRevisionId,
    catalogsJson: merged.catalogs, sourceCatalogsJson: merged.sourceCatalogs, refreshConflictsJson: merged.conflicts,
    manifestJson: { ...manifest, namespaces: Object.keys(merged.catalogs).sort() } } });
}

export async function rollbackLanguageRevision(db: PrismaClient, accountId: string, id: string) {
  await db.$transaction(async tx => {
    const revision = await tx.languagePackRevision.findFirstOrThrow({ where: { id, state: 'active',
      installation: { whatsAppAccountId: accountId, activeRevisionId: id } }, include: { installation: true } });
    const pack = revision.installation;
    const prior = await tx.languagePackRevision.findFirstOrThrow({ where: { id: revision.previousId, installationId: pack.id } });
    const old = languagePackCatalogsSchema.parse(prior.publicCatalogsJson);
    const baseline = languagePackCatalogsSchema.parse(pack.sourceCatalogsJson ?? {});
    const current = languagePackCatalogsSchema.parse(pack.catalogsJson);
    for (const [ns, catalog] of Object.entries(baseline)) for (const [key, value] of Object.entries(catalog)) {
      if (old[ns]?.[key] === undefined && current[ns]?.[key] === value) delete current[ns]![key];
    }
    const merged = mergeLanguagePackCatalogs({ previousSource: baseline, current, incoming: old, previousConflicts: pack.refreshConflictsJson });
    await setActive(tx, pack, prior.id, { ...merged, sourceCatalogs: old });
    await tx.languagePackRevision.update({ where: { id }, data: { state: 'rolled_back' } });
    await tx.languagePackRevision.update({ where: { id: prior.id }, data: { state: 'active' } });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function retryLanguageRevision(db: PrismaClient, accountId: string, id: string, queue: BotJobQueue) {
  const revision = await db.languagePackRevision.findFirstOrThrow({ where: { id, installation: { whatsAppAccountId: accountId, enabled: true } }, include: { installation: true } });
  if (revision.previousId !== revision.installation.activeRevisionId || !['failed','pending','rolled_back'].includes(revision.state)) throw new Error('Select the current pending or failed revision.');
  await db.languagePackRevision.update({ where: { id, updatedAt: revision.updatedAt }, data: { state: 'pending', errorCode: null } });
  await enqueueJob(queue, 'languagePack.prepare', { revisionId: id }, { jobId: `language-pack-${id}`, priority: JOB_PRIORITIES.maintenance, removeOnComplete: true, removeOnFail: true });
}
