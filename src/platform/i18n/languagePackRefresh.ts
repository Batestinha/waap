import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { LanguagePackInstallation, Prisma } from '@prisma/client';
import { configuredMessagesSchema } from '../../../packages/plugin-sdk/src/configuration';
import { languagePackCatalogsSchema, messageNamespaceSchema } from './schemas';
import type { MessageCatalog } from './types';

export const languagePackRefreshConflictsSchema = z.array(z.object({
  namespace: messageNamespaceSchema, key: z.string(), reason: z.enum(['customized', 'removed', 'unknown-baseline'])
}));
export type LanguagePackRefreshConflict = z.infer<typeof languagePackRefreshConflictsSchema>[number];
export const languagePackSourceProvenanceSchema = z.record(messageNamespaceSchema, z.object({
  kind: z.enum(['directory', 'plugin']), source: z.string(), version: z.string(),
  catalogSha256: z.string().regex(/^[a-f0-9]{64}$/), packageSha256: z.string().regex(/^[a-f0-9]{64}$/).optional()
}));
export type LanguagePackSourceProvenance = z.infer<typeof languagePackSourceProvenanceSchema>;
export interface LanguageCatalogContribution {
  namespace: string;
  locale: string;
  catalog: MessageCatalog;
  provenance: LanguagePackSourceProvenance[string];
}
export type LanguageCatalogSourceProvider = (whatsAppAccountId: string, locale: string, packNamespaces?: ReadonlySet<string>) => Promise<readonly LanguageCatalogContribution[]>;

/** Older plugins saved the complete catalog, including untouched copies of pack text.
 * Carry spelling corrections through only for exact copies of the previous scoped source. */
export async function refreshCopiedSpellings(tx: Prisma.TransactionClient, pack: LanguagePackInstallation,
  incoming: Record<string, MessageCatalog>): Promise<void> {
  if (!pack.enabled || pack.scopeKind !== 'PROFILE' || !pack.sourceCatalogsJson) return;
  const previous = languagePackCatalogsSchema.parse(pack.sourceCatalogsJson);
  const current = languagePackCatalogsSchema.parse(pack.catalogsJson);
  const unaccented = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '');
  const corrections = new Map<string, Map<string, string>>();
  for (const [namespace, messages] of Object.entries(incoming)) {
    const replacements = new Map<string, string>();
    for (const [key, next] of Object.entries(messages)) {
      const old = previous[namespace]?.[key];
      if (old !== undefined && old !== next && old === current[namespace]?.[key] && unaccented(old) === unaccented(next)) {
        replacements.set(key, next);
      }
    }
    if (replacements.size) corrections.set(namespace, replacements);
  }
  if (!corrections.size) return;
  const instances = await tx.pluginInstance.findMany({
    where: { botProfileId: pack.subjectId, botProfile: { whatsAppAccountId: pack.whatsAppAccountId }, pluginId: { in: [...corrections.keys()] } },
    select: { id: true, pluginId: true, configJson: true, updatedAt: true }
  });
  for (const row of instances) {
    const config = row.configJson as Prisma.JsonObject;
    const parsed = configuredMessagesSchema.safeParse(config?.messages);
    if (!parsed.success || parsed.data.namespace !== row.pluginId) continue;
    const catalog = parsed.data.catalogs[pack.locale];
    if (!catalog) continue;
    let updated = false;
    for (const [key, next] of corrections.get(row.pluginId)!) {
      if (catalog[key] !== previous[row.pluginId]?.[key]) continue;
      catalog[key] = next;
      updated = true;
    }
    if (updated) await tx.pluginInstance.update({
      where: { id: row.id, updatedAt: row.updatedAt },
      data: { configJson: { ...config, messages: parsed.data } }
    });
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function languageCatalogsSha256(catalogs: Record<string, MessageCatalog>): string {
  const ordered = Object.fromEntries(Object.entries(catalogs).sort(([a], [b]) => compareText(a, b))
    .map(([namespace, catalog]) => [namespace, Object.fromEntries(Object.entries(catalog).sort(([a], [b]) => compareText(a, b)))]));
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

/** Never delete retained namespaces, overrides or deliberate deletions during a source refresh. */
export function mergeLanguagePackCatalogs(input: {
  current: unknown; previousSource?: unknown; incoming: unknown; previousConflicts?: unknown;
}): { catalogs: Record<string, MessageCatalog>; sourceCatalogs: Record<string, MessageCatalog>; conflicts: LanguagePackRefreshConflict[] } {
  const current = languagePackCatalogsSchema.parse(input.current);
  const incoming = languagePackCatalogsSchema.parse(input.incoming);
  const previous = input.previousSource == null ? undefined : languagePackCatalogsSchema.parse(input.previousSource);
  const catalogs = new Map(Object.entries(current).map(([namespace, catalog]) => [namespace, new Map(Object.entries(catalog))]));
  const source = new Map(Object.entries(previous ?? {}).map(([namespace, catalog]) => [namespace, new Map(Object.entries(catalog))]));
  const identity = (namespace: string, key: string) => JSON.stringify([namespace, key]);
  const conflicts = new Map(languagePackRefreshConflictsSchema.parse(input.previousConflicts ?? []).map(conflict => [identity(conflict.namespace, conflict.key), conflict]));
  for (const [namespace, next] of Object.entries(incoming)) {
    const stored = catalogs.get(namespace) ?? new Map<string, string>();
    const baseline = source.get(namespace) ?? new Map<string, string>();
    for (const [key, value] of Object.entries(next)) {
      const conflictId = identity(namespace, key);
      if (stored.get(key) === value) conflicts.delete(conflictId);
      else if (!stored.has(key) && baseline.has(key)) conflicts.set(conflictId, { namespace, key, reason: 'removed' });
      else if (!stored.has(key) || (baseline.has(key) && stored.get(key) === baseline.get(key))) {
        stored.set(key, value);
        conflicts.delete(conflictId);
      } else if (!baseline.has(key) || value !== baseline.get(key)) {
        conflicts.set(conflictId, { namespace, key, reason: baseline.has(key) ? 'customized' : 'unknown-baseline' });
      }
      baseline.set(key, value);
    }
    catalogs.set(namespace, stored);
    source.set(namespace, baseline);
  }
  const unmap = (values: Map<string, Map<string, string>>) => Object.fromEntries([...values].map(([namespace, catalog]) => [namespace, Object.fromEntries(catalog)]));
  return { catalogs: unmap(catalogs), sourceCatalogs: unmap(source), conflicts: [...conflicts.values()].sort((a, b) => compareText(identity(a.namespace, a.key), identity(b.namespace, b.key))) };
}
