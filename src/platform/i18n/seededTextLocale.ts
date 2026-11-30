import { configuredMessagesSchema, isLocalizedText, type LocalizedText } from '../../../packages/plugin-sdk/src/configuration';

/**
 * Wording a plugin ships is a seed. Until a community stores it, its original language is the
 * community's own when the plugin ships that language, so the operator edits the text members
 * read and other languages are translated from it. Stored text keeps the language it was saved
 * with; only an explicit "Original language" change moves it.
 *
 * `config` is a parsed configuration (mutated in place); `stored` is the raw stored value at the
 * same position, or undefined when nothing is stored there yet. Returns how many sources moved.
 */
export function sourceSeededTextInLocale(config: unknown, stored: unknown, locale: string): number {
  let moved = sourceSeededCatalogInLocale(config, stored, locale) ? 1 : 0;
  const walk = (value: unknown, saved: unknown): void => {
    if (isLocalizedText(value)) {
      if (!isLocalizedText(saved) && moveSource(value, locale)) moved += 1;
      return;
    }
    if (Array.isArray(value)) {
      const prior = Array.isArray(saved) ? saved : [];
      value.forEach((item, index) => {
        const identity = item && typeof item === 'object' ? (item as { id?: unknown; key?: unknown }).id ?? (item as { key?: unknown }).key : undefined;
        walk(item, identity === undefined
          ? prior[index]
          : prior.find(row => row && typeof row === 'object' && ((row as { id?: unknown }).id ?? (row as { key?: unknown }).key) === identity));
      });
      return;
    }
    if (value && typeof value === 'object') {
      const prior = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as Record<string, unknown> : {};
      for (const [key, item] of Object.entries(value)) if (key !== 'messages') walk(item, prior[key]);
    }
  };
  walk(config, stored);
  return moved;
}

function moveSource(value: LocalizedText, locale: string): boolean {
  if (value.defaultLocale === locale) return false;
  const text = value.$text[locale];
  if (typeof text !== 'string' || !text.trim()) return false;
  value.defaultLocale = locale;
  return true;
}

/** A seeded catalog moves only when the community's language covers every source message. */
function sourceSeededCatalogInLocale(config: unknown, stored: unknown, locale: string): boolean {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  const messages = (config as Record<string, unknown>).messages;
  const parsed = configuredMessagesSchema.safeParse(messages);
  if (!parsed.success || parsed.data.defaultLocale === locale) return false;
  const savedMessages = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>).messages : undefined;
  if (configuredMessagesSchema.safeParse(savedMessages).success) return false;
  const source = parsed.data.catalogs[parsed.data.defaultLocale]!;
  const target = parsed.data.catalogs[locale];
  if (!target || Object.keys(source).some(key => typeof target[key] !== 'string' || !target[key]!.trim())) return false;
  (messages as { defaultLocale: string }).defaultLocale = locale;
  return true;
}
