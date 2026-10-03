import * as chrono from 'chrono-node';

export type ChronoNaturalDateParser = typeof chrono.en.casual;

export type NaturalDateParserReadiness =
  | {
      ready: true;
      locale: string;
      language: string;
    }
  | {
      ready: false;
      locale: string;
      language: string;
      reason: 'unsupported_locale';
    };

const readiedLocales = new Set<string>();

export function chronoParserForLocale(locale: string): ChronoNaturalDateParser | undefined {
  const language = naturalDateLocaleLanguage(locale);
  const normalized = locale.toLowerCase();
  switch (language) {
    case 'de':
      return chrono.de.casual;
    case 'en':
      return normalized === 'en-gb' ? chrono.en.GB : chrono.en.casual;
    case 'es':
      return chrono.es.casual;
    case 'fi':
      return chrono.fi.casual;
    case 'fr':
      return chrono.fr.casual;
    case 'it':
      return chrono.it.casual;
    case 'ja':
      return chrono.ja.casual;
    case 'nl':
      return chrono.nl.casual;
    case 'pt':
      return chrono.pt.casual;
    case 'ru':
      return chrono.ru.casual;
    case 'sv':
      return chrono.sv.casual;
    case 'uk':
      return chrono.uk.casual;
    case 'vi':
      return chrono.vi.casual;
    case 'zh':
      if (normalized.includes('hant') || normalized.includes('tw') || normalized.includes('hk')) {
        return chrono.zh.hant.casual;
      }
      return chrono.zh.hans.casual;
    default:
      return undefined;
  }
}

export function readyNaturalDateParserForLocale(locale: string): NaturalDateParserReadiness {
  const normalized = locale.trim() || 'en';
  const language = naturalDateLocaleLanguage(normalized);
  const parser = chronoParserForLocale(normalized);
  if (!parser) {
    return {
      ready: false,
      locale: normalized,
      language,
      reason: 'unsupported_locale'
    };
  }

  const key = normalized.toLowerCase();
  if (!readiedLocales.has(key)) {
    parser.parse('2026-01-02 00:00', {
      instant: new Date('2026-01-01T00:00:00.000Z'),
      timezone: 0
    }, {
      forwardDate: true
    });
    readiedLocales.add(key);
  }

  return {
    ready: true,
    locale: normalized,
    language
  };
}

export function isNaturalDateParserReadyForLocale(locale: string): boolean {
  return readiedLocales.has((locale.trim() || 'en').toLowerCase());
}

function naturalDateLocaleLanguage(locale: string): string {
  return locale.trim().split('-')[0]?.toLowerCase() || 'en';
}
