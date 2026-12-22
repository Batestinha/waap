import type { NormalizedMessage } from '../transport/transportTypes';
import type { MessageActor } from '../identity/messageActor';

import type { LanguagePackSubject } from '../../../packages/plugin-sdk/src/i18n';
export type { LocalePreferenceSubjectKind, LanguagePackSubject, ResolvedLocale } from '../../../packages/plugin-sdk/src/i18n';

import type { MessageCatalog } from '../../../packages/plugin-sdk/src/i18n';
export type { MessageValue, MessageParams, MessageCatalog, TranslateFn } from '../../../packages/plugin-sdk/src/i18n';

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
  unitId?: string | undefined;
}
