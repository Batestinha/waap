import type { PrismaClient } from '@prisma/client';
import { configuredMessagesSchema, isLocalizedText, localizedTextSchema } from '../../../packages/plugin-sdk/src/configuration';
import { protectTemplateSyntax } from './protectedTranslationText';
import type { AppConfig } from '../config/runtimeConfig';
import { RoutedTranslationProvider, type TranslationContext } from './routedTranslation';
import { buildTranslationEntry, validateTranslatedValue, type TranslationProvider } from './languagePackTranslation';
import { CORE_MESSAGE_NAMESPACE } from './defaultCatalog';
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
  const fields: TextField[] = [];
  if (messages.success && messages.data.namespace === namespace) {
    const { defaultLocale, catalogs } = config.messages as typeof messages.data;
    for (const [key, source] of Object.entries(catalogs[defaultLocale]!)) {
      fields.push({
        id: key, path: ['messages', 'catalogs', defaultLocale, key], source, sourceLocale: defaultLocale,
        values: Object.fromEntries(Object.entries(catalogs).flatMap(([locale, catalog]) => typeof catalog[key] === 'string' ? [[locale, catalog[key]!]] : [])),
        write: (locale, text) => { (catalogs[locale] ??= {})[key] = text; }
      });
    }
  }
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

/** Whole-object editors may resubmit stale variants. Match by field identity so an
 * unrelated edit or a reorder preserves the translations of untouched defaults. */
export function saveChangedPluginText(input: {
  config: Record<string, unknown>; previous: Record<string, unknown>; namespace: string; scopeLocale?: string | undefined;
}): void {
  const previous = new Map(textFields(input.previous, input.namespace).map(field => [field.id, field]));
  for (const field of textFields(input.config, input.namespace)) {
    const old = previous.get(field.id);
    if (old?.source === field.source && old.sourceLocale === field.sourceLocale) {
      for (const [locale, text] of Object.entries(old.values)) field.write(locale, text);
      continue;
    }
    for (const target of translationLocales(input.config, field, input.scopeLocale ?? field.sourceLocale)) {
      field.write(target, field.source);
    }
  }
}

/** Plugin overrides apply verbatim in every locale. Only platform replies queue a translation. */
export function deferConfiguredFieldTranslation(input: {
  config: Record<string, unknown>; fieldPath: FieldPath; namespace: string; scopeLocale: string; sourceLocale?: string | undefined;
}): string[] {
  const field = textFields(input.config, input.namespace).find(field => JSON.stringify(field.path) === JSON.stringify(input.fieldPath));
  if (!field) throw Object.assign(new Error('Edit the source wording.'), { statusCode: 400 });
  const sourceLocale = input.sourceLocale === undefined ? field.sourceLocale : normalizeLocale(input.sourceLocale);
  if (sourceLocale !== field.sourceLocale && !field.setSourceLocale) {
    throw Object.assign(new Error('This message shares its original language with its catalog.'), { statusCode: 400 });
  }
  // Relabel the original without promoting a generated variant.
  const relabeled = { ...field, sourceLocale };
  const targets = translationLocales(input.config, relabeled, input.scopeLocale);
  if (sourceLocale !== field.sourceLocale) {
    field.write(sourceLocale, field.source);
    field.setSourceLocale!(sourceLocale);
  }
  if (input.namespace === CORE_MESSAGE_NAMESPACE && targets.length && hasProse(field.source)) return [field.id];
  for (const target of targets) field.write(target, field.source);
  return [];
}

/**
 * 12-09: a translation must not block a fix of its source. Each issue path ending with ['$text', locale]
 * (localizedTextIssuePath in the SDK) names a translation the plugin refused while its source passed; that language
 * takes the source wording. Returns the ids of the fields changed.
 */
export function keepSourceWordingForIssues(config: Record<string, unknown>, namespace: string,
  issuePaths: ReadonlyArray<ReadonlyArray<string | number>>): string[] {
  const wanted = issuePaths.flatMap(path => path.length >= 3 && path[path.length - 2] === '$text' && typeof path[path.length - 1] === 'string'
    ? [{ key: JSON.stringify(path.slice(0, -2)), locale: path[path.length - 1] as string }] : []);
  if (!wanted.length) return [];
  const ids = new Set<string>();
  for (const field of textFields(config, namespace)) {
    const key = JSON.stringify(field.path.slice(0, -2));
    for (const target of wanted) {
      if (target.key !== key || target.locale === field.sourceLocale || field.values[target.locale] === field.source) continue;
      field.write(target.locale, field.source); ids.add(field.id);
    }
  }
  return [...ids];
}

/**
 * The same for a plugin that does not say which language failed: every text whose authored wording differs from
 * `previous` takes its source wording in all its other languages.
 */
export function keepSourceWordingForChangedText(config: Record<string, unknown>, previous: Record<string, unknown>, namespace: string): string[] {
  const before = new Map(textFields(previous, namespace).map(field => [field.id, field]));
  const ids: string[] = [];
  for (const field of textFields(config, namespace)) {
    const old = before.get(field.id);
    if (old && old.source === field.source && old.sourceLocale === field.sourceLocale) continue;
    let wrote = false;
    for (const [locale, text] of Object.entries(field.values)) {
      if (locale !== field.sourceLocale && text !== field.source) { field.write(locale, field.source); wrote = true; }
    }
    if (wrote) ids.push(field.id);
  }
  return ids;
}

/** Translate the listed fields' current wording into a private copy. Ids no longer present are skipped. */
export async function translatePendingConfiguredText(input: {
  config: Record<string, unknown>; namespace: string; scopeLocale: string; fieldIds: readonly string[];
  provider: ConfiguredTextTranslationProvider;
}): Promise<void> {
  const wanted = new Set(input.fieldIds);
  const changes = textFields(input.config, input.namespace).filter(field => wanted.has(field.id))
    .map(field => ({ field, targets: translationLocales(input.config, field, input.scopeLocale) }));
  // Jobs saved by earlier versions can resume after an upgrade. Finish plugin jobs
  // locally, using the same optimistic source check as the old background worker.
  if (input.namespace !== CORE_MESSAGE_NAMESPACE) {
    for (const { field, targets } of changes) for (const target of targets) field.write(target, field.source);
    return;
  }
  await translateFields(changes, input.namespace, input.provider);
}

/** Copy finished translations into the latest stored wording, only where its source is still the one that was
 * translated. Returns the ids that are done: translated, or no longer there. */
export function applyTranslatedConfiguredText(input: {
  config: Record<string, unknown>; translated: Record<string, unknown>; namespace: string; fieldIds: readonly string[];
}): string[] {
  const latest = new Map(textFields(input.config, input.namespace).map(field => [field.id, field]));
  const translated = new Map(textFields(input.translated, input.namespace).map(field => [field.id, field]));
  return input.fieldIds.filter(id => {
    const field = latest.get(id);
    if (!field) return true;
    const done = translated.get(id);
    if (!done || done.source !== field.source || done.sourceLocale !== field.sourceLocale) return false;
    for (const [locale, text] of Object.entries(done.values)) if (locale !== field.sourceLocale) field.write(locale, text);
    return true;
  });
}

/** What an operator wrote: generated translations change in the background and never count as a conflict. */
export function authoredConfiguredText(value: unknown): unknown {
  if (isLocalizedText(value)) {
    const text = value as { $text: Record<string, string>; defaultLocale: string };
    return { ...text, $text: Object.hasOwn(text.$text, text.defaultLocale) ? { [text.defaultLocale]: text.$text[text.defaultLocale] } : {} };
  }
  const messages = configuredMessagesSchema.safeParse(value);
  if (messages.success) {
    const source = messages.data.catalogs[messages.data.defaultLocale];
    return { ...(value as Record<string, unknown>), catalogs: { [messages.data.defaultLocale]: source } };
  }
  if (Array.isArray(value)) return value.map(authoredConfiguredText);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, authoredConfiguredText(item)]));
  return value;
}

function hasProse(source: string): boolean {
  return /\p{L}/u.test(protectTemplateSyntax(source).text.replace(/\{WABP_KEEP_[a-f0-9]+_\d+\}/gu, ''));
}

export function needsConfiguredLocale(config: Record<string, unknown>, namespace: string, locale: string): boolean {
  return textFields(config, namespace).some(field => !Object.hasOwn(field.values, locale));
}

/** Only a known package default may go to a provider when adding a plugin language.
 * Unknown or customized wording falls back to the original, including legacy saves. */
export async function translateMissingConfiguredLocale(input: {
  config: Record<string, unknown>; namespace: string; locale: string; provider: ConfiguredTextTranslationProvider;
  defaults?: Record<string, unknown> | undefined;
}): Promise<boolean> {
  const missing = textFields(input.config, input.namespace).filter(field => !Object.hasOwn(field.values, input.locale));
  if (!missing.length) return false;
  const defaults = new Map(textFields(input.defaults ?? {}, input.namespace).map(field => [field.id, field]));
  const changes: Array<{ field: TextField; targets: string[] }> = [];
  const copies: Array<() => void> = [];
  for (const field of missing) {
    const seed = defaults.get(field.id);
    if (input.namespace !== CORE_MESSAGE_NAMESPACE && seed?.values[field.sourceLocale] !== field.source) {
      copies.push(() => field.write(input.locale, field.source));
    } else if (seed?.values[input.locale] !== undefined) {
      copies.push(() => field.write(input.locale, seed.values[input.locale]!));
    } else {
      changes.push({ field, targets: [input.locale] });
    }
  }
  await translateFields(changes, input.namespace, input.provider);
  for (const copy of copies) copy();
  return true;
}

function translationLocales(config: Record<string, unknown>, field: TextField, scopeLocale: string): string[] {
  const catalogs = (config.messages as { catalogs?: Record<string, unknown> } | undefined)?.catalogs ?? {};
  return [...new Set([...Object.keys(catalogs), ...Object.keys(field.values), scopeLocale])].filter(locale => locale !== field.sourceLocale);
}

async function translateFields(changes: Array<{ field: TextField; targets: string[] }>, namespace: string, getProvider: ConfiguredTextTranslationProvider): Promise<void> {
  const writes: Array<() => void> = [];
  const batches = new Map<string, Array<{ field: TextField; protectedText: ReturnType<typeof protectTemplateSyntax> }>>();
  for (const { field, targets } of changes) {
    const protectedText = protectTemplateSyntax(field.source);
    const prose = hasProse(field.source);
    for (const target of targets) {
      if (target === field.sourceLocale || !prose) { writes.push(() => field.write(target, field.source)); continue; }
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
        throw Object.assign(new Error(`Automatic translation to ${targetLocale} failed. Nothing was saved. Your draft is kept; retry the save.`), { statusCode: 503, targetLocale });
      }
    }
  }
  for (const write of writes) write();
}
