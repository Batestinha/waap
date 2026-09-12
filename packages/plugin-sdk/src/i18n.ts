export type MessageValue = string | number | boolean | Date | null | undefined;
export type MessageParams = Record<string, MessageValue>;
export type MessageCatalog = Record<string, string>;
export type TranslateFn = (key: string, params?: MessageParams | undefined) => string;

export type LocalePreferenceSubjectKind = 'GLOBAL' | 'SCOPE' | 'GROUP' | 'IDENTITY';

export interface LanguagePackScope {
  kind: LocalePreferenceSubjectKind;
  subjectId: string;
}

export interface ResolvedLocale {
  locale: string;
  source: LocalePreferenceSubjectKind | 'DEFAULT';
  subjectId?: string | undefined;
  languagePackScopes: LanguagePackScope[];
}
