import type { CommandRouter } from '../../router/commandRouter';
import type { I18nService } from './i18nService';
import type { LocalePreferenceSubjectKind } from './types';

export function registerLanguageCommands(router: CommandRouter, i18n: I18nService): void {
  const admin = {
    plane: 'bot_admin' as const,
    interaction: 'either_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    auditAction: 'language.admin'
  };

  router.register('language', 'list', {
    ...admin,
    help: {
      familyKey: 'core.help.family.language',
      familyOrder: 55,
      order: 10,
      usage: '/language list',
      descriptionKey: 'core.help.description.languageList'
    }
  }, async ({ t }) => {
    const packs = await i18n.listInstalledPacks();
    if (packs.length === 0) {
      return { handled: true, text: t('core.language.noPacks', { defaultLocale: i18n.getDefaultLocale() }) };
    }
    return {
      handled: true,
      text: packs.map((pack) => t('core.language.packLine', {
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
    dangerous: true,
    help: {
      familyKey: 'core.help.family.language',
      familyOrder: 55,
      order: 20,
      usage: '/language install /path/to/language-pack',
      descriptionKey: 'core.help.description.languageInstall'
    }
  }, async ({ command, t }) => {
    const sourcePath = command.args[0];
    if (!sourcePath) {
      return { handled: true, text: t('core.language.usageInstall') };
    }
    const manifest = await i18n.installFromDirectory(sourcePath);
    return {
      handled: true,
      text: t('core.language.installed', {
        packId: manifest.packId,
        version: manifest.version,
        locale: manifest.locale
      })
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
      return { handled: true, text: t('core.language.usageInstall') };
    }
    const manifest = await i18n.validateDirectory(sourcePath);
    return {
      handled: true,
      text: t('core.language.valid', {
        packId: manifest.packId,
        version: manifest.version,
        locale: manifest.locale
      })
    };
  });

  router.register('language', 'enable', {
    ...admin,
    dangerous: true,
    help: {
      familyKey: 'core.help.family.language',
      familyOrder: 55,
      order: 40,
      usage: '/language enable locale',
      descriptionKey: 'core.help.description.languageEnable'
    }
  }, async ({ command, t }) => {
    const locale = command.args[0];
    if (!locale) {
      return { handled: true, text: t('core.language.usageEnable') };
    }
    await i18n.setPackLocaleEnabled(locale, true);
    return { handled: true, text: t('core.language.enabled', { locale }) };
  });

  router.register('language', 'disable', {
    ...admin,
    dangerous: true,
    help: {
      familyKey: 'core.help.family.language',
      familyOrder: 55,
      order: 50,
      usage: '/language disable locale',
      descriptionKey: 'core.help.description.languageDisable'
    }
  }, async ({ command, t }) => {
    const locale = command.args[0];
    if (!locale) {
      return { handled: true, text: t('core.language.usageDisable') };
    }
    await i18n.setPackLocaleEnabled(locale, false);
    return { handled: true, text: t('core.language.disabled', { locale }) };
  });

  router.register('language', 'set', {
    ...admin,
    dangerous: true,
    help: {
      familyKey: 'core.help.family.language',
      familyOrder: 55,
      order: 60,
      usage: '/language set me|group|global|scope locale [scopeId]',
      descriptionKey: 'core.help.description.languageSet'
    }
  }, async ({ command, message, scopeId, t }) => {
    const target = command.args[0]?.toLowerCase();
    const locale = command.args[1];
    if (!target || !locale) {
      return { handled: true, text: t('core.language.usageSet') };
    }
    const subject = resolvePreferenceSubject(target, message.senderWid, message.chatId, message.context, scopeId, command.args[2]);
    if (subject.errorKey) {
      return { handled: true, text: t(subject.errorKey) };
    }
    if (!subject.kind || !subject.subjectId) {
      return { handled: true, text: t('core.language.usageSet') };
    }
    if (!i18n.hasLocale(locale)) {
      return { handled: true, text: t('core.language.invalidOrUnavailableLocale', { locale }) };
    }
    await i18n.setLocalePreference(subject.kind, subject.subjectId, locale);
    return {
      handled: true,
      text: t('core.language.preferenceSet', {
        subjectKind: subject.kind,
        subjectId: subject.subjectId,
        locale
      })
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
    const installedLocales = i18n.installedLocales().join(', ') || t('core.language.noInstalledLocales');
    return {
      handled: true,
      text: t('core.language.status', {
        locale: locale.locale,
        source: locale.source,
        installedLocales
      })
    };
  });
}

function resolvePreferenceSubject(
  target: string,
  senderWid: string,
  chatId: string,
  context: string,
  scopeId?: string | undefined,
  explicitScopeId?: string | undefined
): { kind?: LocalePreferenceSubjectKind | undefined; subjectId?: string | undefined; errorKey?: string | undefined } {
  switch (target) {
    case 'me':
      return { kind: 'IDENTITY', subjectId: senderWid };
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
