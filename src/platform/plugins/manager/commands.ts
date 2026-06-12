import type { CommandRouter } from '../../../router/commandRouter';
import type {
  PluginConfigMutationResult,
  PluginLifecycleSummary,
  PluginManager,
  PluginRemoveResult,
  PluginTrustResult,
  PluginVerifyResult
} from './pluginManager';
import type { PermissionManager } from '../../../core/permissionManager/permissionManager';
import { validatePluginManifest } from '../manifest';
import type { TranslateFn } from '../../../core/i18n';

function parseKeyValueArgs(args: string[]): Record<string, unknown> {
  const parsed: Record<string, unknown> = {};
  for (const arg of args) {
    const separator = arg.indexOf('=');
    if (separator <= 0) {
      continue;
    }
    const key = arg.slice(0, separator);
    const value = arg.slice(separator + 1);
    parsed[key] = coerceValue(value);
  }
  return parsed;
}

function coerceValue(value: string): unknown {
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) && value.trim() !== '' ? numeric : value;
}

export function registerPluginCommands(router: CommandRouter, plugins: PluginManager, permissions: PermissionManager): void {
  const admin = {
    plane: 'bot_admin' as const,
    interaction: 'private_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    auditAction: 'plugin.admin',
    mutation: 'none' as const
  };

  router.register('plugin', 'list', {
    ...admin,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 10,
      usage: '/plugin list',
      descriptionKey: 'core.help.description.pluginList'
    }
  }, async ({ scopeId, t }) => ({
    handled: true,
    text: await formatPluginList(plugins, t, scopeId)
  }));

  router.register('plugin', 'registry', {
    ...admin,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 15,
      usage: '/plugin registry [plugin.id]',
      descriptionKey: 'core.help.description.pluginRegistry'
    }
  }, async ({ command, t }) => {
    const rows = await plugins.listRegistry(command.args[0]);
    return { handled: true, text: rows.join('\n') || t('core.plugin.registryEmpty') };
  });

  router.register('plugin', 'install', {
    ...admin,
    permission: 'plugin.install',
    auditAction: 'plugin.installed',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 18,
      usage: '/plugin install plugin.id [version]',
      descriptionKey: 'core.help.description.pluginInstall'
    }
  }, async ({ command, message, t }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageInstall') };
    }
    return { handled: true, text: formatLifecycleSummary(await plugins.install(pluginId, command.args[1], message.senderWid), t, 'installed') };
  });

  router.register('plugin', 'install-source', {
    ...admin,
    permission: 'plugin.install',
    auditAction: 'plugin.installed',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 19,
      usage: '/plugin install-source sourceKind sourceUri [trustLevel]',
      descriptionKey: 'core.help.description.pluginInstallSource'
    }
  }, async ({ command, message, t }) => {
    const sourceKind = command.args[0];
    const sourceUri = command.args[1];
    if (!sourceKind || !sourceUri) {
      return { handled: true, text: t('core.plugin.usageInstallSource') };
    }
    const trustLevel = parseTrustLevel(command.args[2]);
    if (command.args[2] && !trustLevel) {
      return { handled: true, text: t('core.plugin.usageTrustLevel') };
    }
    return {
      handled: true,
      text: formatLifecycleSummary(await plugins.installSource(sourceKind, sourceUri, trustLevel, message.senderWid), t, 'installed')
    };
  });

  router.register('plugin', 'update', {
    ...admin,
    permission: 'plugin.update',
    auditAction: 'plugin.updated',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 21,
      usage: '/plugin update plugin.id [version]',
      descriptionKey: 'core.help.description.pluginUpdate'
    }
  }, async ({ command, message, t }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageUpdate') };
    }
    return { handled: true, text: formatLifecycleSummary(await plugins.update(pluginId, command.args[1], message.senderWid), t, 'updated') };
  });

  router.register('plugin', 'remove', {
    ...admin,
    permission: 'plugin.remove',
    auditAction: 'plugin.removed',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 32,
      usage: '/plugin remove plugin.id [force]',
      descriptionKey: 'core.help.description.pluginRemove'
    }
  }, async ({ command, message, t }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageRemove') };
    }
    const force = command.args[1]?.toLowerCase() === 'force';
    return { handled: true, text: formatRemoveResult(await plugins.remove(pluginId, { force, actorWid: message.senderWid }), t) };
  });

  router.register('plugin', 'enable', {
    ...admin,
    permission: 'plugin.enable',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 20,
      usage: '/plugin enable plugin.id',
      descriptionKey: 'core.help.description.pluginEnable'
    }
  }, async ({ command, message, scopeId, t }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageEnable') };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    await plugins.setEnabled(pluginId, effectiveScopeId, true);
    return { handled: true, text: t('core.plugin.enabled', { pluginId, scopeId: effectiveScopeId }) };
  });

  router.register('plugin', 'disable', {
    ...admin,
    permission: 'plugin.enable',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 30,
      usage: '/plugin disable plugin.id',
      descriptionKey: 'core.help.description.pluginDisable'
    }
  }, async ({ command, message, scopeId, t }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageDisable') };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    await plugins.setEnabled(pluginId, effectiveScopeId, false);
    return { handled: true, text: t('core.plugin.disabled', { pluginId, scopeId: effectiveScopeId }) };
  });

  router.register('plugin', 'config', {
    ...admin,
    permission: 'plugin.configure',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 40,
      usage: '/plugin config plugin.id key=value ...',
      descriptionKey: 'core.help.description.pluginConfig'
    }
  }, async ({ command, message, scopeId, t }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageConfig') };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    await plugins.configure(pluginId, effectiveScopeId, parseKeyValueArgs(command.args.slice(1)));
    return { handled: true, text: t('core.plugin.configured', { pluginId, scopeId: effectiveScopeId }) };
  });

  router.register('plugin', 'config-unset', {
    ...admin,
    permission: 'plugin.configure',
    auditAction: 'plugin.config.unset',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 45,
      usage: '/plugin config-unset plugin.id key',
      descriptionKey: 'core.help.description.pluginConfigUnset'
    }
  }, async ({ command, message, scopeId, t }) => {
    const pluginId = command.args[0];
    const key = command.args[1];
    if (!pluginId || !key) {
      return { handled: true, text: t('core.plugin.usageConfigUnset') };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    const result = await plugins.unsetConfig(pluginId, effectiveScopeId, key, message.senderWid);
    return { handled: true, text: formatPluginConfigMutation(result, t) };
  });

  router.register('plugin', 'config-reset', {
    ...admin,
    permission: 'plugin.configure',
    auditAction: 'plugin.config.reset',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 46,
      usage: '/plugin config-reset plugin.id',
      descriptionKey: 'core.help.description.pluginConfigReset'
    }
  }, async ({ command, message, scopeId, t }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageConfigReset') };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    const result = await plugins.resetConfig(pluginId, effectiveScopeId, message.senderWid);
    return { handled: true, text: formatPluginConfigMutation(result, t) };
  });

  router.register('plugin', 'status', {
    ...admin,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 50,
      usage: '/plugin status plugin.id',
      descriptionKey: 'core.help.description.pluginStatus'
    }
  }, async ({ command, message, scopeId, t }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageStatus') };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    return { handled: true, text: await plugins.status(pluginId, effectiveScopeId) };
  });

  router.register('plugin', 'verify', {
    ...admin,
    permission: 'plugin.trust',
    auditAction: 'plugin.verified',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 55,
      usage: '/plugin verify plugin.id',
      descriptionKey: 'core.help.description.pluginVerify'
    }
  }, async ({ command, message, t }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageVerify') };
    }
    return { handled: true, text: formatVerifyResult(await plugins.verify(pluginId, message.senderWid), t) };
  });

  router.register('plugin', 'trust', {
    ...admin,
    permission: 'plugin.trust',
    auditAction: 'plugin.trust.updated',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 56,
      usage: '/plugin trust plugin.id verified|local-dev|unsafe',
      descriptionKey: 'core.help.description.pluginTrust'
    }
  }, async ({ command, message, t }) => {
    const pluginId = command.args[0];
    const trustLevel = parseTrustLevel(command.args[1]);
    if (!pluginId || !trustLevel) {
      return { handled: true, text: t('core.plugin.usageTrust') };
    }
    return { handled: true, text: formatTrustResult(await plugins.trust(pluginId, trustLevel, message.senderWid), t) };
  });

  router.register('plugin', 'reload', {
    ...admin,
    permission: 'plugin.update',
    auditAction: 'plugin.reloaded',
    mutation: 'cache',
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 57,
      usage: '/plugin reload [plugin.id|all]',
      descriptionKey: 'core.help.description.pluginReload'
    }
  }, async ({ command, t }) => {
    const target = command.args[0];
    const result = await plugins.reload(!target || target === 'all' ? undefined : target);
    return { handled: true, text: t('core.plugin.reloaded', { pluginIds: result.pluginIds.join(', ') || 'none' }) };
  });

  router.register('plugin', 'test', {
    ...admin,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 60,
      usage: '/plugin test plugin.id',
      descriptionKey: 'core.help.description.pluginTest'
    }
  }, async ({ command, t }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageTest') };
    }
    const manifest = plugins.listManifests().find((candidate) => candidate.pluginId === pluginId);
    if (!manifest) {
      return { handled: true, text: t('core.plugin.unknown', { pluginId }) };
    }
    try {
      validatePluginManifest(manifest);
      manifest.configSchema.parse({});
      return { handled: true, text: t('core.plugin.testPassed', { pluginId, version: manifest.version }) };
    } catch (error) {
      return {
        handled: true,
        text: t('core.plugin.testFailed', {
          pluginId,
          reason: error instanceof Error ? error.message : String(error)
        })
      };
    }
  });

  router.register('plugin', 'explain', {
    ...admin,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 70,
      usage: '/plugin explain plugin.id',
      descriptionKey: 'core.help.description.pluginExplain'
    }
  }, async ({ command, t }) => {
    const pluginId = command.args[0];
    return { handled: true, text: pluginId ? plugins.explain(pluginId) : t('core.plugin.usageExplain') };
  });
}

async function formatPluginList(plugins: PluginManager, t: TranslateFn, scopeId?: string | undefined): Promise<string> {
  const listPluginSummaries = (plugins as unknown as {
    listPluginSummaries?: (scopeId?: string | undefined) => Promise<string[]>;
  }).listPluginSummaries;
  if (listPluginSummaries) {
    const rows = await listPluginSummaries.call(plugins, scopeId);
    return rows.join('\n') || t('core.plugin.noneInstalled');
  }
  return plugins.listManifests().map((manifest) => `${manifest.pluginId}: ${plugins.describe(manifest.pluginId, t)}`).join('\n') || t('core.plugin.noneInstalled');
}

function formatLifecycleSummary(result: PluginLifecycleSummary, t: TranslateFn, action: 'installed' | 'updated'): string {
  return t(action === 'installed' ? 'core.plugin.installed' : 'core.plugin.updated', {
    pluginId: result.pluginId,
    version: result.version,
    trustLevel: result.trustLevel,
    sourceKind: result.sourceKind
  });
}

function formatRemoveResult(result: PluginRemoveResult, t: TranslateFn): string {
  switch (result.kind) {
    case 'not-installed':
      return t('core.plugin.notInstalled', { pluginId: result.pluginId });
    case 'enabled':
      return t('core.plugin.removeBlockedEnabled', {
        pluginId: result.pluginId,
        scopes: result.enabledScopes.join(', ')
      });
    case 'required-by':
      return t('core.plugin.removeBlockedDependents', {
        pluginId: result.pluginId,
        dependents: result.dependents.join(', ')
      });
    case 'removed':
      return t('core.plugin.removed', {
        pluginId: result.pluginId,
        disabledPlugins: result.disabledPlugins.join(', ') || 'none'
      });
  }
}

function formatVerifyResult(result: PluginVerifyResult, t: TranslateFn): string {
  switch (result.kind) {
    case 'not-installed':
      return t('core.plugin.notInstalled', { pluginId: result.pluginId });
    case 'verified':
      return t('core.plugin.verified', {
        pluginId: result.pluginId,
        checksumSha256: result.checksumSha256,
        trustLevel: result.trustLevel
      });
  }
}

function formatTrustResult(result: PluginTrustResult, t: TranslateFn): string {
  switch (result.kind) {
    case 'not-installed':
      return t('core.plugin.notInstalled', { pluginId: result.pluginId });
    case 'updated':
      return t('core.plugin.trustUpdated', {
        pluginId: result.pluginId,
        trustLevel: result.trustLevel
      });
  }
}

function parseTrustLevel(input: string | undefined): 'VERIFIED' | 'LOCAL_DEV' | 'UNSAFE' | undefined {
  switch (input?.toLowerCase()) {
    case 'verified':
      return 'VERIFIED';
    case 'local-dev':
      return 'LOCAL_DEV';
    case 'unsafe':
      return 'UNSAFE';
    default:
      return undefined;
  }
}

function formatPluginConfigMutation(result: PluginConfigMutationResult, t: TranslateFn): string {
  switch (result.kind) {
    case 'unknown-plugin':
      return t('core.plugin.unknown', { pluginId: result.pluginId });
    case 'unknown-key':
      return t('core.plugin.unknownConfigKey', {
        pluginId: result.pluginId,
        key: result.key,
        keys: result.knownKeys.join(', ') || 'none'
      });
    case 'invalid-config':
      return t('core.plugin.configInvalidAfterReset', {
        pluginId: result.pluginId,
        reason: result.reason
      });
    case 'noop':
      if (result.reason === 'key-not-set') {
        return t('core.plugin.configUnsetNoop', {
          pluginId: result.pluginId,
          key: result.key ?? '',
          scopeId: result.scopeId
        });
      }
      return t('core.plugin.configResetNoop', {
        pluginId: result.pluginId,
        scopeId: result.scopeId
      });
    case 'updated':
      if (result.removedKey) {
        return t('core.plugin.configUnset', {
          pluginId: result.pluginId,
          key: result.removedKey,
          scopeId: result.scopeId
        });
      }
      return t('core.plugin.configReset', {
        pluginId: result.pluginId,
        removedKeys: result.removedKeys,
        scopeId: result.scopeId
      });
  }
}
