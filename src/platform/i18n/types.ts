import type { NormalizedMessage } from '../transport/transportTypes';
import type { MessageActor } from '../identity/messageActor';

export type LocalePreferenceSubjectKind = 'GLOBAL' | 'SCOPE' | 'GROUP' | 'IDENTITY';

export interface LanguagePackScope {
  kind: LocalePreferenceSubjectKind;
  subjectId: string;
}

export type MessageValue = string | number | boolean | Date | null | undefined;
export type MessageParams = Record<string, MessageValue>;
export type MessageCatalog = Record<string, string>;

export type TranslateFn = (key: string, params?: MessageParams | undefined) => string;

export interface LanguagePackManifest {
  packId: string;
  version: string;
  locale: string;
  displayName: string;
  fallbackLocale?: string | undefined;
  namespaces: string[];
}

export interface LanguagePackDefinition {
  manifest: LanguagePackManifest;
  catalogs: Record<string, MessageCatalog>;
  source?: string | undefined;
}

export interface LocaleResolutionContext {
  message: NormalizedMessage;
  actor?: MessageActor | undefined;
  scopeId?: string | undefined;
}

export interface ResolvedLocale {
  locale: string;
  source: LocalePreferenceSubjectKind | 'DEFAULT';
  subjectId?: string | undefined;
  languagePackScopes: LanguagePackScope[];
}
