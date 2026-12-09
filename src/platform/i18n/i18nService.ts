import type { PluginScopedI18n } from '../../../packages/plugin-sdk/src/durable-plugin';
import { cachedProfilesMode, type ProfilesMode } from '../governance/units/unitResolver';
import { currentInvocationScopeId } from '../governance/scopes/scopeClockContext';
import type { PluginTextTranslationInput, PluginTextTranslationResult } from '../../../packages/plugin-sdk/src/i18n';
import type { AppConfig } from '../config/runtimeConfig';
import { AssistantAccountsExhaustedError } from '../nlAssistant/accounts';
import { buildTranslationEntry } from './languagePackTranslation';
import { RoutedTranslationProvider } from './routedTranslation';
import { isDeepStrictEqual } from 'node:util';
import { loadConfig } from '../config/runtimeConfig';
import { configuredTextTranslationProvider, translateMissingConfiguredLocale } from './configuredTextTranslation';
import type { TranslationProvider } from './languagePackTranslation';
import { PluginRuntimeLoader } from '../pluginRuntime/manager/pluginRuntimeLoader';
import { pluginLoadPolicyFromConfig } from '../pluginRuntime/manager/pluginConfig';
import { installedPluginLanguageCatalogs } from './pluginLanguageCatalogs';
import { configuredMessagesSchema, type ConfiguredMessages } from '../../../packages/plugin-sdk/src/configuration';
import { MessageCatalogService, SAVED_MESSAGE_CATALOG_PREFIX, messageCatalogSettingPrefix, messageCatalogSettingKey, savedMessageCatalogSchema, type MessageCatalogSeeds } from './messageCatalogs';
import type { PluginManifest } from '../../../packages/plugin-sdk/src/manifest';
import { languageCatalogsSha256, languagePackRefreshConflictsSchema, languagePackSourceProvenanceSchema, mergeLanguagePackCatalogs, type LanguageCatalogSourceProvider, type LanguagePackRefreshConflict } from './languagePackRefresh';
import { Prisma, type PrismaClient, type LanguagePackInstallation } from '@prisma/client';
import type { AuditLogger } from '../audit/auditLog';
import { PrismaAuditLogger } from '../audit/auditLog';
import { IdentityAddressService } from '../identity/identityAddressService';
import {
  CORE_EN_MESSAGES,
  CORE_MESSAGE_NAMESPACE,
  CORE_PT_PT_SECURITY_MESSAGES
} from './defaultCatalog';
import { isValidLocale, localeFallbacks, normalizeLocale } from './locale';
import { readLanguagePackDirectory } from './languagePackLoader';
import { readyNaturalDateParserForLocale } from '../naturalDate/chronoLocale';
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
import { ensureWhatsAppAccount, resolveWhatsAppAccountId } from '../tenancy/accountTenant';

interface PluginTranslationInvocation {
  task?: import('../../../packages/plugin-sdk/src/ai').PluginAiTask | undefined;
  pluginId: string;
  scopeId: string;
  config: AppConfig;
}

/** Give each plugin only its catalog readers and its invocation-bound translation method. */
export function pluginLanguageService(
  service: I18nService,
  pluginId: string,
  config: AppConfig,
  manager: { isEnabled(pluginId: string, scopeId: string): Promise<boolean> }
): PluginScopedI18n {
  return {
    getDefaultLocale: () => service.getDefaultLocale(),
    translator: (...args) => service.translator(...args),
    translatorForIdentity: (...args) => service.translatorForIdentity(...args),
    translatorForScope: (...args) => service.translatorForScope(...args),
    resolveIdentityLocale: (...args) => service.resolveIdentityLocale(...args),
    resolveScopeLocale: (...args) => service.resolveScopeLocale(...args),
    resolveLocale: (...args) => service.resolveLocale(...args),
    translateText: async input => {
      const scopeId = currentInvocationScopeId();
      if (!scopeId || !await manager.isEnabled(pluginId, scopeId)) return { kind: 'unavailable', reason: 'scope' };
      return service.translateText(input, { pluginId, scopeId, config });
    }
  };
}

interface I18nServiceOptions {
  onPackEnabled?: (() => Promise<void>) | undefined;
  translationProvider?: TranslationProvider | undefined;
  catalogSources?: LanguageCatalogSourceProvider | undefined;
  db?: PrismaClient | undefined;
  defaultLocale?: string | undefined;
  audit?: AuditLogger | undefined;
  whatsAppAccountId?: string | undefined;
  /**
   * Bot Profiles v2: the profile this bot uses for a unit a caller names (in the given chat). Language preferences,
   * packs and saved texts belong to profiles, so a unit is resolved to its profile before any lookup.
   */
  profileForScope?: ((scopeId: string, chatId?: string | undefined) => Promise<string | null>) | undefined;
  profilesMode?: (() => Promise<ProfilesMode>) | undefined;
}

interface LocalePreferenceRecord {
  subjectKind: LocalePreferenceSubjectKind;
  subjectId: string;
  locale: string;
}

interface InstalledPackRecord {
  refreshConflicts: LanguagePackRefreshConflict[];
  sourceBaselineKnown: boolean;
  scopeKind: LocalePreferenceSubjectKind;
  scopeId: string;
  packId: string;
  version: string;
  locale: string;
  displayName: string;
  source?: string | null | undefined;
  enabled: boolean;
}

export type LanguagePackUninstallResult =
  | { kind: 'not-installed'; locale: string; scope: LanguagePackScope }
  | { kind: 'non-removable'; locale: string; scope: LanguagePackScope; reason: 'default-locale' | 'built-in' }
  | {
      kind: 'updated';
      locale: string;
      scope: LanguagePackScope;
      removedCount: number;
      fallbackLocale?: string | undefined;
      sourceFilesTouched: false;
    };

export type LanguagePackReloadResult =
  | { kind: 'not-found'; locale: string }
  | {
      kind: 'reloaded';
      locales: string[];
      requestedLocale?: string | undefined;
      targetedReloadSupported: boolean;
    }
  | {
      kind: 'failed';
      reason: string;
      requestedLocale?: string | undefined;
      preservedPreviousCatalogs: true;
    };

const GLOBAL_LANGUAGE_PACK_SCOPE: LanguagePackScope = {
  kind: 'GLOBAL',
  subjectId: 'global'
};

export class I18nService {
  private packRevisionSignature = '';
  private nextRevisionCheck = 0;
  private refreshPromise: Promise<void> | undefined;
  private initializedManifests: Pick<PluginManifest, 'messageNamespace' | 'configuration'>[] | undefined;
  private readonly savedCatalogs = new Map<string, Map<string, ConfiguredMessages>>();
  private readonly configuredCatalogs = new Map<string, Map<string, ConfiguredMessages>>();
  private readonly catalogs = new Map<string, Map<string, Map<string, string>>>();
  private readonly localeFallbackByScopeLocale = new Map<string, string>();
  private readonly installedLocaleNamesByScopeLocale = new Map<string, string>();
  private readonly defaultCatalogs: Array<{ locale: string; namespace: string; catalog: MessageCatalog }> = [];
  private readonly defaultLocale: string;
  private readonly audit?: AuditLogger | undefined;
  private readonly identityAddresses?: IdentityAddressService | undefined;
  private readonly whatsAppAccountId: string;
  private readonly catalogSources: LanguageCatalogSourceProvider | undefined;

  private readonly profilesMode: () => Promise<ProfilesMode>;
  private readonly profileOwners = new Map<string, { account: string; at: number }>();

  /** Bot Profiles v2: the profile behind a unit a caller named; until then a scope is its own profile. */
  private async profileScope(scopeId: string | undefined, chatId?: string | undefined): Promise<string | undefined> {
    if (!scopeId || !this.options.profileForScope || !(await this.profilesMode()).v2) return scopeId;
    return (await this.options.profileForScope(scopeId, chatId)) ?? scopeId;
  }

  private async withProfileScope(input: LocaleResolutionContext): Promise<LocaleResolutionContext> {
    if (!input.scopeId) return input;
    const scopeId = await this.profileScope(input.scopeId, input.message.context === 'group' ? input.message.chatId : undefined);
    return scopeId === input.scopeId ? input : { ...input, scopeId };
  }

  /**
   * The account whose rows hold a profile's language settings. Until v2 every bot reads its own; with v2 profiles are
   * shared, and their settings stay with the account that owns the profile.
   */
  private async profileSettingsAccount(profileId: string): Promise<string> {
    if (!this.options.db?.botProfile?.findUnique || !(await this.profilesMode()).v2) return this.whatsAppAccountId;
    const cached = this.profileOwners.get(profileId);
    if (cached && Date.now() - cached.at < 60_000) return cached.account;
    const row = await this.options.db.botProfile.findUnique({ where: { id: profileId }, select: { whatsAppAccountId: true } });
    const account = row?.whatsAppAccountId ?? this.whatsAppAccountId;
    this.profileOwners.set(profileId, { account, at: Date.now() });
    return account;
  }

  /** Packs this bot loads: its own, and with v2 every profile's packs (profile ids are unique across accounts). */
  private async packOwnersWhere(): Promise<Prisma.LanguagePackInstallationWhereInput> {
    return (await this.profilesMode()).v2
      ? { OR: [{ whatsAppAccountId: this.whatsAppAccountId }, { scopeKind: 'SCOPE' }] }
      : { whatsAppAccountId: this.whatsAppAccountId };
  }

  constructor(private readonly options: I18nServiceOptions = {}) {
    this.profilesMode = options.profilesMode ?? (options.db ? cachedProfilesMode(options.db) : async () => ({ v2: false }));
    this.defaultLocale = normalizeLocale(options.defaultLocale ?? 'en');
    this.catalogSources = options.catalogSources ?? (options.db ? installedPluginLanguageCatalogs(options.db) : undefined);
    this.whatsAppAccountId = resolveWhatsAppAccountId(options.whatsAppAccountId);
    this.audit = options.audit ?? (options.db ? new PrismaAuditLogger(options.db) : undefined);
    this.identityAddresses = options.db ? new IdentityAddressService(options.db) : undefined;
    this.defaultCatalogs.push({
      locale: 'en',
      namespace: CORE_MESSAGE_NAMESPACE,
      catalog: CORE_EN_MESSAGES
    });
    this.defaultCatalogs.push({
      locale: 'pt-PT',
      namespace: CORE_MESSAGE_NAMESPACE,
      catalog: CORE_PT_PT_SECURITY_MESSAGES
    });
    this.registerDefaults();
  }

  async translateText(input: PluginTextTranslationInput, invocation?: PluginTranslationInvocation): Promise<PluginTextTranslationResult> {
    if (!invocation) return { kind: 'unavailable', reason: 'scope' };
    const { pluginId, scopeId, config } = invocation;
    if (!input || typeof input.text !== 'string' || !input.text.trim() || Buffer.byteLength(input.text) > 16_384 ||
      typeof input.sourceLocale !== 'string' || typeof input.targetLocale !== 'string' || !isValidLocale(input.sourceLocale) || !isValidLocale(input.targetLocale)) return { kind: 'unavailable', reason: 'invalid-input' };
    const sourceLocale = normalizeLocale(input.sourceLocale);
    const targetLocale = normalizeLocale(input.targetLocale);
    if (input.signal?.aborted) return { kind: 'unavailable', reason: 'cancelled' };
    if (sourceLocale === targetLocale) return { kind: 'translated', text: input.text };
    try {
      const provider = new RoutedTranslationProvider(this.requireDb(), config, { scopeId, accountId: this.whatsAppAccountId, feature: pluginId, taskId: invocation.task?.id, tier: invocation.task?.tier, reasoning: invocation.task?.reasoning, signal: input.signal });
      const [result] = await provider.translateBatch({ sourceLocale, targetLocale,
        entries: [buildTranslationEntry({ namespace: pluginId, key: 'content', source: input.text })] });
      return result ? { kind: 'translated', text: result.translated } : { kind: 'unavailable', reason: 'no-route' };
    } catch (error) {
      if (input.signal?.aborted) return { kind: 'unavailable', reason: 'cancelled' };
      const budget = error instanceof AssistantAccountsExhaustedError && error.failures.some(f => f.code.includes('budget'));
      return { kind: 'unavailable', reason: budget ? 'budget' : 'no-route' };
    }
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
      where: { ...await this.packOwnersWhere(), enabled: true }
    });
    this.packRevisionSignature = this.revisionSignature(packs);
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
    await this.loadSavedCatalogs([]);
  }

  async reloadInstalledLanguagePacks(): Promise<void> {
    const previousCatalogs = cloneCatalogStore(this.catalogs);
    const previousFallbacks = new Map(this.localeFallbackByScopeLocale);
    const previousNames = new Map(this.installedLocaleNamesByScopeLocale);

    this.catalogs.clear();
    this.localeFallbackByScopeLocale.clear();
    this.installedLocaleNamesByScopeLocale.clear();
    try {
      this.registerDefaults();
      await this.loadInstalledLanguagePacks();
    } catch (error) {
      this.catalogs.clear();
      restoreCatalogStore(this.catalogs, previousCatalogs);
      this.localeFallbackByScopeLocale.clear();
      restoreFlatStore(this.localeFallbackByScopeLocale, previousFallbacks);
      this.installedLocaleNamesByScopeLocale.clear();
      restoreFlatStore(this.installedLocaleNamesByScopeLocale, previousNames);
      throw error;
    }
  }

  /** Upgrade current defaults into durable configuration before accepting messages.
   * No provider calls: every variant is exactly the text the old catalog resolved.
   */
  async initializeMessageCatalogs(manifests: Pick<PluginManifest, 'messageNamespace' | 'configuration'>[]): Promise<void> {
    this.initializedManifests = manifests;
    const service = new MessageCatalogService(this.requireDb(), this.whatsAppAccountId);
    const namespaces = [CORE_MESSAGE_NAMESPACE, ...manifests.filter(manifest => !manifest.configuration?.configuredMessages).map(manifest => manifest.messageNamespace)];
    const global = this.catalogs.get(scopeKey(GLOBAL_LANGUAGE_PACK_SCOPE));
    for (const namespace of new Set(namespaces)) {
      const keys = [...new Set([...global?.values() ?? []].flatMap(catalog => [...catalog.keys()].filter(key => key.startsWith(`${namespace}.`))))];
      const seeds: MessageCatalogSeeds = {};
      for (const locale of global?.keys() ?? []) {
        seeds[locale] = Object.fromEntries(keys.flatMap(key => {
          const text = this.localeFallbackChain(locale).map(candidate => global?.get(candidate)?.get(key)).find(value => value !== undefined);
          return text === undefined ? [] : [[key, text]];
        }));
      }
      await service.initialize(namespace, seeds);
      // Only scopes with their own language-pack text need an initial override.
      // Other conversations inherit the saved bot defaults until an operator edits them.
      for (const [key, catalogs] of this.catalogs) {
        if (!key.startsWith('SCOPE:')) continue;
        const scopeSeeds: MessageCatalogSeeds = {};
        for (const [locale, catalog] of catalogs) {
          const entries = [...catalog].filter(([messageKey]) => messageKey.startsWith(`${namespace}.`));
          if (entries.length) scopeSeeds[locale] = Object.fromEntries(entries);
        }
        if (Object.keys(scopeSeeds).length) await service.initialize(namespace, seeds, key.slice('SCOPE:'.length), scopeSeeds);
      }
    }
    await this.loadSavedCatalogs([]);
  }

  async installFromDirectory(
    sourcePath: string,
    scope: LanguagePackScope = GLOBAL_LANGUAGE_PACK_SCOPE
  ): Promise<LanguagePackManifest> {
    const db = this.requireDb();
    await ensureWhatsAppAccount(db, this.whatsAppAccountId);
    const normalizedScope = normalizeLanguagePackScope(scope);
    await this.assertIdentitySubject(normalizedScope.kind, normalizedScope.subjectId);
    const definition = await readLanguagePackDirectory(sourcePath);
    const installed = await db.languagePackInstallation.upsert({
      where: {
        whatsAppAccountId_scopeKind_scopeId_packId_version_locale: {
          whatsAppAccountId: this.whatsAppAccountId,
          scopeKind: normalizedScope.kind,
          scopeId: normalizedScope.subjectId,
          packId: definition.manifest.packId,
          version: definition.manifest.version,
          locale: definition.manifest.locale
        }
      },
      create: {
        whatsAppAccountId: this.whatsAppAccountId,
        scopeKind: normalizedScope.kind,
        scopeId: normalizedScope.subjectId,
        packId: definition.manifest.packId,
        version: definition.manifest.version,
        locale: definition.manifest.locale,
        displayName: definition.manifest.displayName,
        source: definition.source ?? null,
        enabled: true,
        manifestJson: toJsonInput(definition.manifest),
        catalogsJson: toJsonInput(definition.catalogs),
        sourceCatalogsJson: toJsonInput(definition.catalogs),
        refreshConflictsJson: []
      },
      update: { enabled: true }
    });
    const refreshed = await this.refreshInstalledLanguagePack(installed, definition);
    this.registerLanguagePack(refreshed, normalizedScope);
    await this.options.onPackEnabled?.();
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
    await this.assertIdentitySubject(normalizedScope.kind, normalizedScope.subjectId);
    const normalizedLocale = normalizeLocale(locale);
    const updated = await this.requireDb().languagePackInstallation.updateMany({
      where: {
        whatsAppAccountId: this.whatsAppAccountId,
        scopeKind: normalizedScope.kind,
        scopeId: normalizedScope.subjectId,
        locale: normalizedLocale
      },
      data: { enabled }
    });
    await this.reloadInstalledLanguagePacks();
    if (enabled && updated.count) await this.options.onPackEnabled?.();
    return updated.count;
  }

  async uninstallLanguagePack(input: {
    locale: string;
    scope?: LanguagePackScope | undefined;
    actorIdentityId?: string | undefined;
  }): Promise<LanguagePackUninstallResult> {
    const db = this.requireDb();
    const scope = normalizeLanguagePackScope(input.scope ?? GLOBAL_LANGUAGE_PACK_SCOPE);
    await this.assertIdentitySubject(scope.kind, scope.subjectId);
    const locale = normalizeLocale(input.locale);

    if (locale === this.defaultLocale) {
      return { kind: 'non-removable', locale, scope, reason: 'default-locale' };
    }

    const installed = await db.languagePackInstallation.findMany({
      where: {
        whatsAppAccountId: this.whatsAppAccountId,
        scopeKind: scope.kind,
        scopeId: scope.subjectId,
        locale
      },
      orderBy: [{ packId: 'asc' }, { version: 'asc' }]
    });
    if (installed.length === 0) {
      return { kind: 'not-installed', locale, scope };
    }
    if (installed.some((pack) => pack.source == null)) {
      return { kind: 'non-removable', locale, scope, reason: 'built-in' };
    }

    const preferenceBefore = await db.localePreference.findUnique({
      where: {
        whatsAppAccountId_subjectKind_subjectId: {
          whatsAppAccountId: this.whatsAppAccountId,
          subjectKind: scope.kind,
          subjectId: scope.subjectId
        }
      }
    });

    const removed = await db.languagePackInstallation.deleteMany({
      where: {
        whatsAppAccountId: this.whatsAppAccountId,
        scopeKind: scope.kind,
        scopeId: scope.subjectId,
        locale
      }
    });
    await this.reloadInstalledLanguagePacks();

    let fallbackLocale: string | undefined;
    if (
      preferenceBefore &&
      normalizeLocale(preferenceBefore.locale) === locale &&
      !this.hasLocaleForSubject(scope.kind, scope.subjectId, locale)
    ) {
      await db.localePreference.update({
        where: {
          whatsAppAccountId_subjectKind_subjectId: {
            whatsAppAccountId: this.whatsAppAccountId,
            subjectKind: scope.kind,
            subjectId: scope.subjectId
          }
        },
        data: { locale: this.defaultLocale }
      });
      fallbackLocale = this.defaultLocale;
    }

    await this.recordLifecycleAudit({
      actorIdentityId: input.actorIdentityId,
      action: 'language.uninstalled',
      targetJson: {
        locale,
        scopeKind: scope.kind,
        scopeId: scope.subjectId,
        removedCount: removed.count,
        fallbackLocale,
        sourceFilesTouched: false
      },
      scopeId: scope.kind === 'SCOPE' ? scope.subjectId : undefined
    });

    return {
      kind: 'updated',
      locale,
      scope,
      removedCount: removed.count,
      ...(fallbackLocale ? { fallbackLocale } : {}),
      sourceFilesTouched: false
    };
  }

  async reloadLanguagePacks(input: {
    locale?: string | undefined;
    actorIdentityId?: string | undefined;
  } = {}): Promise<LanguagePackReloadResult> {
    const requestedLocale = input.locale ? normalizeLocale(input.locale) : undefined;
    if (requestedLocale && !(await this.isReloadableLocale(requestedLocale))) {
      return { kind: 'not-found', locale: requestedLocale };
    }

    try {
      await this.refreshSourceBackedLanguagePacks();
      await this.reloadInstalledLanguagePacks();
    } catch (error) {
      return {
        kind: 'failed',
        reason: error instanceof Error ? error.message : String(error),
        ...(requestedLocale ? { requestedLocale } : {}),
        preservedPreviousCatalogs: true
      };
    }

    const locales = this.installedLocales();
    await this.recordLifecycleAudit({
      actorIdentityId: input.actorIdentityId,
      action: 'language.reloaded',
      targetJson: {
        requestedLocale,
        locales,
        targetedReloadSupported: false
      }
    });

    return {
      kind: 'reloaded',
      locales,
      ...(requestedLocale ? { requestedLocale } : {}),
      targetedReloadSupported: false
    };
  }

  async listInstalledPacks(scope?: LanguagePackScope | undefined): Promise<InstalledPackRecord[]> {
    if (!this.options.db) {
      return [];
    }
    const normalizedScope = scope ? normalizeLanguagePackScope(scope) : undefined;
    const where: Prisma.LanguagePackInstallationWhereInput = normalizedScope
      ? {
          whatsAppAccountId: this.whatsAppAccountId,
          scopeKind: normalizedScope.kind,
          scopeId: normalizedScope.subjectId
        }
      : { whatsAppAccountId: this.whatsAppAccountId };
    const packs = await this.options.db.languagePackInstallation.findMany({
      where,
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
      enabled: pack.enabled,
      refreshConflicts: languagePackRefreshConflictsSchema.parse(pack.refreshConflictsJson ?? []),
      sourceBaselineKnown: pack.sourceCatalogsJson != null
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
    subjectOrUnitId: string,
    locale: string
  ): Promise<void> {
    // A profile's language is stored with the account that owns the profile; a unit names the profile this bot uses.
    const subjectId = subjectKind === 'SCOPE' ? (await this.profileScope(subjectOrUnitId)) ?? subjectOrUnitId : subjectOrUnitId;
    const ownerAccount = subjectKind === 'SCOPE' ? await this.profileSettingsAccount(subjectId) : this.whatsAppAccountId;
    await this.assertIdentitySubject(subjectKind, subjectId);
    const normalizedLocale = normalizeLocale(locale);
    if (!this.hasLocaleForSubject(subjectKind, subjectId, normalizedLocale)) {
      throw new Error(`Locale ${normalizedLocale} is not available for ${subjectKind}:${subjectId}.`);
    }
    const db = this.requireDb();
    await ensureWhatsAppAccount(db, ownerAccount);
    const preference = {
      where: {
        whatsAppAccountId_subjectKind_subjectId: {
          whatsAppAccountId: ownerAccount,
          subjectKind,
          subjectId
        }
      },
      create: {
        whatsAppAccountId: ownerAccount,
        subjectKind,
        subjectId,
        locale: normalizedLocale
      },
      update: {
        locale: normalizedLocale
      }
    };
    const translated: Array<{ id: string; updatedAt: Date; configJson: Prisma.InputJsonObject }> = [];
    if ((subjectKind === 'SCOPE' || subjectKind === 'GLOBAL') && db.pluginInstance?.findMany) {
      const rows = await db.pluginInstance.findMany({
        where: { botProfile: { whatsAppAccountId: ownerAccount }, ...(subjectKind === 'SCOPE' ? { botProfileId: subjectId } : {}) }
      });
      for (const row of rows) {
        const candidate = row.configJson as Record<string, unknown>;
        const messages = configuredMessagesSchema.safeParse(candidate?.messages);
        if (!messages.success || messages.data.namespace !== row.pluginId) continue;
        const config = structuredClone(candidate);
        const changed = await translateMissingConfiguredLocale({ config, namespace: row.pluginId, locale: normalizedLocale,
          provider: async () => this.options.translationProvider ?? configuredTextTranslationProvider(db, loadConfig(), { feature: row.pluginId, accountId: this.whatsAppAccountId, scopeId: row.botProfileId }) });
        if (!changed) continue;
        const installation = await db.pluginInstallation.findFirst({ where: { pluginId: row.pluginId, status: 'INSTALLED' } });
        const source = installation && await new PluginRuntimeLoader({ db, policy: pluginLoadPolicyFromConfig(loadConfig()) }).loadInstallation(installation);
        if (!source) throw new Error(`Cannot validate saved translations for ${row.pluginId}. The language preference was not changed.`);
        const parsed = source.plugin.manifest.configSchema.parse(config);
        translated.push({ id: row.id, updatedAt: row.updatedAt, configJson: parsed as Prisma.InputJsonObject });
      }
    }
    const translatedCatalogs: Array<{ id: string; updatedAt: Date; valueJson: Prisma.InputJsonObject }> = [];
    if ((subjectKind === 'SCOPE' || subjectKind === 'GLOBAL') && db.runtimeSetting?.findMany) {
      const rows = await db.runtimeSetting.findMany({ where: {
        whatsAppAccountId: ownerAccount,
        ...(subjectKind === 'GLOBAL' ? { key: { startsWith: SAVED_MESSAGE_CATALOG_PREFIX } } : {
          OR: [undefined, subjectId].map(scopeId => ({ key: { startsWith: messageCatalogSettingPrefix(scopeId) } }))
        })
      } });
      for (const row of rows) {
        const saved = savedMessageCatalogSchema.parse(row.valueJson);
        if (row.key !== messageCatalogSettingKey(saved.messages.namespace, saved.scopeId)) throw new Error('Saved message catalog ownership mismatch.');
        const changed = await translateMissingConfiguredLocale({ config: { messages: saved.messages }, namespace: saved.messages.namespace, locale: normalizedLocale,
          provider: async () => this.options.translationProvider ?? configuredTextTranslationProvider(db, loadConfig(), { feature: saved.messages.namespace, accountId: this.whatsAppAccountId, scopeId: saved.scopeId }) });
        if (changed) translatedCatalogs.push({ id: row.id, updatedAt: row.updatedAt, valueJson: saved as unknown as Prisma.InputJsonObject });
      }
    }
    if (translated.length || translatedCatalogs.length) {
      await db.$transaction(async tx => {
        for (const row of translated) {
          const result = await tx.pluginInstance.updateMany({ where: { id: row.id, updatedAt: row.updatedAt }, data: { configJson: row.configJson } });
          if (result.count !== 1) throw new Error('Messages changed while translating. Retry the language change.');
        }
        for (const row of translatedCatalogs) {
          const result = await tx.runtimeSetting.updateMany({ where: { id: row.id, whatsAppAccountId: ownerAccount, updatedAt: row.updatedAt }, data: { valueJson: row.valueJson } });
          if (result.count !== 1) throw new Error('Messages changed while translating. Retry the language change.');
        }
        await tx.localePreference.upsert(preference);
      });
    } else await db.localePreference.upsert(preference);
    readyNaturalDateParserForLocale(normalizedLocale);
  }

  async resolveLocale(context: LocaleResolutionContext): Promise<ResolvedLocale> {
    const input = await this.withProfileScope(context);
    const languagePackScopes = this.languagePackScopesForContext(input);
    if (!this.options.db) {
      return this.readyResolvedLocale({ locale: this.defaultLocale, source: 'DEFAULT', languagePackScopes });
    }

    const candidates = await this.preferenceCandidates(input);
    for (const candidate of candidates) {
      if (this.hasLocale(candidate.locale, languagePackScopes)) {
        return this.readyResolvedLocale({
          locale: candidate.locale,
          source: candidate.subjectKind,
          subjectId: candidate.subjectId,
          languagePackScopes
        });
      }
    }

    return this.readyResolvedLocale({ locale: this.defaultLocale, source: 'DEFAULT', languagePackScopes });
  }

  async resolveIdentityLocale(identityId: string, unitOrProfileId?: string | undefined): Promise<ResolvedLocale> {
    const scopeId = await this.profileScope(unitOrProfileId);
    const stableIdentityId = identityId.trim();
    if (!stableIdentityId) {
      throw new Error('Identity locale resolution requires an authoritative identity id.');
    }
    const languagePackScopes = uniqueScopes([
      ...this.scopeCandidatesForSubject('IDENTITY', stableIdentityId),
      ...(scopeId ? [{ kind: 'SCOPE' as const, subjectId: scopeId }] : [])
    ]);
    if (!this.options.db) {
      return this.readyResolvedLocale({ locale: this.defaultLocale, source: 'DEFAULT', languagePackScopes });
    }

    const identityPreference = await this.options.db.localePreference.findUnique({
      where: {
        whatsAppAccountId_subjectKind_subjectId: {
          whatsAppAccountId: this.whatsAppAccountId,
          subjectKind: 'IDENTITY',
          subjectId: stableIdentityId
        }
      }
    });
    if (identityPreference && this.hasLocale(identityPreference.locale, languagePackScopes)) {
      return this.readyResolvedLocale({
        locale: normalizeLocale(identityPreference.locale),
        source: 'IDENTITY',
        subjectId: stableIdentityId,
        languagePackScopes
      });
    }

    if (scopeId) {
      const scopePreference = await this.options.db.localePreference.findUnique({
        where: {
          whatsAppAccountId_subjectKind_subjectId: {
            whatsAppAccountId: await this.profileSettingsAccount(scopeId),
            subjectKind: 'SCOPE',
            subjectId: scopeId
          }
        }
      });
      if (scopePreference && this.hasLocale(scopePreference.locale, languagePackScopes)) {
        return this.readyResolvedLocale({
          locale: normalizeLocale(scopePreference.locale),
          source: 'SCOPE',
          subjectId: scopeId,
          languagePackScopes
        });
      }
    }

    const globalPreference = await this.options.db.localePreference.findUnique({
      where: {
        whatsAppAccountId_subjectKind_subjectId: {
          whatsAppAccountId: this.whatsAppAccountId,
          subjectKind: 'GLOBAL',
          subjectId: 'global'
        }
      }
    });
    if (globalPreference && this.hasLocale(globalPreference.locale, languagePackScopes)) {
      return this.readyResolvedLocale({
        locale: normalizeLocale(globalPreference.locale),
        source: 'GLOBAL',
        subjectId: 'global',
        languagePackScopes
      });
    }

    return this.readyResolvedLocale({ locale: this.defaultLocale, source: 'DEFAULT', languagePackScopes });
  }

  async translatorForIdentity(identityId: string, scopeId?: string | undefined): Promise<TranslateFn> {
    const locale = await this.resolveIdentityLocale(identityId, scopeId);
    return this.translator(locale.locale, locale.languagePackScopes);
  }

  async resolveScopeLocale(unitOrProfileId: string): Promise<ResolvedLocale> {
    const scopeId = (await this.profileScope(unitOrProfileId)) ?? unitOrProfileId;
    const scopeAccount = await this.profileSettingsAccount(scopeId);
    const languagePackScopes = this.scopeCandidatesForSubject('SCOPE', scopeId);
    if (!this.options.db) {
      return this.readyResolvedLocale({ locale: this.defaultLocale, source: 'DEFAULT', languagePackScopes });
    }

    const preferences = await Promise.all((['SCOPE', 'GLOBAL'] as const).map((subjectKind) =>
      this.options.db!.localePreference.findUnique({
        where: {
          whatsAppAccountId_subjectKind_subjectId: {
            whatsAppAccountId: subjectKind === 'SCOPE' ? scopeAccount : this.whatsAppAccountId,
            subjectKind,
            subjectId: subjectKind === 'SCOPE' ? scopeId : 'global'
          }
        }
      })
    ));
    for (const [index, subjectKind] of (['SCOPE', 'GLOBAL'] as const).entries()) {
      const preference = preferences[index];
      if (preference && this.hasLocale(preference.locale, languagePackScopes)) {
        return this.readyResolvedLocale({
          locale: normalizeLocale(preference.locale),
          source: subjectKind,
          subjectId: preference.subjectId,
          languagePackScopes
        });
      }
    }

    return this.readyResolvedLocale({ locale: this.defaultLocale, source: 'DEFAULT', languagePackScopes });
  }

  async resolveGlobalLocale(): Promise<ResolvedLocale> {
    const languagePackScopes = [GLOBAL_LANGUAGE_PACK_SCOPE];
    const preference = await this.options.db?.localePreference.findUnique({ where: {
      whatsAppAccountId_subjectKind_subjectId: { whatsAppAccountId: this.whatsAppAccountId, subjectKind: 'GLOBAL', subjectId: 'global' }
    } });
    if (preference && this.hasLocale(preference.locale, languagePackScopes)) {
      return this.readyResolvedLocale({ locale: normalizeLocale(preference.locale), source: 'GLOBAL', subjectId: 'global', languagePackScopes });
    }
    return this.readyResolvedLocale({ locale: this.defaultLocale, source: 'DEFAULT', languagePackScopes });
  }

  async translatorForScope(scopeId: string): Promise<TranslateFn> {
    const locale = await this.resolveScopeLocale(scopeId);
    return this.translator(locale.locale, locale.languagePackScopes);
  }

  localeFallbackChain(locale: string, scopes?: LanguagePackScope[] | undefined): string[] {
    return localeFallbacks(locale, this.fallbackLocaleFor(locale, scopes), this.defaultLocale);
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
    // Host-owned catalogs cover legacy plugins and core messages. A new package
    // key can use its defaults until startup seeds it into the stored copy.
    const savedScopes = [...this.scopeCandidates(scopes).filter(scope => scope.kind === 'SCOPE').map(scope => scope.subjectId), ''];
    for (const scopeId of savedScopes) {
      for (const catalog of this.savedCatalogs.get(scopeId)?.values() ?? []) {
        if (!key.startsWith(`${catalog.namespace}.`)) continue;
        for (const candidate of localeFallbacks(locale, this.fallbackLocaleFor(locale, scopes), catalog.defaultLocale)) {
          const template = catalog.catalogs[candidate]?.[key];
          if (template !== undefined) return formatMessage(template, params);
        }
      }
    }
    // Once a community owns a namespace, neither bundled defaults nor pack refreshes
    // may replace its wording. Missing variants fall back only within saved catalogs.
    for (const scope of this.scopeCandidates(scopes)) {
      if (scope.kind !== 'SCOPE') continue;
      for (const catalog of this.configuredCatalogs.get(scope.subjectId)?.values() ?? []) {
        if (!key.startsWith(`${catalog.namespace}.`)) continue;
        for (const candidate of localeFallbacks(locale, this.fallbackLocaleFor(locale, scopes), catalog.defaultLocale)) {
          const template = catalog.catalogs[candidate]?.[key];
          if (template !== undefined) return formatMessage(template, params);
        }
        return key;
      }
    }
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

    const actorIdentityId = input.actor?.identityAddress?.identityId?.trim();
    if (actorIdentityId) {
      scopes.push({ kind: 'IDENTITY', subjectId: actorIdentityId });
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
          whatsAppAccountId_subjectKind_subjectId: {
            whatsAppAccountId: this.whatsAppAccountId,
            subjectKind: 'GROUP',
            subjectId: input.message.chatId
          }
        }
      });
      if (groupPreference) {
        candidates.push(groupPreference as LocalePreferenceRecord);
      }
    } else {
      const actorIdentityId = input.actor?.identityAddress?.identityId?.trim();
      if (actorIdentityId) {
        const row = await db.localePreference.findUnique({
          where: {
            whatsAppAccountId_subjectKind_subjectId: {
              whatsAppAccountId: this.whatsAppAccountId,
              subjectKind: 'IDENTITY',
              subjectId: actorIdentityId
            }
          }
        });
        if (row) {
          candidates.push(row as LocalePreferenceRecord);
        }
      }
    }

    if (input.scopeId) {
      const scopePreference = await db.localePreference.findUnique({
        where: {
          whatsAppAccountId_subjectKind_subjectId: {
            whatsAppAccountId: await this.profileSettingsAccount(input.scopeId),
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
        whatsAppAccountId_subjectKind_subjectId: {
          whatsAppAccountId: this.whatsAppAccountId,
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

  private async isReloadableLocale(locale: string): Promise<boolean> {
    if (locale === this.defaultLocale) {
      return true;
    }
    if (!this.options.db) {
      return this.hasLocale(locale);
    }
    const installed = await this.options.db.languagePackInstallation.findMany({
      where: {
        whatsAppAccountId: this.whatsAppAccountId,
        locale,
        enabled: true
      }
    });
    return installed.length > 0;
  }

  async refreshSourceBackedLanguagePacks(input: { allAccounts?: boolean | undefined } = {}): Promise<void> {
    const db = this.requireDb();
    const where: Prisma.LanguagePackInstallationWhereInput = {
      source: { not: null }
    };
    if (!input.allAccounts) {
      where.whatsAppAccountId = this.whatsAppAccountId;
    }
    const packs = await db.languagePackInstallation.findMany({
      where
    });
    for (const pack of packs) {
      if (!pack.source) {
        continue;
      }
      const definition = await readLanguagePackDirectory(pack.source);
      if (
        definition.manifest.packId !== pack.packId ||
        definition.manifest.version !== pack.version ||
        definition.manifest.locale !== normalizeLocale(pack.locale)
      ) {
        throw new Error(
          `Language pack source ${pack.source} no longer matches installed pack ${pack.packId}@${pack.version} for ${pack.locale}.`
        );
      }
      await this.refreshInstalledLanguagePack(pack, definition);
    }
  }

  private async refreshInstalledLanguagePack(pack: LanguagePackInstallation, definition: LanguagePackDefinition): Promise<LanguagePackDefinition> {
    const catalogs = { ...definition.catalogs };
    const provenance = languagePackSourceProvenanceSchema.parse(pack.sourceProvenanceJson ?? {});
    for (const [namespace, catalog] of Object.entries(catalogs)) provenance[namespace] = {
      kind: 'directory', source: definition.source ?? pack.source ?? definition.manifest.packId,
      version: definition.manifest.version, catalogSha256: languageCatalogsSha256({ [namespace]: catalog })
    };
    const contributions = await this.catalogSources?.(pack.whatsAppAccountId, pack.locale, new Set(Object.keys(definition.catalogs))) ?? [];
    const contributed = new Set<string>();
    for (const contribution of contributions) {
      if (normalizeLocale(contribution.locale) !== normalizeLocale(pack.locale)) throw new Error('Language source locale mismatch');
      if (contributed.has(contribution.namespace)) throw new Error(`Multiple plugin language sources for ${contribution.namespace}`);
      contributed.add(contribution.namespace);
      const source = languagePackSourceProvenanceSchema.parse({ [contribution.namespace]: contribution.provenance });
      const fragment = languagePackCatalogsSchema.parse({ [contribution.namespace]: contribution.catalog });
      if (contribution.provenance.catalogSha256 !== languageCatalogsSha256(fragment)) throw new Error('Plugin language source digest mismatch');
      // A pack maintainer owns its declared namespaces. Older packages can still supply absent namespaces.
      if (Object.hasOwn(definition.catalogs, contribution.namespace)) continue;
      Object.assign(catalogs, fragment);
      Object.assign(provenance, source);
    }
    if (pack.activeRevisionId) {
      const active = await this.requireDb().languagePackRevision.findFirst({ where: { id: pack.activeRevisionId, installationId: pack.id }, select: { generatedJson: true } });
      if (active) {
        const { applyGeneratedCatalogs } = await import('./languagePackRevisions');
        Object.assign(catalogs, applyGeneratedCatalogs(catalogs, active.generatedJson));
      }
    }
    const merged = mergeLanguagePackCatalogs({ current: pack.catalogsJson, previousSource: pack.sourceCatalogsJson,
      incoming: catalogs, previousConflicts: pack.refreshConflictsJson });
    const manifest = { ...definition.manifest, namespaces: Object.keys(merged.catalogs).sort() };
    const data = { displayName: manifest.displayName, source: definition.source ?? pack.source,
      manifestJson: toJsonInput(manifest), catalogsJson: toJsonInput(merged.catalogs),
      sourceCatalogsJson: toJsonInput(merged.sourceCatalogs), sourceProvenanceJson: toJsonInput(provenance), refreshConflictsJson: toJsonInput(merged.conflicts) };
    // PostgreSQL JSONB can reorder keys. Compare values so unchanged startup refreshes do not write.
    const alreadyRefreshed = (row: LanguagePackInstallation | null): boolean => row !== null &&
      (Object.keys(data) as Array<keyof typeof data>).every(key => isDeepStrictEqual(row[key], data[key]));
    if (!alreadyRefreshed(pack)) {
      try {
        // Fence edits made while the source was read; never overwrite a concurrent custom edit.
        await this.requireDb().languagePackInstallation.update({
          where: { id: pack.id, whatsAppAccountId: pack.whatsAppAccountId, updatedAt: pack.updatedAt }, data
        });
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2025') throw error;
        const current = await this.requireDb().languagePackInstallation.findFirst({
          where: { id: pack.id, whatsAppAccountId: pack.whatsAppAccountId }
        });
        // Bot and worker may refresh the same pack together. Accept only an identical committed result.
        if (!alreadyRefreshed(current)) throw error;
      }
    }
    return { ...definition, manifest, catalogs: merged.catalogs };
  }

  private revisionSignature(packs: Array<{ id: string; activeRevisionId?: string | null }>): string {
    return JSON.stringify(packs.map(pack => [pack.id, pack.activeRevisionId ?? null]).sort());
  }

  private async checkActiveRevisions(): Promise<void> {
    if (this.refreshPromise) return this.refreshPromise;
    if (!this.initializedManifests || !this.options.db || Date.now() < this.nextRevisionCheck) return;
    this.nextRevisionCheck = Date.now() + 10_000;
    const manifests = this.initializedManifests;
    const db = this.options.db;
    this.refreshPromise = (async () => {
      const pointers = await db.languagePackInstallation.findMany({
        where: { ...await this.packOwnersWhere(), enabled: true }, select: { id: true, activeRevisionId: true }
      });
      if (this.revisionSignature(pointers) === this.packRevisionSignature) return;
      await this.reloadInstalledLanguagePacks();
      await this.initializeMessageCatalogs(manifests);
    })().finally(() => { this.refreshPromise = undefined; });
    return this.refreshPromise;
  }

  private async readyResolvedLocale(locale: ResolvedLocale): Promise<ResolvedLocale> {
    await this.checkActiveRevisions();
    // Resolve on each operation, so console saves propagate across bot/worker processes.
    // Reading packs again never mutates this persisted, community-owned catalog.
    const scopeIds = (locale.languagePackScopes ?? []).filter(scope => scope.kind === 'SCOPE').map(scope => scope.subjectId);
    await this.loadSavedCatalogs(scopeIds);
    if (scopeIds.length && this.options.db?.pluginInstance?.findMany) {
      const rows = await this.options.db.pluginInstance.findMany({
        where: { botProfileId: { in: scopeIds }, ...(await this.profilesMode()).v2 ? {} : { botProfile: { whatsAppAccountId: this.whatsAppAccountId } } },
        select: { botProfileId: true, pluginId: true, configJson: true }
      });
      for (const scopeId of scopeIds) this.configuredCatalogs.set(scopeId, new Map());
      for (const row of rows) {
        const config = row.configJson as Record<string, unknown>;
        const candidate = config?.messages as Partial<ConfiguredMessages> | undefined;
        // Older plugins also use a "messages" object for unrelated templates.
        if (candidate?.version !== 1 || candidate.namespace !== row.pluginId) continue;
        const parsed = configuredMessagesSchema.parse(config.messages);
        if (parsed.namespace !== row.pluginId) throw new Error('Configured message namespace does not match its owner.');
        this.configuredCatalogs.get(row.botProfileId)!.set(row.pluginId, parsed);
      }
    }
    readyNaturalDateParserForLocale(locale.locale);
    return locale;
  }

  private async loadSavedCatalogs(scopeIds: string[]): Promise<void> {
    if (!this.options.db?.runtimeSetting?.findMany) return;
    const scopes = [...new Set(['', ...scopeIds])];
    // A profile's saved texts live with the account that owns the profile (the bot-wide ones with this bot's).
    const owners = await Promise.all(scopes.map(async scopeId => scopeId ? this.profileSettingsAccount(scopeId) : this.whatsAppAccountId));
    const byOwner = new Map<string, Array<{ key: { startsWith: string } }>>();
    scopes.forEach((scopeId, index) => {
      const prefixes = byOwner.get(owners[index]!) ?? [];
      prefixes.push({ key: { startsWith: messageCatalogSettingPrefix(scopeId) } });
      byOwner.set(owners[index]!, prefixes);
    });
    const perOwner = [...byOwner].map(([whatsAppAccountId, OR]) => ({ whatsAppAccountId, OR }));
    const rows = await this.options.db.runtimeSetting.findMany({ where: perOwner.length === 1 ? perOwner[0]! : { OR: perOwner } });
    for (const scopeId of scopes) this.savedCatalogs.set(scopeId, new Map());
    for (const row of rows) {
      const saved = savedMessageCatalogSchema.parse(row.valueJson);
      if (row.key !== messageCatalogSettingKey(saved.messages.namespace, saved.scopeId) || !scopes.includes(saved.scopeId ?? '')) {
        throw new Error('Saved message catalog ownership mismatch.');
      }
      this.savedCatalogs.get(saved.scopeId ?? '')!.set(saved.messages.namespace, saved.messages);
    }
  }

  private async recordLifecycleAudit(input: {
    actorIdentityId?: string | undefined;
    action: string;
    targetJson: unknown;
    scopeId?: string | undefined;
  }): Promise<void> {
    if (!this.audit) {
      return;
    }

    await this.audit.record({
      ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      action: input.action,
      targetJson: input.targetJson
    });
  }

  private registerDefaults(): void {
    for (const entry of this.defaultCatalogs) {
      this.registerScopedCatalog(GLOBAL_LANGUAGE_PACK_SCOPE, entry.locale, entry.namespace, entry.catalog);
      if (entry.locale === this.defaultLocale) {
        this.installedLocaleNamesByScopeLocale.set(
          scopedLocaleKey(GLOBAL_LANGUAGE_PACK_SCOPE, this.defaultLocale),
          entry.locale === 'en' ? 'English' : 'Português (Portugal)'
        );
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

  private async assertIdentitySubject(subjectKind: LocalePreferenceSubjectKind, subjectId: string): Promise<void> {
    if (subjectKind !== 'IDENTITY') {
      return;
    }
    const identityId = subjectId.trim();
    if (!identityId) {
      throw new Error('Identity locale subjects require an authoritative identity id.');
    }
    try {
      if (!this.identityAddresses) {
        throw new Error('Identity address service is unavailable.');
      }
      await this.identityAddresses.resolveStableIdentityById(identityId);
    } catch {
      throw new Error(`Authoritative identity ${identityId} is unavailable.`);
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

function cloneCatalogStore(
  source: Map<string, Map<string, Map<string, string>>>
): Map<string, Map<string, Map<string, string>>> {
  return new Map(
    [...source.entries()].map(([scope, locales]) => [
      scope,
      new Map(
        [...locales.entries()].map(([locale, catalog]) => [
          locale,
          new Map(catalog)
        ])
      )
    ])
  );
}

function restoreCatalogStore(
  target: Map<string, Map<string, Map<string, string>>>,
  snapshot: Map<string, Map<string, Map<string, string>>>
): void {
  for (const [scope, locales] of snapshot.entries()) {
    target.set(
      scope,
      new Map(
        [...locales.entries()].map(([locale, catalog]) => [
          locale,
          new Map(catalog)
        ])
      )
    );
  }
}

function restoreFlatStore(target: Map<string, string>, snapshot: Map<string, string>): void {
  for (const [key, value] of snapshot.entries()) {
    target.set(key, value);
  }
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
