export type MessageValue = string | number | boolean | Date | null | undefined;
export type MessageParams = Record<string, MessageValue>;
export type MessageCatalog = Record<string, string>;
export type TranslateFn = (key: string, params?: MessageParams | undefined) => string;

export type LocalePreferenceSubjectKind = 'GLOBAL' | 'PROFILE' | 'GROUP' | 'IDENTITY';

export interface LanguagePackSubject {
  kind: LocalePreferenceSubjectKind;
  subjectId: string;
}

export interface ResolvedLocale {
  locale: string;
  source: LocalePreferenceSubjectKind | 'DEFAULT';
  subjectId?: string | undefined;
  languagePackSubjects: LanguagePackSubject[];
}

export interface PluginTextTranslationInput {
  text: string;
  sourceLocale: string;
  targetLocale: string;
  signal?: AbortSignal | undefined;
}
export type PluginTextTranslationResult =
  | { kind: 'translated'; text: string }
  | { kind: 'unavailable'; reason: 'unit' | 'invalid-input' | 'cancelled' | 'no-route' | 'budget' };

export interface PluginTranslationService {
  /** For plugin-owned content in the current invocation. The caller owns any saved result. */
  translateText(input: PluginTextTranslationInput): Promise<PluginTextTranslationResult>;
}
