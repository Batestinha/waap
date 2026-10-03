const LOCALE_PATTERN = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/;

export function normalizeLocale(input: string): string {
  const trimmed = input.trim();
  if (!LOCALE_PATTERN.test(trimmed)) {
    throw new Error(`Invalid locale: ${input}`);
  }

  const parts = trimmed.replace(/_/g, '-').split('-');
  const language = parts[0];
  if (!language) {
    throw new Error(`Invalid locale: ${input}`);
  }

  return [
    language.toLowerCase(),
    ...parts.slice(1).map(normalizeLocalePart)
  ].join('-');
}

export function localeFallbacks(locale: string, fallbackLocale?: string | undefined, defaultLocale = 'en'): string[] {
  const normalized = normalizeLocale(locale);
  const candidates: string[] = [normalized];
  const parts = normalized.split('-');
  while (parts.length > 1) {
    parts.pop();
    candidates.push(parts.join('-'));
  }
  if (fallbackLocale) {
    candidates.push(...localeFallbacks(fallbackLocale, undefined, defaultLocale));
  }
  candidates.push(normalizeLocale(defaultLocale), 'en');
  return [...new Set(candidates)];
}

export function isValidLocale(input: string): boolean {
  try {
    normalizeLocale(input);
    return true;
  } catch {
    return false;
  }
}

function normalizeLocalePart(part: string): string {
  if (/^[A-Za-z]{4}$/.test(part)) {
    return `${part[0]?.toUpperCase() ?? ''}${part.slice(1).toLowerCase()}`;
  }
  if (/^(?:[A-Za-z]{2}|\d{3})$/.test(part)) {
    return part.toUpperCase();
  }
  return part.toLowerCase();
}
