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

  router.register('fm', 'list', admin, async () => ({
    handled: true,
    text: features.listManifests().map((manifest) => `${manifest.featureId}: ${manifest.description}`).join('\n')
  }));

  router.register('fm', 'enable', { ...admin, permission: 'feature.enable', dangerous: true }, async ({ command, message, scopeId }) => {
    const featureId = command.args[0];
    if (!featureId) {
      return { handled: true, text: 'Usage: /fm enable feature.id' };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    await features.setEnabled(featureId, effectiveScopeId, true);
    return { handled: true, text: `Enabled ${featureId} in scope ${effectiveScopeId}.` };
  });

  router.register('fm', 'disable', { ...admin, permission: 'feature.enable', dangerous: true }, async ({ command, message, scopeId }) => {
    const featureId = command.args[0];
    if (!featureId) {
      return { handled: true, text: 'Usage: /fm disable feature.id' };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    await features.setEnabled(featureId, effectiveScopeId, false);
    return { handled: true, text: `Disabled ${featureId} in scope ${effectiveScopeId}.` };
  });

  router.register('fm', 'config', { ...admin, permission: 'feature.configure' }, async ({ command, message, scopeId }) => {
    const featureId = command.args[0];
    if (!featureId) {
      return { handled: true, text: 'Usage: /fm config feature.id key=value ...' };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    await features.configure(featureId, effectiveScopeId, parseKeyValueArgs(command.args.slice(1)));
    return { handled: true, text: `Configured ${featureId} in scope ${effectiveScopeId}.` };
  });

  router.register('fm', 'status', admin, async ({ command, message, scopeId }) => {
    const featureId = command.args[0];
    if (!featureId) {
      return { handled: true, text: 'Usage: /fm status feature.id' };
    }
    const effectiveScopeId = scopeId ?? (await permissions.ensureGlobalScope(message.senderWid));
    return { handled: true, text: await features.status(featureId, effectiveScopeId) };
  });

  router.register('fm', 'test', admin, async ({ command }) => {
    const featureId = command.args[0];
    return { handled: true, text: featureId ? features.explain(featureId) : 'Usage: /fm test feature.id' };
  });

  router.register('fm', 'explain', admin, async ({ command }) => {
    const featureId = command.args[0];
    return { handled: true, text: featureId ? features.explain(featureId) : 'Usage: /fm explain feature.id' };
  });
}
