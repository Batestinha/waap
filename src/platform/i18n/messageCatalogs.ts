import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { Prisma, type PrismaClient, type RuntimeSetting } from '@prisma/client';
import { configuredMessagesSchema, type ConfiguredMessages } from '../../../packages/plugin-sdk/src/configuration';
import type { PluginTextDefinition } from '../../../packages/plugin-sdk/src/controls-types';
import { applyTranslatedConfiguredText, deferConfiguredFieldTranslation } from './configuredTextTranslation';
import { CORE_MESSAGE_NAMESPACE } from './defaultCatalog';
import type { MessageCatalog } from './types';

export const SAVED_MESSAGE_CATALOG_PREFIX = 'i18n.savedMessages:';
export const SOURCE_MESSAGE_CATALOG_PREFIX = 'i18n.sourceMessages:';
// Decode old settings on read. Existing storage keys and queued work stay stable.
export const savedMessageCatalogSchema = z.preprocess(value => {
  if (!value || typeof value !== 'object' || 'profileId' in value) return value;
  if ('unitId' in value) {
    const { unitId, ...rest } = value;
    return { ...rest, profileId: unitId };
  }
  if ('scopeId' in value) {
    const { scopeId, ...rest } = value;
    return { ...rest, profileId: scopeId };
  }
  return value;
}, z.object({
  profileId: z.string().min(1).nullable(),
  messages: configuredMessagesSchema
}).strict());
export type SavedMessageCatalog = z.infer<typeof savedMessageCatalogSchema>;
export type MessageCatalogSeeds = Record<string, MessageCatalog>;

export function mergeMessageCatalogSeeds(base: MessageCatalogSeeds, overrides: MessageCatalogSeeds): MessageCatalogSeeds {
  return Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(overrides)])]
    .map(locale => [locale, { ...base[locale], ...overrides[locale] }]));
}

export function messageCatalogSettingPrefix(profileId?: string | null): string {
  return `${SAVED_MESSAGE_CATALOG_PREFIX}${encodeURIComponent(profileId ?? '')}:`;
}
export function messageCatalogSettingKey(namespace: string, profileId?: string | null): string {
  return `${messageCatalogSettingPrefix(profileId)}${encodeURIComponent(namespace)}`;
}
export function sourceMessageCatalogSettingKey(namespace: string, profileId?: string | null): string {
  return `${SOURCE_MESSAGE_CATALOG_PREFIX}${encodeURIComponent(profileId ?? '')}:${encodeURIComponent(namespace)}`;
}

export function namespacedCatalog(namespace: string, catalog: MessageCatalog): MessageCatalog {
  return Object.fromEntries(Object.entries(catalog).map(([key, text]) => [key.startsWith(`${namespace}.`) ? key : `${namespace}.${key}`, text]));
}

/** Package and language-pack text only seeds missing keys. Saved wording wins. */
export function seedMessageCatalog(namespace: string, seeds: Record<string, MessageCatalog>, saved?: ConfiguredMessages): ConfiguredMessages {
  if (saved && saved.namespace !== namespace) throw new Error('Saved message namespace does not match its owner.');
  const sourceLocale = saved?.defaultLocale ?? 'en';
  const defaults = namespacedCatalog(namespace, seeds[sourceLocale] ?? {});
  const source = { ...defaults, ...saved?.catalogs[sourceLocale] };
  // A newly installed language must not hide a custom reply behind the pack default.
  const overrides = namespace === CORE_MESSAGE_NAMESPACE ? {} : Object.fromEntries(
    Object.entries(saved?.catalogs[sourceLocale] ?? {}).filter(([key, text]) => text !== defaults[key])
  );
  const catalogs = Object.fromEntries([...new Set([...Object.keys(seeds), ...Object.keys(saved?.catalogs ?? {})])].map(locale => [locale, {
    ...source, ...namespacedCatalog(namespace, seeds[locale.split('-')[0]!] ?? {}),
    ...namespacedCatalog(namespace, seeds[locale] ?? {}), ...overrides, ...saved?.catalogs[locale]
  }]));
  return configuredMessagesSchema.parse({ version: 1, namespace, defaultLocale: saved?.defaultLocale ?? 'en', catalogs });
}

/**
 * Project just this plugin's public defaults from enabled packs. Ancestors are
 * applied before the current scope. Configuration layers already contain any
 * saved community/identity wording, which always takes precedence.
 */
export async function seedConfiguredPackMessages(db: PrismaClient, accountId: string, profileId: string,
  manifest: { configuration?: { configuredMessages?: boolean | undefined } | undefined; messageNamespace: string; defaultMessages: MessageCatalog },
  config: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!manifest.configuration?.configuredMessages) return config;
  const namespace = manifest.messageNamespace;
  const rows = await db.$queryRaw<Array<{ locale: string; catalog: unknown }>>`
    WITH RECURSIVE lineage AS (
      SELECT id, "parentProfileId", 0 AS depth FROM "BotProfile" WHERE id = ${profileId} AND ("whatsAppAccountId" = ${accountId} OR "whatsAppAccountId" IS NULL)
      UNION ALL SELECT parent.id, parent."parentProfileId", child.depth + 1
        FROM "BotProfile" parent JOIN lineage child ON child."parentProfileId" = parent.id
        WHERE parent."whatsAppAccountId" = ${accountId} AND child.depth < 16
    )
    SELECT pack.locale, pack."catalogsJson" -> ${namespace}::text AS catalog
      FROM "LanguagePackInstallation" pack LEFT JOIN lineage ON pack."subjectId" = lineage.id
      WHERE pack."whatsAppAccountId" = ${accountId} AND pack.enabled AND pack."catalogsJson" ? ${namespace}
        AND (pack."scopeKind" = 'GLOBAL' OR (pack."scopeKind" = 'SCOPE' AND lineage.id IS NOT NULL))
      ORDER BY (pack."scopeKind" = 'GLOBAL') DESC, lineage.depth DESC, pack."installedAt", pack.id`;
  // An absent catalog lets older plugins materialize their own localized defaults.
  if (!rows.length) return config;
  const seeds: MessageCatalogSeeds = { en: manifest.defaultMessages };
  for (const row of rows) seeds[row.locale] = { ...seeds[row.locale], ...z.record(z.string()).parse(row.catalog) };
  const saved = config.messages === undefined ? undefined : configuredMessagesSchema.parse(config.messages);
  return { ...config, messages: seedMessageCatalog(namespace, seeds, saved) };
}

/** Keep explicit community wording. A default shown in an editor must still be
 * able to follow a later pack revision after an unrelated setting is saved. */
export function compactConfiguredMessages(config: Record<string, unknown>, defaults: unknown, previous: unknown): Record<string, unknown> {
  if (!defaults || !config.messages) return config;
  const messages = configuredMessagesSchema.parse(config.messages);
  const seeds = configuredMessagesSchema.parse(defaults);
  const prior = previous ? configuredMessagesSchema.parse(previous) : undefined;
  const catalogs = Object.fromEntries(Object.entries(messages.catalogs).map(([locale, catalog]) => [
    locale, Object.fromEntries(Object.entries(catalog).filter(([key, text]) =>
      text !== seeds.catalogs[locale]?.[key] || Object.hasOwn(prior?.catalogs[locale] ?? {}, key)))
  ]));
  return { ...config, messages: { ...messages, catalogs } };
}

/** Change only values still equal to the last installed source; preserve operator edits. */
export function refreshUntouchedMessageCatalog(namespace: string, previous: MessageCatalogSeeds, incoming: MessageCatalogSeeds, saved: ConfiguredMessages): ConfiguredMessages {
  const emptySaved = { ...saved, catalogs: Object.fromEntries(Object.keys(saved.catalogs).map((locale) => [locale, {}])) };
  const oldDefaults = seedMessageCatalog(namespace, previous, emptySaved);
  const newDefaults = seedMessageCatalog(namespace, incoming, emptySaved);
  const catalogs = Object.fromEntries(Object.entries(saved.catalogs).map(([locale, catalog]) => {
    const refreshed = { ...catalog };
    for (const [key, value] of Object.entries(newDefaults.catalogs[locale] ?? {})) {
      if (key in refreshed && refreshed[key] === oldDefaults.catalogs[locale]?.[key]) refreshed[key] = value;
    }
    return [locale, refreshed];
  }));
  return configuredMessagesSchema.parse({ ...saved, catalogs });
}

/** Prior shipped core source for the first source-baseline migration. */
function preBaselineSeeds(namespace: string, incoming: MessageCatalogSeeds): MessageCatalogSeeds | undefined {
  if (namespace !== 'core') return undefined;
  return { ...incoming, en: { ...incoming.en, 'flow.choiceLocked': '{voter} locked choice: {choices}.' } };
}

export function messageTextDefinitions(namespace: string, catalog: MessageCatalog): PluginTextDefinition[] {
  const humanize = (text: string) => text.replace(/([a-z])([A-Z])/gu, '$1 $2').replace(/[_-]/gu, ' ').replace(/^./u, char => char.toUpperCase());
  return Object.entries(namespacedCatalog(namespace, catalog)).map(([key, text], order) => {
    const parts = key.slice(namespace.length + 1).split('.');
    return { key, label: parts.map(humanize).join(' / '), topic: humanize(parts[0]!), destination: 'Bot message', order,
      variables: [...new Set([...text.matchAll(/\{([A-Za-z0-9_]+)\}/gu)].map(match => match[1]!))] };
  });
}

export function validateCatalogText(text: string, source: string): void {
  if (text.length > 65536) throw Object.assign(new Error('Message text is too long.'), { statusCode: 400 });
  const withoutMentions = text.replace(/\{\{mention\s+[\s\S]*?\}\}/gu, '');
  const allowed = new Set([...source.matchAll(/\{([A-Za-z0-9_]+)\}/gu)].map(match => match[1]));
  for (const [, token] of withoutMentions.matchAll(/\{([A-Za-z0-9_]+)\}/gu)) {
    if (!allowed.has(token)) throw Object.assign(new Error(`Unknown message variable: ${token}.`), { statusCode: 400 });
  }
  if (withoutMentions.includes('{{') && !source.includes('{{')) throw Object.assign(new Error('This message supports substitution variables and @ mentions, not conditional directives.'), { statusCode: 400 });
}

/** Account-scoped host storage leaves legacy plugin configuration schemas intact. */
export class MessageCatalogService {
  constructor(private readonly db: PrismaClient, private readonly whatsAppAccountId: string) {}

  async read(namespace: string, seeds: MessageCatalogSeeds, profileId?: string, scopeSeeds: MessageCatalogSeeds = {}): Promise<{ row: RuntimeSetting | null; messages: ConfiguredMessages }> {
    const key = messageCatalogSettingKey(namespace, profileId);
    const row = await this.db.runtimeSetting.findUnique({ where: { whatsAppAccountId_key: { whatsAppAccountId: this.whatsAppAccountId, key } } });
    const stored = row ? savedMessageCatalogSchema.parse(row.valueJson) : undefined;
    if (stored && stored.profileId !== (profileId ?? null)) throw new Error('Saved message scope does not match its owner.');
    const inherited = mergeMessageCatalogSeeds(seeds, scopeSeeds);
    return { row, messages: seedMessageCatalog(namespace, inherited, stored?.messages) };
  }

  /** Materialize current wording without translating or replacing operator edits. */
  async initialize(namespace: string, seeds: MessageCatalogSeeds, profileId?: string, scopeSeeds: MessageCatalogSeeds = {}): Promise<void> {
    if (!profileId) return;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const effectiveSeeds = mergeMessageCatalogSeeds(seeds, scopeSeeds);
      const sourceKey = sourceMessageCatalogSettingKey(namespace, profileId);
      const sourceRow = await this.db.runtimeSetting.findUnique({ where: { whatsAppAccountId_key: { whatsAppAccountId: this.whatsAppAccountId, key: sourceKey } } });
      const previousSeeds = sourceRow ? z.record(z.record(z.string())).parse(sourceRow.valueJson) : undefined;
      const row = await this.db.runtimeSetting.findUnique({ where: { whatsAppAccountId_key: { whatsAppAccountId: this.whatsAppAccountId, key: messageCatalogSettingKey(namespace, profileId) } } });
      const saved = row ? savedMessageCatalogSchema.parse(row.valueJson).messages : undefined;
      const previousSource = previousSeeds ?? (saved ? preBaselineSeeds(namespace, effectiveSeeds) : undefined);
      const refreshed = saved && previousSource ? refreshUntouchedMessageCatalog(namespace, previousSource, effectiveSeeds, saved) : saved;
      const messages = seedMessageCatalog(namespace, effectiveSeeds, refreshed);
      const valueJson = savedMessageCatalogSchema.parse({ profileId: profileId ?? null, messages }) as unknown as Prisma.InputJsonObject;
      const messagesCurrent = row && isDeepStrictEqual(row.valueJson, valueJson);
      if (row) {
        if (!messagesCurrent) {
          const result = await this.db.runtimeSetting.updateMany({ where: { id: row.id, whatsAppAccountId: this.whatsAppAccountId, updatedAt: row.updatedAt }, data: { valueJson } });
          if (result.count !== 1) continue;
        }
      } else {
        try {
          await this.db.runtimeSetting.create({ data: { whatsAppAccountId: this.whatsAppAccountId, key: messageCatalogSettingKey(namespace, profileId),
            valueJson, description: `Saved ${namespace} bot wording.`, restartRequirement: 'NO_RESTART' } });
        } catch (error) {
          if (!(error && typeof error === 'object' && 'code' in error && error.code === 'P2002')) throw error;
          continue;
        }
      }
      if (!sourceRow) {
        try {
          await this.db.runtimeSetting.create({ data: { whatsAppAccountId: this.whatsAppAccountId, key: sourceKey,
            valueJson: effectiveSeeds as Prisma.InputJsonObject, description: `Installed ${namespace} source wording.`, restartRequirement: 'NO_RESTART' } });
        } catch (error) {
          if (!(error && typeof error === 'object' && 'code' in error && error.code === 'P2002')) throw error;
        }
      } else if (!isDeepStrictEqual(previousSeeds, effectiveSeeds)) {
        const result = await this.db.runtimeSetting.updateMany({ where: { id: sourceRow.id, whatsAppAccountId: this.whatsAppAccountId, updatedAt: sourceRow.updatedAt },
          data: { valueJson: effectiveSeeds as Prisma.InputJsonObject } });
        if (result.count !== 1) continue;
      }
      return;
    }
    throw new Error('Messages changed while initializing. Retry without replacing the saved wording.');
  }

  /** Plugin wording applies in every language. Only core messages return keys for the queue. */
  async save(input: {
    namespace: string; seeds: MessageCatalogSeeds; scopeSeeds?: MessageCatalogSeeds | undefined; profileId?: string | undefined;
    fieldPath: Array<string | number>; expectedValue: unknown; value: unknown; scopeLocale: string;
  }): Promise<{ messages: ConfiguredMessages; pending: string[] }> {
    if (!input.profileId) throw new Error('Choose a Bot Profile for replies.');
    const { row, messages } = await this.read(input.namespace, input.seeds, input.profileId, input.scopeSeeds);
    const [catalogs, locale, key] = input.fieldPath;
    if (input.fieldPath.length !== 3 || catalogs !== 'catalogs' || locale !== messages.defaultLocale || typeof key !== 'string'
      || !Object.hasOwn(namespacedCatalog(input.namespace, input.seeds.en ?? {}), key) || typeof input.value !== 'string') {
      throw Object.assign(new Error('Edit the source of a declared message.'), { statusCode: 400 });
    }
    if (messages.catalogs[messages.defaultLocale]![key] !== input.expectedValue) {
      throw Object.assign(new Error('This message was edited elsewhere. Your draft has been kept; reopen it before saving.'), { statusCode: 409 });
    }
    const source = namespacedCatalog(input.namespace, input.seeds.en ?? {})[key]!;
    validateCatalogText(input.value, source);
    messages.catalogs[messages.defaultLocale]![key] = input.value;
    const pending = deferConfiguredFieldTranslation({ config: { messages }, fieldPath: ['messages', ...input.fieldPath], namespace: input.namespace,
      scopeLocale: input.scopeLocale });
    for (const catalog of Object.values(messages.catalogs)) if (catalog[key] !== undefined) validateCatalogText(catalog[key]!, source);
    const data = { valueJson: savedMessageCatalogSchema.parse({ profileId: input.profileId ?? null, messages }) as unknown as Prisma.InputJsonObject };
    if (row) {
      const result = await this.db.runtimeSetting.updateMany({ where: { id: row.id, whatsAppAccountId: this.whatsAppAccountId, updatedAt: row.updatedAt }, data });
      if (result.count !== 1) throw Object.assign(new Error('Messages changed while saving. Your draft has been kept; retry the edit.'), { statusCode: 409 });
    } else {
      await this.db.runtimeSetting.create({ data: { ...data, whatsAppAccountId: this.whatsAppAccountId,
        key: messageCatalogSettingKey(input.namespace, input.profileId), description: `Saved ${input.namespace} bot wording.`, restartRequirement: 'NO_RESTART' }
      }).catch((error: unknown) => {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') {
          throw Object.assign(new Error('Messages were saved elsewhere. Your draft has been kept; reopen the editor.'), { statusCode: 409 });
        }
        throw error;
      });
    }
    return { messages, pending };
  }

  /** Store translations made from a copy read earlier, for the keys whose source is still the one translated.
   * Returns the keys that are done. Throws with status 409 if the catalog changed meanwhile. */
  async applyTranslations(input: {
    namespace: string; seeds: MessageCatalogSeeds; scopeSeeds?: MessageCatalogSeeds | undefined; profileId?: string | undefined;
    translated: ConfiguredMessages; fieldIds: readonly string[];
  }): Promise<string[]> {
    if (!input.profileId) throw new Error('Choose a Bot Profile for replies.');
    const { row, messages } = await this.read(input.namespace, input.seeds, input.profileId, input.scopeSeeds);
    if (!row) return [...input.fieldIds];
    const done = applyTranslatedConfiguredText({ config: { messages }, translated: { messages: input.translated }, namespace: input.namespace, fieldIds: input.fieldIds });
    const sources = namespacedCatalog(input.namespace, input.seeds.en ?? {});
    for (const key of done) {
      if (!Object.hasOwn(sources, key)) continue;
      for (const catalog of Object.values(messages.catalogs)) if (catalog[key] !== undefined) validateCatalogText(catalog[key]!, sources[key]!);
    }
    const valueJson = savedMessageCatalogSchema.parse({ profileId: input.profileId ?? null, messages }) as unknown as Prisma.InputJsonObject;
    if (!isDeepStrictEqual(row.valueJson, valueJson)) {
      const result = await this.db.runtimeSetting.updateMany({ where: { id: row.id, whatsAppAccountId: this.whatsAppAccountId, updatedAt: row.updatedAt }, data: { valueJson } });
      if (result.count !== 1) throw Object.assign(new Error('Messages changed while translating.'), { statusCode: 409 });
    }
    return done;
  }
}
