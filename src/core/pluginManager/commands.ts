import type { CommandRouter } from '../../router/commandRouter';
import type { PluginConfigMutationResult, PluginManager } from './pluginManager';
import type { PermissionManager } from '../permissionManager/permissionManager';
import { validatePluginManifest } from '../../plugins/pluginManifest';
import type { TranslateFn } from '../i18n';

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
  }, async ({ t }) => ({
    handled: true,
    text: plugins.listManifests().map((manifest) => `${manifest.pluginId}: ${plugins.describe(manifest.pluginId, t)}`).join('\n') || t('core.plugin.noneInstalled')
  }));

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
