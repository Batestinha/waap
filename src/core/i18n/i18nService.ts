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
  packId: string;
  version: string;
  locale: string;
  displayName: string;
  source?: string | null | undefined;
  enabled: boolean;
}

export class I18nService {
  private readonly catalogs = new Map<string, Map<string, string>>();
  private readonly localeFallbackByLocale = new Map<string, string>();
  private readonly installedLocaleNames = new Map<string, string>();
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
    const normalizedLocale = normalizeLocale(locale);
    const localeCatalog = this.catalogs.get(normalizedLocale) ?? new Map<string, string>();
    for (const [key, value] of Object.entries(catalog)) {
      const fullKey = key.startsWith(`${namespace}.`) ? key : `${namespace}.${key}`;
      localeCatalog.set(fullKey, value);
    }
    this.catalogs.set(normalizedLocale, localeCatalog);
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
    this.registerCatalog(normalizedLocale, namespace, catalog);
  }

  registerLanguagePack(pack: LanguagePackDefinition): void {
    const manifest = languagePackManifestSchema.parse(pack.manifest);
    const catalogs = languagePackCatalogsSchema.parse(pack.catalogs);
    for (const namespace of manifest.namespaces) {
      const catalog = catalogs[namespace];
      if (!catalog) {
        throw new Error(`Language pack ${manifest.packId} is missing catalog ${namespace}.`);
      }
      this.registerCatalog(manifest.locale, namespace, catalog);
    }
    this.installedLocaleNames.set(manifest.locale, manifest.displayName);
    if (manifest.fallbackLocale) {
      this.localeFallbackByLocale.set(manifest.locale, manifest.fallbackLocale);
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
      });
    }
  }

  async reloadInstalledLanguagePacks(): Promise<void> {
    this.catalogs.clear();
    this.localeFallbackByLocale.clear();
    this.installedLocaleNames.clear();
    this.registerDefaults();
    await this.loadInstalledLanguagePacks();
  }

  async installFromDirectory(sourcePath: string): Promise<LanguagePackManifest> {
    const db = this.requireDb();
    const definition = await readLanguagePackDirectory(sourcePath);
    await db.languagePackInstallation.upsert({
      where: {
        packId_version_locale: {
          packId: definition.manifest.packId,
          version: definition.manifest.version,
          locale: definition.manifest.locale
        }
      },
      create: {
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
    this.registerLanguagePack(definition);
    return definition.manifest;
  }

  async validateDirectory(sourcePath: string): Promise<LanguagePackManifest> {
    return (await readLanguagePackDirectory(sourcePath)).manifest;
  }

  async setPackLocaleEnabled(locale: string, enabled: boolean): Promise<number> {
    const normalizedLocale = normalizeLocale(locale);
    const updated = await this.requireDb().languagePackInstallation.updateMany({
      where: { locale: normalizedLocale },
      data: { enabled }
    });
    await this.reloadInstalledLanguagePacks();
    return updated.count;
  }

  async listInstalledPacks(): Promise<InstalledPackRecord[]> {
    if (!this.options.db) {
      return [];
    }
    const packs = await this.options.db.languagePackInstallation.findMany({
      orderBy: [{ locale: 'asc' }, { packId: 'asc' }, { version: 'asc' }]
    });
    return packs.map((pack) => ({
      packId: pack.packId,
      version: pack.version,
      locale: pack.locale,
      displayName: pack.displayName,
      source: pack.source,
      enabled: pack.enabled
    }));
  }

  installedLocales(): string[] {
    return [...this.catalogs.keys()].sort();
  }

  hasLocale(locale: string): boolean {
    return this.catalogs.has(normalizeLocale(locale));
  }

  async setLocalePreference(
    subjectKind: LocalePreferenceSubjectKind,
    subjectId: string,
    locale: string
  ): Promise<void> {
    const normalizedLocale = normalizeLocale(locale);
    if (!this.hasLocale(normalizedLocale)) {
      throw new Error(`Locale ${normalizedLocale} is not installed or built in.`);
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
    if (!this.options.db) {
      return { locale: this.defaultLocale, source: 'DEFAULT' };
    }

    const candidates = await this.preferenceCandidates(input);
    for (const candidate of candidates) {
      if (this.hasLocale(candidate.locale)) {
        return {
          locale: candidate.locale,
          source: candidate.subjectKind,
          subjectId: candidate.subjectId
        };
      }
    }

    return { locale: this.defaultLocale, source: 'DEFAULT' };
  }

  async resolveIdentityLocale(wid: string): Promise<ResolvedLocale> {
    if (!this.options.db) {
      return { locale: this.defaultLocale, source: 'DEFAULT' };
    }

    const identityPreference = await this.options.db.localePreference.findUnique({
      where: {
        subjectKind_subjectId: {
          subjectKind: 'IDENTITY',
          subjectId: wid
        }
      }
    });
    if (identityPreference && this.hasLocale(identityPreference.locale)) {
      return {
        locale: normalizeLocale(identityPreference.locale),
        source: 'IDENTITY',
        subjectId: wid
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
    if (globalPreference && this.hasLocale(globalPreference.locale)) {
      return {
        locale: normalizeLocale(globalPreference.locale),
        source: 'GLOBAL',
        subjectId: 'global'
      };
    }

    return { locale: this.defaultLocale, source: 'DEFAULT' };
  }

  async translatorForIdentity(wid: string): Promise<TranslateFn> {
    const locale = await this.resolveIdentityLocale(wid);
    return this.translator(locale.locale);
  }

  translator(locale: string): TranslateFn {
    const normalizedLocale = normalizeLocale(locale);
    return (key, params) => this.translate(normalizedLocale, key, params);
  }

  translate(locale: string, key: string, params: MessageParams = {}): string {
    const fallbackLocale = this.localeFallbackByLocale.get(normalizeLocale(locale));
    for (const candidate of localeFallbacks(locale, fallbackLocale, this.defaultLocale)) {
      const template = this.catalogs.get(candidate)?.get(key);
      if (template) {
        return formatMessage(template, params);
      }
    }
    return key;
  }

  private async preferenceCandidates(input: LocaleResolutionContext): Promise<LocalePreferenceRecord[]> {
    const db = this.requireDb();
    const identitySubjectIds = [...new Set([...(input.actor?.aliases ?? []), input.message.senderWid])];
    const candidates: LocalePreferenceRecord[] = [];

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
      this.registerCatalog(entry.locale, entry.namespace, entry.catalog);
      if (entry.locale === this.defaultLocale) {
        this.installedLocaleNames.set(this.defaultLocale, 'English');
      }
    }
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
