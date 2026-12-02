import type { PrismaClient } from '@prisma/client';
import { configuredMessagesSchema, isLocalizedText, localizedTextSchema } from '../../../packages/plugin-sdk/src/configuration';
import { protectTemplateSyntax } from './protectedTranslationText';
import type { AppConfig } from '../config/runtimeConfig';
import { RoutedTranslationProvider, type TranslationContext } from './routedTranslation';
import { buildTranslationEntry, validateTranslatedValue, type TranslationProvider } from './languagePackTranslation';
import { normalizeLocale } from './locale';

type FieldPath = Array<string | number>;
interface TextField {
  id: string;
  path: FieldPath;
  source: string;
  sourceLocale: string;
  values: Record<string, string>;
  write(locale: string, text: string): void;
  setSourceLocale?(locale: string): void;
}
export type ConfiguredTextTranslationProvider = () => Promise<TranslationProvider>;

export function configuredTextTranslationProvider(db: PrismaClient, config: AppConfig, context: TranslationContext): TranslationProvider {
  return new RoutedTranslationProvider(db, config, { ...context, accountWidePrivate: true });
}

/** One authored value per field; the other languages are stored outputs. Stable
 * identifiers keep profile/question reordering from looking like a text change. */
function textFields(config: Record<string, unknown>, namespace: string): TextField[] {
  const messages = configuredMessagesSchema.safeParse(config.messages);
  if (!messages.success || messages.data.namespace !== namespace) return [];
  const { defaultLocale, catalogs } = config.messages as typeof messages.data;
  const fields: TextField[] = Object.entries(catalogs[defaultLocale]!).map(([key, source]) => ({
    id: key, path: ['messages', 'catalogs', defaultLocale, key], source, sourceLocale: defaultLocale,
    values: Object.fromEntries(Object.entries(catalogs).flatMap(([locale, catalog]) => typeof catalog[key] === 'string' ? [[locale, catalog[key]!]] : [])),
    write: (locale, text) => { (catalogs[locale] ??= {})[key] = text; }
  }));
  const walk = (value: unknown, path: FieldPath, identity: FieldPath): void => {
    if (isLocalizedText(value)) {
      localizedTextSchema.parse(value);
      fields.push({ id: JSON.stringify(identity), path: [...path, '$text', value.defaultLocale],
        source: value.$text[value.defaultLocale]!, sourceLocale: value.defaultLocale, values: value.$text,
        setSourceLocale: locale => { value.defaultLocale = locale; },
        write: (locale, text) => { value.$text[locale] = text; } });
    } else if (Array.isArray(value)) value.forEach((item, index) => {
      const key = item && typeof item === 'object' ? item.id ?? item.key ?? index : index;
      walk(item, [...path, index], [...identity, String(key)]);
    });
    else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
      if (path.length || key !== 'messages') walk(item, [...path, key], [...identity, key]);
    }
  };
  walk(config, [], []);
  return fields;
}

/** Only mutate a private candidate. Commit the source and all generated outputs
 * in one optimistic DB write after every batch succeeds and schema validation passes. */
export async function translateConfiguredText(input: {
  config: Record<string, unknown>;
  fieldPath: FieldPath;
  namespace: string;
  scopeLocale: string;
  sourceLocale?: string | undefined;
  provider: ConfiguredTextTranslationProvider;
}): Promise<void> {
  const field = textFields(input.config, input.namespace).find(field => JSON.stringify(field.path) === JSON.stringify(input.fieldPath));
  if (!field) throw Object.assign(new Error('Edit the source wording; translations are maintained automatically.'), { statusCode: 400 });
  const sourceLocale = input.sourceLocale === undefined ? field.sourceLocale : normalizeLocale(input.sourceLocale);
  if (sourceLocale !== field.sourceLocale && !field.setSourceLocale) {
    throw Object.assign(new Error('This message shares its original language with its catalog.'), { statusCode: 400 });
  }
  // The language describes the authored text, not the existing translation at
  // that key. Keep it byte-for-byte and change metadata only after all outputs
  // succeed. Never send the original through a same-language translation.
  const source = { ...field, sourceLocale };
  await translateFields([{ field: source, targets: translationLocales(input.config, source, input.scopeLocale) }], input.namespace, input.provider);
  if (sourceLocale !== field.sourceLocale) {
    field.write(sourceLocale, field.source);
    field.setSourceLocale!(sourceLocale);
  }
}

/** Structural editors also pass through this boundary, so new or changed
 * authored text cannot accidentally leave an old translation behind. */
export async function translateChangedConfiguredText(input: {
  config: Record<string, unknown>; previous: Record<string, unknown>; namespace: string;
  scopeLocale: string; provider: ConfiguredTextTranslationProvider;
}): Promise<boolean> {
  const previous = new Map(textFields(input.previous, input.namespace).map(field => [field.id, field]));
  const changes = textFields(input.config, input.namespace).flatMap(field => {
    const old = previous.get(field.id);
    if (old?.source === field.source && old.sourceLocale === field.sourceLocale) {
      // Preserve generated wording through legacy builders that submit whole objects.
      for (const [locale, text] of Object.entries(old.values)) if (locale !== field.sourceLocale) field.write(locale, text);
      return [];
    }
    return [{ field, targets: translationLocales(input.config, field, input.scopeLocale) }];
  });
  await translateFields(changes, input.namespace, input.provider);
  return changes.length > 0;
}

/** Prepare a newly selected scope language once, then keep using the stored copy. */
export async function translateMissingConfiguredLocale(input: {
  config: Record<string, unknown>; namespace: string; locale: string; provider: ConfiguredTextTranslationProvider;
}): Promise<boolean> {
  const changes = textFields(input.config, input.namespace)
    .filter(field => !Object.hasOwn(field.values, input.locale))
    .map(field => ({ field, targets: [input.locale] }));
  await translateFields(changes, input.namespace, input.provider);
  return changes.length > 0;
}

function translationLocales(config: Record<string, unknown>, field: TextField, scopeLocale: string): string[] {
  const catalogs = (config.messages as { catalogs: Record<string, unknown> }).catalogs;
  return [...new Set([...Object.keys(catalogs), ...Object.keys(field.values), scopeLocale])].filter(locale => locale !== field.sourceLocale);
}

async function translateFields(changes: Array<{ field: TextField; targets: string[] }>, namespace: string, getProvider: ConfiguredTextTranslationProvider): Promise<void> {
  const writes: Array<() => void> = [];
  const batches = new Map<string, Array<{ field: TextField; protectedText: ReturnType<typeof protectTemplateSyntax> }>>();
  for (const { field, targets } of changes) {
    const protectedText = protectTemplateSyntax(field.source);
    const hasProse = /\p{L}/u.test(protectedText.text.replace(/\{WABP_KEEP_[a-f0-9]+_\d+\}/gu, ''));
    for (const target of targets) {
      if (target === field.sourceLocale || !hasProse) { writes.push(() => field.write(target, field.source)); continue; }
      const key = JSON.stringify([field.sourceLocale, target]);
      const group = batches.get(key) ?? [];
      group.push({ field, protectedText }); batches.set(key, group);
    }
  }
  const provider = batches.size ? await getProvider() : undefined;
  for (const [key, group] of batches) {
    const [sourceLocale, targetLocale] = JSON.parse(key) as [string, string];
    for (let offset = 0; offset < group.length; offset += 24) {
      const batch = group.slice(offset, offset + 24);
      const entries = batch.map(({ field, protectedText }) => buildTranslationEntry({ namespace, key: field.id, source: protectedText.text }));
      try {
        const results = await provider!.translateBatch({ sourceLocale, targetLocale, entries });
        if (results.length !== entries.length || new Set(results.map(result => result.key)).size !== results.length) throw new Error('Missing or duplicate translations.');
        for (const [index, entry] of entries.entries()) {
          const result = results.find(result => result.key === entry.key && result.namespace === namespace);
          const { field, protectedText } = batch[index]!;
          if (!result || !result.translated.trim() || result.translated.length > 65536 || result.warnings?.length
            || validateTranslatedValue(entry, result.translated).length) throw new Error('Translation did not preserve the template.');
          const text = protectedText.restore(result.translated);
          writes.push(() => field.write(targetLocale, text));
        }
      } catch {
        throw Object.assign(new Error(`Automatic translation to ${targetLocale} failed. Nothing was saved. Your draft is kept; retry the save.`), { statusCode: 503 });
      }
    }
  }
  for (const write of writes) write();
}
