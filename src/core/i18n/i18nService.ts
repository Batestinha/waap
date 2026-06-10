import { Prisma, type PrismaClient } from '@prisma/client';
import { CORE_EN_MESSAGES, CORE_MESSAGE_NAMESPACE } from './defaultCatalog';
import { localeFallbacks, normalizeLocale } from './locale';
import { readLanguagePackDirectory } from './languagePackLoader';
import {
  languagePackCatalogsSchema,
  languagePackManifestSchema
} from './schemas';
import type {
  LanguagePackDefinition,
  LanguagePackManifest,
  LanguagePackScope,
  LocalePreferenceSubjectKind,
  LocaleResolutionContext,
  MessageCatalog,
  MessageParams,
  ResolvedLocale,
  TranslateFn
} from './types';

interface I18nServiceOptions {
  db?: PrismaClient | undefined;
  defaultLocale?: string | undefined;
}

interface LocalePreferenceRecord {
  subjectKind: LocalePreferenceSubjectKind;
  subjectId: string;
  locale: string;
}

interface InstalledPackRecord {
  scopeKind: LocalePreferenceSubjectKind;
  scopeId: string;
  packId: string;
  version: string;
  locale: string;
  displayName: string;
  source?: string | null | undefined;
  enabled: boolean;
}

const GLOBAL_LANGUAGE_PACK_SCOPE: LanguagePackScope = {
  kind: 'GLOBAL',
  subjectId: 'global'
};

export class I18nService {
  private readonly catalogs = new Map<string, Map<string, Map<string, string>>>();
  private readonly localeFallbackByScopeLocale = new Map<string, string>();
  private readonly installedLocaleNamesByScopeLocale = new Map<string, string>();
  private readonly defaultCatalogs: Array<{ locale: string; namespace: string; catalog: MessageCatalog }> = [];
  private readonly defaultLocale: string;

  constructor(private readonly options: I18nServiceOptions = {}) {
    this.defaultLocale = normalizeLocale(options.defaultLocale ?? 'en');
    this.defaultCatalogs.push({
      locale: this.defaultLocale,
      namespace: CORE_MESSAGE_NAMESPACE,
      catalog: CORE_EN_MESSAGES
    });
    this.registerDefaults();
  }

  getDefaultLocale(): string {
    return this.defaultLocale;
  }

  registerCatalog(locale: string, namespace: string, catalog: MessageCatalog): void {
    this.registerScopedCatalog(GLOBAL_LANGUAGE_PACK_SCOPE, locale, namespace, catalog);
  }

  registerScopedCatalog(scope: LanguagePackScope, locale: string, namespace: string, catalog: MessageCatalog): void {
    const normalizedScope = normalizeLanguagePackScope(scope);
    const normalizedLocale = normalizeLocale(locale);
    const scopeCatalogs = this.catalogs.get(scopeKey(normalizedScope)) ?? new Map<string, Map<string, string>>();
    const localeCatalog = scopeCatalogs.get(normalizedLocale) ?? new Map<string, string>();
    for (const [key, value] of Object.entries(catalog)) {
      const fullKey = key.startsWith(`${namespace}.`) ? key : `${namespace}.${key}`;
      localeCatalog.set(fullKey, value);
    }
    scopeCatalogs.set(normalizedLocale, localeCatalog);
    this.catalogs.set(scopeKey(normalizedScope), scopeCatalogs);
  }

  registerDefaultCatalog(locale: string, namespace: string, catalog: MessageCatalog): void {
    const normalizedLocale = normalizeLocale(locale);
    const existing = this.defaultCatalogs.find((entry) => entry.locale === normalizedLocale && entry.namespace === namespace);
    if (existing) {
      existing.catalog = catalog;
    } else {
      this.defaultCatalogs.push({
        locale: normalizedLocale,
        namespace,
        catalog
      });
    }
    this.registerScopedCatalog(GLOBAL_LANGUAGE_PACK_SCOPE, normalizedLocale, namespace, catalog);
  }

  registerLanguagePack(pack: LanguagePackDefinition, scope: LanguagePackScope = GLOBAL_LANGUAGE_PACK_SCOPE): void {
    const normalizedScope = normalizeLanguagePackScope(scope);
    const manifest = languagePackManifestSchema.parse(pack.manifest);
    const catalogs = languagePackCatalogsSchema.parse(pack.catalogs);
    for (const namespace of manifest.namespaces) {
      const catalog = catalogs[namespace];
      if (!catalog) {
        throw new Error(`Language pack ${manifest.packId} is missing catalog ${namespace}.`);
      }
      this.registerScopedCatalog(normalizedScope, manifest.locale, namespace, catalog);
    }
    this.installedLocaleNamesByScopeLocale.set(scopedLocaleKey(normalizedScope, manifest.locale), manifest.displayName);
    if (manifest.fallbackLocale) {
      this.localeFallbackByScopeLocale.set(scopedLocaleKey(normalizedScope, manifest.locale), manifest.fallbackLocale);
    }
  }

  async loadInstalledLanguagePacks(): Promise<void> {
    if (!this.options.db) {
      return;
    }

    const packs = await this.options.db.languagePackInstallation.findMany({
      where: { enabled: true }
    });
    for (const pack of packs) {
      this.registerLanguagePack({
        manifest: languagePackManifestSchema.parse(pack.manifestJson),
        catalogs: languagePackCatalogsSchema.parse(pack.catalogsJson),
        ...(pack.source ? { source: pack.source } : {})
      }, {
        kind: pack.scopeKind as LocalePreferenceSubjectKind,
        subjectId: pack.scopeId
      });
    }
  }

  async reloadInstalledLanguagePacks(): Promise<void> {
    this.catalogs.clear();
    this.localeFallbackByScopeLocale.clear();
    this.installedLocaleNamesByScopeLocale.clear();
    this.registerDefaults();
    await this.loadInstalledLanguagePacks();
  }

  async installFromDirectory(
    sourcePath: string,
    scope: LanguagePackScope = GLOBAL_LANGUAGE_PACK_SCOPE
  ): Promise<LanguagePackManifest> {
    const db = this.requireDb();
    const normalizedScope = normalizeLanguagePackScope(scope);
    const definition = await readLanguagePackDirectory(sourcePath);
    await db.languagePackInstallation.upsert({
      where: {
        scopeKind_scopeId_packId_version_locale: {
          scopeKind: normalizedScope.kind,
          scopeId: normalizedScope.subjectId,
          packId: definition.manifest.packId,
          version: definition.manifest.version,
          locale: definition.manifest.locale
        }
      },
      create: {
        scopeKind: normalizedScope.kind,
        scopeId: normalizedScope.subjectId,
        packId: definition.manifest.packId,
        version: definition.manifest.version,
        locale: definition.manifest.locale,
        displayName: definition.manifest.displayName,
        source: definition.source ?? null,
        enabled: true,
        manifestJson: toJsonInput(definition.manifest),
        catalogsJson: toJsonInput(definition.catalogs)
      },
      update: {
        displayName: definition.manifest.displayName,
        source: definition.source ?? null,
        enabled: true,
        manifestJson: toJsonInput(definition.manifest),
        catalogsJson: toJsonInput(definition.catalogs)
      }
    });
    this.registerLanguagePack(definition, normalizedScope);
    return definition.manifest;
  }

  async validateDirectory(sourcePath: string): Promise<LanguagePackManifest> {
    return (await readLanguagePackDirectory(sourcePath)).manifest;
  }

  async setPackLocaleEnabled(
    locale: string,
    enabled: boolean,
    scope: LanguagePackScope = GLOBAL_LANGUAGE_PACK_SCOPE
  ): Promise<number> {
    const normalizedScope = normalizeLanguagePackScope(scope);
    const normalizedLocale = normalizeLocale(locale);
    const updated = await this.requireDb().languagePackInstallation.updateMany({
      where: {
        scopeKind: normalizedScope.kind,
        scopeId: normalizedScope.subjectId,
        locale: normalizedLocale
      },
      data: { enabled }
    });
    await this.reloadInstalledLanguagePacks();
    return updated.count;
  }

  async listInstalledPacks(scope?: LanguagePackScope | undefined): Promise<InstalledPackRecord[]> {
    if (!this.options.db) {
      return [];
    }
    const normalizedScope = scope ? normalizeLanguagePackScope(scope) : undefined;
    const packs = await this.options.db.languagePackInstallation.findMany({
      ...(normalizedScope ? {
        where: {
          scopeKind: normalizedScope.kind,
          scopeId: normalizedScope.subjectId
        }
      } : {}),
      orderBy: [{ scopeKind: 'asc' }, { scopeId: 'asc' }, { locale: 'asc' }, { packId: 'asc' }, { version: 'asc' }]
    });
    return packs.map((pack) => ({
      scopeKind: pack.scopeKind as LocalePreferenceSubjectKind,
      scopeId: pack.scopeId,
      packId: pack.packId,
      version: pack.version,
      locale: pack.locale,
      displayName: pack.displayName,
      source: pack.source,
      enabled: pack.enabled
    }));
  }

  installedLocales(scopes?: LanguagePackScope[] | undefined): string[] {
    const localeSet = new Set<string>();
    for (const scope of this.scopeCandidates(scopes)) {
      const scopeCatalogs = this.catalogs.get(scopeKey(scope));
      if (!scopeCatalogs) {
        continue;
      }
      for (const locale of scopeCatalogs.keys()) {
        localeSet.add(locale);
      }
    }
    return [...localeSet].sort();
  }

  hasLocale(locale: string, scopes?: LanguagePackScope[] | undefined): boolean {
    const normalizedLocale = normalizeLocale(locale);
    return this.scopeCandidates(scopes).some((scope) =>
      this.catalogs.get(scopeKey(scope))?.has(normalizedLocale) ?? false
    );
  }

  hasLocaleForSubject(subjectKind: LocalePreferenceSubjectKind, subjectId: string, locale: string): boolean {
    return this.hasLocale(locale, this.scopeCandidatesForSubject(subjectKind, subjectId));
  }

  async setLocalePreference(
    subjectKind: LocalePreferenceSubjectKind,
    subjectId: string,
    locale: string
  ): Promise<void> {
    const normalizedLocale = normalizeLocale(locale);
    if (!this.hasLocaleForSubject(subjectKind, subjectId, normalizedLocale)) {
      throw new Error(`Locale ${normalizedLocale} is not available for ${subjectKind}:${subjectId}.`);
    }
    await this.requireDb().localePreference.upsert({
      where: {
        subjectKind_subjectId: {
          subjectKind,
          subjectId
        }
      },
      create: {
        subjectKind,
        subjectId,
        locale: normalizedLocale
      },
      update: {
        locale: normalizedLocale
      }
    });
  }

  async resolveLocale(input: LocaleResolutionContext): Promise<ResolvedLocale> {
    const languagePackScopes = this.languagePackScopesForContext(input);
    if (!this.options.db) {
      return { locale: this.defaultLocale, source: 'DEFAULT', languagePackScopes };
    }

    const candidates = await this.preferenceCandidates(input);
    for (const candidate of candidates) {
      if (this.hasLocale(candidate.locale, languagePackScopes)) {
        return {
          locale: candidate.locale,
          source: candidate.subjectKind,
          subjectId: candidate.subjectId,
          languagePackScopes
        };
      }
    }

    return { locale: this.defaultLocale, source: 'DEFAULT', languagePackScopes };
  }

  async resolveIdentityLocale(wid: string): Promise<ResolvedLocale> {
    const languagePackScopes = this.scopeCandidatesForSubject('IDENTITY', wid);
    if (!this.options.db) {
      return { locale: this.defaultLocale, source: 'DEFAULT', languagePackScopes };
    }

    const identityPreference = await this.options.db.localePreference.findUnique({
      where: {
        subjectKind_subjectId: {
          subjectKind: 'IDENTITY',
          subjectId: wid
        }
      }
    });
    if (identityPreference && this.hasLocale(identityPreference.locale, languagePackScopes)) {
      return {
        locale: normalizeLocale(identityPreference.locale),
        source: 'IDENTITY',
        subjectId: wid,
        languagePackScopes
      };
    }

    const globalPreference = await this.options.db.localePreference.findUnique({
      where: {
        subjectKind_subjectId: {
          subjectKind: 'GLOBAL',
          subjectId: 'global'
        }
      }
    });
    if (globalPreference && this.hasLocale(globalPreference.locale, languagePackScopes)) {
      return {
        locale: normalizeLocale(globalPreference.locale),
        source: 'GLOBAL',
        subjectId: 'global',
        languagePackScopes
      };
    }

    return { locale: this.defaultLocale, source: 'DEFAULT', languagePackScopes };
  }

  async translatorForIdentity(wid: string): Promise<TranslateFn> {
    const locale = await this.resolveIdentityLocale(wid);
    return this.translator(locale.locale, locale.languagePackScopes);
  }

  translator(locale: string, scopes?: LanguagePackScope[] | undefined): TranslateFn {
    const normalizedLocale = normalizeLocale(locale);
    return (key, params) => this.translate(normalizedLocale, key, params, scopes);
  }

  translate(
    locale: string,
    key: string,
    params: MessageParams = {},
    scopes?: LanguagePackScope[] | undefined
  ): string {
    const fallbackLocale = this.fallbackLocaleFor(locale, scopes);
    for (const candidate of localeFallbacks(locale, fallbackLocale, this.defaultLocale)) {
      for (const scope of this.scopeCandidates(scopes)) {
        const template = this.catalogs.get(scopeKey(scope))?.get(candidate)?.get(key);
        if (template) {
          return formatMessage(template, params);
        }
      }
    }
    return key;
  }

  languagePackScopesForContext(input: LocaleResolutionContext): LanguagePackScope[] {
    const scopes: LanguagePackScope[] = [];
    if (input.message.context === 'group') {
      scopes.push({ kind: 'GROUP', subjectId: input.message.chatId });
      if (input.scopeId) {
        scopes.push({ kind: 'SCOPE', subjectId: input.scopeId });
      }
      return uniqueScopes([...scopes, GLOBAL_LANGUAGE_PACK_SCOPE]);
    }

    const identitySubjectIds = [...new Set([...(input.actor?.aliases ?? []), input.message.senderWid])];
    for (const subjectId of identitySubjectIds) {
      scopes.push({ kind: 'IDENTITY', subjectId });
    }
    if (input.scopeId) {
      scopes.push({ kind: 'SCOPE', subjectId: input.scopeId });
    }
    return uniqueScopes([...scopes, GLOBAL_LANGUAGE_PACK_SCOPE]);
  }

  private async preferenceCandidates(input: LocaleResolutionContext): Promise<LocalePreferenceRecord[]> {
    const db = this.requireDb();
    const candidates: LocalePreferenceRecord[] = [];

    if (input.message.context === 'group') {
      const groupPreference = await db.localePreference.findUnique({
        where: {
          subjectKind_subjectId: {
            subjectKind: 'GROUP',
            subjectId: input.message.chatId
          }
        }
      });
      if (groupPreference) {
        candidates.push(groupPreference as LocalePreferenceRecord);
      }
    } else {
      const identitySubjectIds = [...new Set([...(input.actor?.aliases ?? []), input.message.senderWid])];
      if (identitySubjectIds.length > 0) {
        const rows = await db.localePreference.findMany({
          where: {
            subjectKind: 'IDENTITY',
            subjectId: { in: identitySubjectIds }
          }
        });
        const bySubject = new Map(rows.map((row) => [row.subjectId, row]));
        for (const subjectId of identitySubjectIds) {
          const row = bySubject.get(subjectId);
          if (row) {
            candidates.push(row as LocalePreferenceRecord);
            break;
          }
        }
      }
    }

    if (input.scopeId) {
      const scopePreference = await db.localePreference.findUnique({
        where: {
          subjectKind_subjectId: {
            subjectKind: 'SCOPE',
            subjectId: input.scopeId
          }
        }
      });
      if (scopePreference) {
        candidates.push(scopePreference as LocalePreferenceRecord);
      }
    }

    const globalPreference = await db.localePreference.findUnique({
      where: {
        subjectKind_subjectId: {
          subjectKind: 'GLOBAL',
          subjectId: 'global'
        }
      }
    });
    if (globalPreference) {
      candidates.push(globalPreference as LocalePreferenceRecord);
    }

    return candidates.map((candidate) => ({
      ...candidate,
      locale: normalizeLocale(candidate.locale)
    }));
  }

  private requireDb(): PrismaClient {
    if (!this.options.db) {
      throw new Error('I18nService requires a Prisma client for persistent language pack operations.');
    }
    return this.options.db;
  }

  private registerDefaults(): void {
    for (const entry of this.defaultCatalogs) {
      this.registerScopedCatalog(GLOBAL_LANGUAGE_PACK_SCOPE, entry.locale, entry.namespace, entry.catalog);
      if (entry.locale === this.defaultLocale) {
        this.installedLocaleNamesByScopeLocale.set(scopedLocaleKey(GLOBAL_LANGUAGE_PACK_SCOPE, this.defaultLocale), 'English');
      }
    }
  }

  private fallbackLocaleFor(locale: string, scopes?: LanguagePackScope[] | undefined): string | undefined {
    const normalizedLocale = normalizeLocale(locale);
    for (const scope of this.scopeCandidates(scopes)) {
      const fallbackLocale = this.localeFallbackByScopeLocale.get(scopedLocaleKey(scope, normalizedLocale));
      if (fallbackLocale) {
        return fallbackLocale;
      }
    }
    return undefined;
  }

  private scopeCandidates(scopes?: LanguagePackScope[] | undefined): LanguagePackScope[] {
    if (!scopes || scopes.length === 0) {
      return uniqueScopes([GLOBAL_LANGUAGE_PACK_SCOPE]);
    }
    return uniqueScopes([...scopes.map(normalizeLanguagePackScope), GLOBAL_LANGUAGE_PACK_SCOPE]);
  }

  private scopeCandidatesForSubject(subjectKind: LocalePreferenceSubjectKind, subjectId: string): LanguagePackScope[] {
    const normalizedScope = normalizeLanguagePackScope({ kind: subjectKind, subjectId });
    if (normalizedScope.kind === 'GLOBAL') {
      return [GLOBAL_LANGUAGE_PACK_SCOPE];
    }
    return uniqueScopes([normalizedScope, GLOBAL_LANGUAGE_PACK_SCOPE]);
  }
}

function formatMessage(template: string, params: MessageParams): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) => {
    if (!(key in params)) {
      return match;
    }
    const value = params[key];
    if (value instanceof Date) {
      return value.toISOString();
    }
    return value === null || value === undefined ? '' : String(value);
  });
}

function toJsonInput(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function normalizeLanguagePackScope(scope: LanguagePackScope): LanguagePackScope {
  const subjectId = scope.kind === 'GLOBAL' ? 'global' : scope.subjectId.trim();
  if (!subjectId) {
    throw new Error(`Language pack ${scope.kind} scope requires a subject id.`);
  }
  return {
    kind: scope.kind,
    subjectId
  };
}

function uniqueScopes(scopes: LanguagePackScope[]): LanguagePackScope[] {
  const seen = new Set<string>();
  const result: LanguagePackScope[] = [];
  for (const scope of scopes.map(normalizeLanguagePackScope)) {
    const key = scopeKey(scope);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(scope);
  }
  return result;
}

function scopeKey(scope: LanguagePackScope): string {
  return `${scope.kind}:${scope.subjectId}`;
}

function scopedLocaleKey(scope: LanguagePackScope, locale: string): string {
  return `${scopeKey(scope)}:${normalizeLocale(locale)}`;
}
