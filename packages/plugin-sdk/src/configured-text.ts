import { z } from 'zod';

const localeSchema = z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u);
export const localizedTextSchema = z.object({
  $text: z.record(localeSchema, z.string().max(65536)),
  defaultLocale: localeSchema.default('en')
}).strict().refine(value => Object.hasOwn(value.$text, value.defaultLocale), 'The default language must have saved text.');
export type LocalizedText = z.infer<typeof localizedTextSchema>;

/** Persisted community wording. Package catalogs are seeds, never runtime fallbacks. */
export const configuredMessagesSchema = z.object({
  version: z.literal(1),
  namespace: z.string().min(1),
  defaultLocale: localeSchema,
  catalogs: z.record(localeSchema, z.record(z.string(), z.string().max(65536)))
}).strict().superRefine((value, ctx) => {
  if (!value.catalogs[value.defaultLocale]) ctx.addIssue({ code: 'custom', message: 'Missing default language.' });
  for (const catalog of Object.values(value.catalogs)) {
    if (Object.keys(catalog).some(key => !key.startsWith(`${value.namespace}.`))) {
      ctx.addIssue({ code: 'custom', message: 'Message key belongs to another namespace.' });
    }
  }
});
export type ConfiguredMessages = z.infer<typeof configuredMessagesSchema>;

export function isLocalizedText(value: unknown): value is LocalizedText {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && '$text' in value);
}

/**
 * 12-09 (Core API 0.3.75): a validation issue about ONE language of a saved text ends its path with `'$text', locale`,
 * e.g. ['eventProfiles', 0, 'poll', 'titleTemplate', '$text', 'en']. It means the source wording passed and only that
 * translation failed; the host then stores the source wording in that language until it is translated again, instead
 * of refusing the save (an old translation must not block a fix of its source).
 */
export function localizedTextIssuePath(fieldPath: ReadonlyArray<string | number>, locale: string): Array<string | number> {
  return [...fieldPath, '$text', locale];
}

/** The field and language of an issue path built by localizedTextIssuePath, or undefined for any other path. */
export function localizedTextIssueTarget(path: ReadonlyArray<PropertyKey>): { fieldPath: Array<string | number>; locale: string } | undefined {
  if (path.length < 3 || path[path.length - 2] !== '$text') return undefined;
  const locale = path[path.length - 1];
  if (typeof locale !== 'string' || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u.test(locale)) return undefined;
  const fieldPath = path.slice(0, -2);
  return fieldPath.every((part): part is string | number => typeof part === 'string' || typeof part === 'number')
    ? { fieldPath: fieldPath as Array<string | number>, locale } : undefined;
}

export function savedText(value: LocalizedText, locale: string, fallbackLocales: string[] = []): string {
  for (const candidate of [...new Set([locale, locale.split('-')[0]!, ...fallbackLocales, value.defaultLocale])]) {
    if (Object.hasOwn(value.$text, candidate)) return value.$text[candidate]!;
  }
  throw new Error('Saved text has no default language.');
}

export function resolveLocalizedTextTree(value: unknown, locale: string, fallbackLocales: string[] = []): unknown {
  if (isLocalizedText(value)) return savedText(localizedTextSchema.parse(value), locale, fallbackLocales);
  if (Array.isArray(value)) return value.map(item => resolveLocalizedTextTree(item, locale, fallbackLocales));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveLocalizedTextTree(item, locale, fallbackLocales)]));
  return value;
}

/** Preserve canonical variants when a legacy runtime writes an already resolved config.
 * Structural arrays are matched by stable id/key, never by position after a reorder. */
export function preserveLocalizedTextTree(next: unknown, previous: unknown): unknown {
  if (isLocalizedText(next)) return next;
  if (isLocalizedText(previous) && typeof next === 'string') {
    if (Object.values(previous.$text).includes(next)) return previous;
    // A changed plain string is a new override. Other locales fall back to it.
    return { ...previous, $text: { [previous.defaultLocale]: next } };
  }
  if (Array.isArray(next)) return next.map((item, index) => {
    const prior = Array.isArray(previous) ? previous : [];
    const identity = item && typeof item === 'object' ? (item.id ?? item.key) : undefined;
    return preserveLocalizedTextTree(item, identity === undefined ? prior[index] : prior.find(row => row && (row.id ?? row.key) === identity));
  });
  if (next && typeof next === 'object') {
    const prior = previous && typeof previous === 'object' ? previous as Record<string, unknown> : {};
    return Object.fromEntries(Object.entries(next).map(([key, item]) => [key, preserveLocalizedTextTree(item, prior[key])]));
  }
  return next;
}
