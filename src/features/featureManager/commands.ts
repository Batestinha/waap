import type { CommandRouter } from '../../router/commandRouter';
import type { FeatureManager } from './featureManager';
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

export function registerFeatureCommands(router: CommandRouter, features: FeatureManager, permissions: PermissionManager): void {
  const admin = {
    plane: 'bot_admin' as const,
    interaction: 'private_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    featureId: 'features.core',
    auditAction: 'feature.admin'
  };

  router.register('fm', 'list', {
    ...admin,
    help: {
      family: 'Features',
      familyOrder: 60,
      order: 10,
      usage: '/fm list',
      description: 'List feature manifests known to the bot.'
    }
  }, async () => ({
    handled: true,
    text: features.listManifests().map((manifest) => `${manifest.featureId}: ${manifest.description}`).join('\n')
  }));

  router.register('fm', 'enable', {
    ...admin,
    permission: 'feature.enable',
    dangerous: true,
    help: {
      family: 'Features',
      familyOrder: 60,
      order: 20,
      usage: '/fm enable feature.id',
      description: 'Enable a feature in the current scope.'
    }
  }, async ({ command, message, scopeId }) => {
    const featureId = command.args[0];
    if (!featureId) {
      return { handled: true, text: 'Usage: /fm enable feature.id' };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    await features.setEnabled(featureId, effectiveScopeId, true);
    return { handled: true, text: `Enabled ${featureId} in scope ${effectiveScopeId}.` };
  });

  router.register('fm', 'disable', {
    ...admin,
    permission: 'feature.enable',
    dangerous: true,
    help: {
      family: 'Features',
      familyOrder: 60,
      order: 30,
      usage: '/fm disable feature.id',
      description: 'Disable a feature in the current scope.'
    }
  }, async ({ command, message, scopeId }) => {
    const featureId = command.args[0];
    if (!featureId) {
      return { handled: true, text: 'Usage: /fm disable feature.id' };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    await features.setEnabled(featureId, effectiveScopeId, false);
    return { handled: true, text: `Disabled ${featureId} in scope ${effectiveScopeId}.` };
  });

  router.register('fm', 'config', {
    ...admin,
    permission: 'feature.configure',
    help: {
      family: 'Features',
      familyOrder: 60,
      order: 40,
      usage: '/fm config feature.id key=value ...',
      description: 'Configure feature settings in the current scope.'
    }
  }, async ({ command, message, scopeId }) => {
    const featureId = command.args[0];
    if (!featureId) {
      return { handled: true, text: 'Usage: /fm config feature.id key=value ...' };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    await features.configure(featureId, effectiveScopeId, parseKeyValueArgs(command.args.slice(1)));
    return { handled: true, text: `Configured ${featureId} in scope ${effectiveScopeId}.` };
  });

  router.register('fm', 'status', {
    ...admin,
    help: {
      family: 'Features',
      familyOrder: 60,
      order: 50,
      usage: '/fm status feature.id',
      description: 'Show feature status for the current scope.'
    }
  }, async ({ command, message, scopeId }) => {
    const featureId = command.args[0];
    if (!featureId) {
      return { handled: true, text: 'Usage: /fm status feature.id' };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    return { handled: true, text: await features.status(featureId, effectiveScopeId) };
  });

  router.register('fm', 'test', {
    ...admin,
    help: {
      family: 'Features',
      familyOrder: 60,
      order: 60,
      usage: '/fm test feature.id',
      description: 'Dry-run feature manifest checks.'
    }
  }, async ({ command }) => {
    const featureId = command.args[0];
    return { handled: true, text: featureId ? features.explain(featureId) : 'Usage: /fm test feature.id' };
  });

  router.register('fm', 'explain', {
    ...admin,
    help: {
      family: 'Features',
      familyOrder: 60,
      order: 70,
      usage: '/fm explain feature.id',
      description: 'Explain a feature manifest and configuration.'
    }
  }, async ({ command }) => {
    const featureId = command.args[0];
    return { handled: true, text: featureId ? features.explain(featureId) : 'Usage: /fm explain feature.id' };
  });
}
