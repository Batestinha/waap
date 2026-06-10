import type { CommandRouter } from '../../router/commandRouter';
import type { PluginManager } from './pluginManager';
import type { PermissionManager } from '../permissionManager/permissionManager';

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
    auditAction: 'plugin.admin'
  };

  router.register('plugin', 'list', {
    ...admin,
    help: {
      family: 'Plugins',
      familyOrder: 60,
      order: 10,
      usage: '/plugin list',
      description: 'List installed operational plugins.'
    }
  }, async () => ({
    handled: true,
    text: plugins.listManifests().map((manifest) => `${manifest.pluginId}: ${manifest.description}`).join('\n')
  }));

  router.register('plugin', 'enable', {
    ...admin,
    permission: 'plugin.enable',
    dangerous: true,
    help: {
      family: 'Plugins',
      familyOrder: 60,
      order: 20,
      usage: '/plugin enable plugin.id',
      description: 'Enable a plugin in the current scope.'
    }
  }, async ({ command, message, scopeId }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: 'Usage: /plugin enable plugin.id' };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    await plugins.setEnabled(pluginId, effectiveScopeId, true);
    return { handled: true, text: `Enabled ${pluginId} in scope ${effectiveScopeId}.` };
  });

  router.register('plugin', 'disable', {
    ...admin,
    permission: 'plugin.enable',
    dangerous: true,
    help: {
      family: 'Plugins',
      familyOrder: 60,
      order: 30,
      usage: '/plugin disable plugin.id',
      description: 'Disable a plugin in the current scope.'
    }
  }, async ({ command, message, scopeId }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: 'Usage: /plugin disable plugin.id' };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    await plugins.setEnabled(pluginId, effectiveScopeId, false);
    return { handled: true, text: `Disabled ${pluginId} in scope ${effectiveScopeId}.` };
  });

  router.register('plugin', 'config', {
    ...admin,
    permission: 'plugin.configure',
    help: {
      family: 'Plugins',
      familyOrder: 60,
      order: 40,
      usage: '/plugin config plugin.id key=value ...',
      description: 'Configure plugin settings in the current scope.'
    }
  }, async ({ command, message, scopeId }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: 'Usage: /plugin config plugin.id key=value ...' };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    await plugins.configure(pluginId, effectiveScopeId, parseKeyValueArgs(command.args.slice(1)));
    return { handled: true, text: `Configured ${pluginId} in scope ${effectiveScopeId}.` };
  });

  router.register('plugin', 'status', {
    ...admin,
    help: {
      family: 'Plugins',
      familyOrder: 60,
      order: 50,
      usage: '/plugin status plugin.id',
      description: 'Show plugin status for the current scope.'
    }
  }, async ({ command, message, scopeId }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: 'Usage: /plugin status plugin.id' };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    return { handled: true, text: await plugins.status(pluginId, effectiveScopeId) };
  });

  router.register('plugin', 'test', {
    ...admin,
    help: {
      family: 'Plugins',
      familyOrder: 60,
      order: 60,
      usage: '/plugin test plugin.id',
      description: 'Dry-run plugin manifest checks.'
    }
  }, async ({ command }) => {
    const pluginId = command.args[0];
    return { handled: true, text: pluginId ? plugins.explain(pluginId) : 'Usage: /plugin test plugin.id' };
  });

  router.register('plugin', 'explain', {
    ...admin,
    help: {
      family: 'Plugins',
      familyOrder: 60,
      order: 70,
      usage: '/plugin explain plugin.id',
      description: 'Explain a plugin manifest and configuration.'
    }
  }, async ({ command }) => {
    const pluginId = command.args[0];
    return { handled: true, text: pluginId ? plugins.explain(pluginId) : 'Usage: /plugin explain plugin.id' };
  });
}
