import type { CommandRouter } from '../router/commandRouter';
import type { I18nService } from '../../platform/i18n/i18nService';
import { normalizeLocale } from '../../platform/i18n/locale';
import type { LanguagePackScope, LocalePreferenceSubjectKind } from '../../platform/i18n/types';
import { requireStableIdentityAddress, type MessageActor } from '../../platform/identity/messageActor';

export function registerLanguageCommands(router: CommandRouter, i18n: I18nService): void {
  const admin = {
    plane: 'bot_admin' as const,
    interaction: 'either_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    auditAction: 'language.admin',
    mutation: 'none' as const
  };

  router.register('language', 'list', {
    ...admin,
    help: {
      familyKey: 'core.help.family.language',
      familyOrder: 55,
      order: 10,
      usage: '/language list [global|group|me|scope] [scopeId]',
      descriptionKey: 'core.help.description.languageList'
    }
  }, async ({ command, message, actor, scopeId, t }) => {
    const scope = resolveOptionalLanguagePackScope(command.args, 0, languageIdentityId(actor), message.chatId, message.context, scopeId);
    if (scope?.errorKey) {
      return { handled: true, text: t(scope.errorKey) };
    }
    const packs = await i18n.listInstalledPacks(scope?.scope);
    if (packs.length === 0) {
      return { handled: true, text: t('core.language.noPacks', { defaultLocale: i18n.getDefaultLocale() }), messageSlot: { key: 'core.language.noPacks' } };
    }
    return {
      handled: true,
      text: packs.map((pack) => t('core.language.packLine', {
        scope: formatLanguagePackScope({ kind: pack.scopeKind, subjectId: pack.scopeId }),
        locale: pack.locale,
        packId: pack.packId,
        version: pack.version,
        enabled: pack.enabled,
        source: pack.source ?? t('core.language.builtInSource')
      })).join('\n')
    };
  });

  router.register('language', 'install', {
    ...admin,
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.language',
      familyOrder: 55,
      order: 20,
      usage: '/language install /path/to/language-pack [global|group|me|scope] [scopeId]',
      descriptionKey: 'core.help.description.languageInstall'
    }
  }, async ({ command, message, actor, scopeId, t }) => {
    const sourcePath = command.args[0];
    if (!sourcePath) {
      return { handled: true, text: t('core.language.usageInstall'), messageSlot: { key: 'core.language.usageInstall' } };
    }
    const scope = resolveOptionalLanguagePackScope(command.args, 1, languageIdentityId(actor), message.chatId, message.context, scopeId) ??
      { scope: { kind: 'GLOBAL' as const, subjectId: 'global' } };
    if (scope.errorKey) {
      return { handled: true, text: t(scope.errorKey) };
    }
    if (!scope.scope) {
      return { handled: true, text: t('core.language.usageInstall'), messageSlot: { key: 'core.language.usageInstall' } };
    }
    const manifest = await i18n.installFromDirectory(sourcePath, scope.scope);
    return {
      handled: true,
      text: t('core.language.installed', {
        packId: manifest.packId,
        version: manifest.version,
        locale: manifest.locale,
        scope: formatLanguagePackScope(scope.scope)
      }), messageSlot: { key: 'core.language.installed' }
    };
  });

  router.register('language', 'validate', {
    ...admin,
    help: {
      familyKey: 'core.help.family.language',
      familyOrder: 55,
      order: 30,
      usage: '/language validate /path/to/language-pack',
      descriptionKey: 'core.help.description.languageValidate'
    }
  }, async ({ command, t }) => {
    const sourcePath = command.args[0];
    if (!sourcePath) {
      return { handled: true, text: t('core.language.usageValidate'), messageSlot: { key: 'core.language.usageValidate' } };
    }
    const manifest = await i18n.validateDirectory(sourcePath);
    return {
      handled: true,
      text: t('core.language.valid', {
        packId: manifest.packId,
        version: manifest.version,
        locale: manifest.locale
      }), messageSlot: { key: 'core.language.valid' }
    };
  });

  router.register('language', 'enable', {
    ...admin,
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.language',
      familyOrder: 55,
      order: 40,
      usage: '/language enable locale [global|group|me|scope] [scopeId]',
      descriptionKey: 'core.help.description.languageEnable'
    }
  }, async ({ command, message, actor, scopeId, t }) => {
    const locale = command.args[0];
    if (!locale) {
      return { handled: true, text: t('core.language.usageEnable'), messageSlot: { key: 'core.language.usageEnable' } };
    }
    const scope = resolveOptionalLanguagePackScope(command.args, 1, languageIdentityId(actor), message.chatId, message.context, scopeId) ??
      { scope: { kind: 'GLOBAL' as const, subjectId: 'global' } };
    if (scope.errorKey) {
      return { handled: true, text: t(scope.errorKey) };
    }
    if (!scope.scope) {
      return { handled: true, text: t('core.language.usageEnable'), messageSlot: { key: 'core.language.usageEnable' } };
    }
    await i18n.setPackLocaleEnabled(locale, true, scope.scope);
    return { handled: true, text: t('core.language.enabled', { locale, scope: formatLanguagePackScope(scope.scope) }), messageSlot: { key: 'core.language.enabled' } };
  });

  router.register('language', 'disable', {
    ...admin,
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.language',
      familyOrder: 55,
      order: 50,
      usage: '/language disable locale [global|group|me|scope] [scopeId]',
      descriptionKey: 'core.help.description.languageDisable'
    }
  }, async ({ command, message, actor, scopeId, t }) => {
    const locale = command.args[0];
    if (!locale) {
      return { handled: true, text: t('core.language.usageDisable'), messageSlot: { key: 'core.language.usageDisable' } };
    }
    const scope = resolveOptionalLanguagePackScope(command.args, 1, languageIdentityId(actor), message.chatId, message.context, scopeId) ??
      { scope: { kind: 'GLOBAL' as const, subjectId: 'global' } };
    if (scope.errorKey) {
      return { handled: true, text: t(scope.errorKey) };
    }
    if (!scope.scope) {
      return { handled: true, text: t('core.language.usageDisable'), messageSlot: { key: 'core.language.usageDisable' } };
    }
    await i18n.setPackLocaleEnabled(locale, false, scope.scope);
    return { handled: true, text: t('core.language.disabled', { locale, scope: formatLanguagePackScope(scope.scope) }), messageSlot: { key: 'core.language.disabled' } };
  });

  router.register('language', 'uninstall', {
    ...admin,
    interaction: 'private_same_chat',
    auditAction: 'language.uninstalled',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.language',
      familyOrder: 55,
      order: 55,
      usage: '/language uninstall locale [global|group|me|scope] [scopeId]',
      descriptionKey: 'core.help.description.languageUninstall'
    }
  }, async ({ command, message, actor, scopeId, t }) => {
    const localeInput = command.args[0];
    if (!localeInput) {
      return { handled: true, text: t('core.language.usageUninstall'), messageSlot: { key: 'core.language.usageUninstall' } };
    }

    let locale: string;
    try {
      locale = normalizeLocale(localeInput);
    } catch {
      return { handled: true, text: t('core.language.invalidLocale', { locale: localeInput }), messageSlot: { key: 'core.language.invalidLocale' } };
    }

    const actorIdentityId = languageIdentityId(actor);
    const scope = resolveOptionalLanguagePackScope(command.args, 1, actorIdentityId, message.chatId, message.context, scopeId) ??
      { scope: { kind: 'GLOBAL' as const, subjectId: 'global' } };
    if (scope.errorKey) {
      return { handled: true, text: t(scope.errorKey) };
    }
    if (!scope.scope) {
      return { handled: true, text: t('core.language.usageUninstall'), messageSlot: { key: 'core.language.usageUninstall' } };
    }

    const result = await i18n.uninstallLanguagePack({
      locale,
      scope: scope.scope,
      actorIdentityId
    });
    if (result.kind === 'not-installed') {
      return {
        handled: true,
        text: t('core.language.uninstallNotInstalled', {
          locale: result.locale,
          scope: formatLanguagePackScope(result.scope)
        }), messageSlot: { key: 'core.language.uninstallNotInstalled' }
      };
    }
    if (result.kind === 'non-removable') {
      return {
        handled: true,
        text: t(
          result.reason === 'default-locale'
            ? 'core.language.uninstallDefaultLocale'
            : 'core.language.uninstallBuiltIn',
          {
            locale: result.locale,
            scope: formatLanguagePackScope(result.scope)
          }
        )
      };
    }
    return {
      handled: true,
      text: t(
        result.fallbackLocale
          ? 'core.language.uninstalledWithFallback'
          : 'core.language.uninstalled',
        {
          locale: result.locale,
          scope: formatLanguagePackScope(result.scope),
          removedCount: result.removedCount,
          fallbackLocale: result.fallbackLocale,
          sourceFiles: result.sourceFilesTouched ? 'touched' : 'left untouched'
        }
      )
    };
  });

  router.register('language', 'set', {
    ...admin,
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.language',
      familyOrder: 55,
      order: 60,
      usage: '/language set me|group|global|scope locale [scopeId]',
      descriptionKey: 'core.help.description.languageSet'
    }
  }, async ({ command, message, actor, scopeId, t }) => {
    const target = command.args[0]?.toLowerCase();
    const locale = command.args[1];
    if (!target || !locale) {
      return { handled: true, text: t('core.language.usageSet'), messageSlot: { key: 'core.language.usageSet' } };
    }
    const subject = resolvePreferenceSubject(target, languageIdentityId(actor), message.chatId, message.context, scopeId, command.args[2]);
    if (subject.errorKey) {
      return { handled: true, text: t(subject.errorKey) };
    }
    if (!subject.kind || !subject.subjectId) {
      return { handled: true, text: t('core.language.usageSet'), messageSlot: { key: 'core.language.usageSet' } };
    }
    if (!i18n.hasLocaleForSubject(subject.kind, subject.subjectId, locale)) {
      return { handled: true, text: t('core.language.invalidOrUnavailableLocale', { locale }), messageSlot: { key: 'core.language.invalidOrUnavailableLocale' } };
    }
    await i18n.setLocalePreference(subject.kind, subject.subjectId, locale);
    return {
      handled: true,
      text: t('core.language.preferenceSet', {
        subjectKind: subject.kind,
        subjectId: subject.subjectId,
        locale
      }), messageSlot: { key: 'core.language.preferenceSet' }
    };
  });

  router.register('language', 'reload', {
    ...admin,
    interaction: 'private_same_chat',
    auditAction: 'language.reloaded',
    mutation: 'cache',
    help: {
      familyKey: 'core.help.family.language',
      familyOrder: 55,
      order: 65,
      usage: '/language reload [locale]',
      descriptionKey: 'core.help.description.languageReload'
    }
  }, async ({ command, actor, t }) => {
    const localeInput = command.args[0];
    if (localeInput) {
      try {
        normalizeLocale(localeInput);
      } catch {
        return { handled: true, text: t('core.language.invalidLocale', { locale: localeInput }), messageSlot: { key: 'core.language.invalidLocale' } };
      }
    }

    const result = await i18n.reloadLanguagePacks({
      ...(localeInput ? { locale: localeInput } : {}),
      actorIdentityId: languageIdentityId(actor)
    });
    if (result.kind === 'not-found') {
      return { handled: true, text: t('core.language.reloadNotFound', { locale: result.locale }), messageSlot: { key: 'core.language.reloadNotFound' } };
    }
    if (result.kind === 'failed') {
      return {
        handled: true,
        text: t('core.language.reloadFailed', { reason: result.reason }), messageSlot: { key: 'core.language.reloadFailed' }
      };
    }

    const locales = result.locales.join(', ') || t('core.language.noInstalledLocales');
    return {
      handled: true,
      text: t(
        result.requestedLocale && !result.targetedReloadSupported
          ? 'core.language.reloadedAllForLocale'
          : 'core.language.reloadedAll',
        {
          locale: result.requestedLocale,
          locales
        }
      )
    };
  });

  router.register('language', 'status', {
    ...admin,
    help: {
      familyKey: 'core.help.family.language',
      familyOrder: 55,
      order: 70,
      usage: '/language status',
      descriptionKey: 'core.help.description.languageStatus'
    }
  }, async ({ message, actor, scopeId, t }) => {
    const locale = await i18n.resolveLocale({ message, actor, scopeId });
    const installedLocales = i18n.installedLocales(locale.languagePackScopes).join(', ') || t('core.language.noInstalledLocales');
    return {
      handled: true,
      text: t('core.language.status', {
        locale: locale.locale,
        source: locale.source,
        installedLocales
      }), messageSlot: { key: 'core.language.status' }
    };
  });
}

function resolvePreferenceSubject(
  target: string,
  identityId: string,
  chatId: string,
  context: string,
  scopeId?: string | undefined,
  explicitScopeId?: string | undefined
): { kind?: LocalePreferenceSubjectKind | undefined; subjectId?: string | undefined; errorKey?: string | undefined } {
  switch (target) {
    case 'me':
      return { kind: 'IDENTITY', subjectId: identityId };
    case 'group':
      return context === 'group'
        ? { kind: 'GROUP', subjectId: chatId }
        : { errorKey: 'core.language.groupOnly' };
    case 'global':
      return { kind: 'GLOBAL', subjectId: 'global' };
    case 'scope': {
      const targetScopeId = explicitScopeId ?? scopeId;
      return targetScopeId
        ? { kind: 'SCOPE', subjectId: targetScopeId }
        : { errorKey: 'core.language.scopeRequired' };
    }
    default:
      return {};
  }
}

function resolveOptionalLanguagePackScope(
  args: string[],
  targetIndex: number,
  identityId: string,
  chatId: string,
  context: string,
  scopeId?: string | undefined
): { scope?: LanguagePackScope | undefined; errorKey?: string | undefined } | undefined {
  const target = args[targetIndex]?.toLowerCase();
  if (!target) {
    return undefined;
  }
  return resolveLanguagePackScope(target, identityId, chatId, context, scopeId, args[targetIndex + 1]);
}

function resolveLanguagePackScope(
  target: string,
  identityId: string,
  chatId: string,
  context: string,
  scopeId?: string | undefined,
  explicitScopeId?: string | undefined
): { scope?: LanguagePackScope | undefined; errorKey?: string | undefined } {
  switch (target) {
    case 'me':
      return { scope: { kind: 'IDENTITY', subjectId: identityId } };
    case 'group':
      return context === 'group'
        ? { scope: { kind: 'GROUP', subjectId: chatId } }
        : { errorKey: 'core.language.groupOnly' };
    case 'global':
      return { scope: { kind: 'GLOBAL', subjectId: 'global' } };
    case 'scope': {
      const targetScopeId = explicitScopeId ?? scopeId;
      return targetScopeId
        ? { scope: { kind: 'SCOPE', subjectId: targetScopeId } }
        : { errorKey: 'core.language.scopeRequired' };
    }
    default:
      return { errorKey: 'core.language.usageScopeTarget' };
  }
}

function formatLanguagePackScope(scope: LanguagePackScope): string {
  return `${scope.kind}:${scope.subjectId}`;
}

function languageIdentityId(actor: MessageActor | undefined): string {
  if (!actor) {
    throw new Error('Language identity operations require an authoritative message actor.');
  }
  return requireStableIdentityAddress(actor).identityId;
}
