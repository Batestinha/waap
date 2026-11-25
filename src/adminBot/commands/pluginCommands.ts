import type { CommandContext, CommandRouter } from '../router/commandRouter';
import type { CommandTargetSpec } from '../router/commandMetadata';
import type {
  PluginConfigMutationResult,
  PluginLifecycleSummary,
  PluginManager,
  PluginRemoveResult,
  PluginRemovalAbandonResult,
  PluginTrustResult,
  PluginVerifyResult
} from '../../platform/pluginRuntime/manager/pluginManager';
import type { PermissionManager } from '../../platform/governance/permissions/permissionManager';
import { validatePluginManifest } from '../../platform/pluginRuntime/manifest';
import type { TranslateFn } from '../../platform/i18n';
import { requireStableIdentityAddress } from '../../platform/identity/messageActor';
import type { MessageActor } from '../../platform/identity/messageActor';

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

function pluginCommandActorIdentityId(actor: MessageActor | undefined): string {
  if (!actor) {
    throw new Error('Plugin lifecycle mutation requires an authoritative message actor.');
  }
  return requireStableIdentityAddress(actor).identityId;
}

const PLUGIN_TARGET: CommandTargetSpec = { kind: 'plugin', position: 0 };
const SCOPE_FLAG_TARGET: CommandTargetSpec = {
  kind: 'scope',
  flag: ['scope', 'scope-id'],
  fallback: 'current_scope'
};
const SCOPE_AT_POSITION_0: CommandTargetSpec = { ...SCOPE_FLAG_TARGET, position: 0 };
const SCOPE_AT_POSITION_1: CommandTargetSpec = { ...SCOPE_FLAG_TARGET, position: 1 };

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
      usage: '/plugin list [scopeId|--scope scopeId]',
      descriptionKey: 'core.help.description.pluginList'
    },
    targets: [SCOPE_AT_POSITION_0]
  }, async (context) => ({
    handled: true,
    text: await formatPluginList(plugins, context.t, context.targets?.scope?.id ?? context.scopeId)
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
  }, async ({ command, actor, t }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageInstall'), messageSlot: { key: 'core.plugin.usageInstall' } };
    }
    return { handled: true, text: formatLifecycleSummary(await plugins.install(pluginId, command.args[1], pluginCommandActorIdentityId(actor)), t, 'installed') };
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
  }, async ({ command, actor, t }) => {
    const sourceKind = command.args[0];
    const sourceUri = command.args[1];
    if (!sourceKind || !sourceUri) {
      return { handled: true, text: t('core.plugin.usageInstallSource'), messageSlot: { key: 'core.plugin.usageInstallSource' } };
    }
    const trustLevel = parseTrustLevel(command.args[2]);
    if (command.args[2] && !trustLevel) {
      return { handled: true, text: t('core.plugin.usageTrustLevel'), messageSlot: { key: 'core.plugin.usageTrustLevel' } };
    }
    return {
      handled: true,
      text: formatLifecycleSummary(await plugins.installSource(sourceKind, sourceUri, trustLevel, pluginCommandActorIdentityId(actor)), t, 'installed')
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
  }, async ({ command, actor, t }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageUpdate'), messageSlot: { key: 'core.plugin.usageUpdate' } };
    }
    return { handled: true, text: formatLifecycleSummary(await plugins.update(pluginId, command.args[1], pluginCommandActorIdentityId(actor)), t, 'updated') };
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
      usage: '/plugin remove plugin.id [force] [purge-data]',
      descriptionKey: 'core.help.description.pluginRemove'
    }
  }, async ({ command, actor, t }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageRemove'), messageSlot: { key: 'core.plugin.usageRemove' } };
    }
    const flags = new Set(command.args.slice(1).map((arg) => arg.toLowerCase()));
    const force = flags.has('force');
    const purgeData = flags.has('purge-data') || flags.has('--purge-data');
    return { handled: true, text: formatRemoveResult(await plugins.remove(pluginId, {
      force,
      purgeData,
      actorIdentityId: pluginCommandActorIdentityId(actor)
    }), t) };
  });

  router.register('plugin', 'removal-abandon', {
    ...admin,
    permission: 'plugin.remove',
    auditAction: 'plugin.removal.consumer_abandoned',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 33,
      usage: '/plugin removal-abandon plugin.id consumerKey processInstanceId CONFIRM',
      descriptionKey: 'core.help.description.pluginRemovalAbandon'
    }
  }, async ({ command, actor, t }) => {
    const [pluginId, consumerKey, processInstanceId, confirmation] = command.args;
    if (!pluginId || !consumerKey || !processInstanceId || command.args.length > 4) {
      return { handled: true, text: t('core.plugin.usageRemovalAbandon'), messageSlot: { key: 'core.plugin.usageRemovalAbandon' } };
    }
    if (confirmation !== 'CONFIRM') {
      return {
        handled: true,
        text: t('core.plugin.removalAbandonPreview', { pluginId, consumerKey, processInstanceId }), messageSlot: { key: 'core.plugin.removalAbandonPreview' }
      };
    }
    return {
      handled: true,
      text: formatRemovalAbandonResult(await plugins.abandonRemovalConsumers(pluginId, {
        consumers: [{ consumerKey, processInstanceId }],
        actorIdentityId: pluginCommandActorIdentityId(actor)
      }), t)
    };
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
      usage: '/plugin enable plugin.id [scopeId|--scope scopeId]',
      descriptionKey: 'core.help.description.pluginEnable'
    },
    targets: [PLUGIN_TARGET, SCOPE_AT_POSITION_1]
  }, async (context) => {
    const { t } = context;
    const pluginId = pluginTargetId(context);
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageEnable'), messageSlot: { key: 'core.plugin.usageEnable' } };
    }
    const effectiveScopeId = await effectivePluginScopeId(context, permissions);
    await plugins.setEnabled(pluginId, effectiveScopeId, true);
    return { handled: true, text: t('core.plugin.enabled', { pluginId, scopeId: effectiveScopeId }), messageSlot: { key: 'core.plugin.enabled' } };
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
      usage: '/plugin disable plugin.id [scopeId|--scope scopeId]',
      descriptionKey: 'core.help.description.pluginDisable'
    },
    targets: [PLUGIN_TARGET, SCOPE_AT_POSITION_1]
  }, async (context) => {
    const { t } = context;
    const pluginId = pluginTargetId(context);
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageDisable'), messageSlot: { key: 'core.plugin.usageDisable' } };
    }
    const effectiveScopeId = await effectivePluginScopeId(context, permissions);
    await plugins.setEnabled(pluginId, effectiveScopeId, false);
    return { handled: true, text: t('core.plugin.disabled', { pluginId, scopeId: effectiveScopeId }), messageSlot: { key: 'core.plugin.disabled' } };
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
      usage: '/plugin config plugin.id [--scope scopeId] key=value ...',
      descriptionKey: 'core.help.description.pluginConfig'
    },
    targets: [PLUGIN_TARGET, SCOPE_FLAG_TARGET]
  }, async (context) => {
    const { t } = context;
    const pluginId = pluginTargetId(context);
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageConfig'), messageSlot: { key: 'core.plugin.usageConfig' } };
    }
    const configPatch = parseKeyValueArgs(pluginRestArgs(context));
    if (Object.keys(configPatch).length === 0) {
      return { handled: true, text: t('core.plugin.usageConfig'), messageSlot: { key: 'core.plugin.usageConfig' } };
    }
    const effectiveScopeId = await effectivePluginScopeId(context, permissions);
    await plugins.configure(pluginId, effectiveScopeId, configPatch);
    return { handled: true, text: t('core.plugin.configured', { pluginId, scopeId: effectiveScopeId }), messageSlot: { key: 'core.plugin.configured' } };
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
      usage: '/plugin config-unset plugin.id [--scope scopeId] key',
      descriptionKey: 'core.help.description.pluginConfigUnset'
    },
    targets: [PLUGIN_TARGET, SCOPE_FLAG_TARGET]
  }, async (context) => {
    const { actor, t } = context;
    const pluginId = pluginTargetId(context);
    const key = pluginRestArgs(context)[0];
    if (!pluginId || !key) {
      return { handled: true, text: t('core.plugin.usageConfigUnset'), messageSlot: { key: 'core.plugin.usageConfigUnset' } };
    }
    const effectiveScopeId = await effectivePluginScopeId(context, permissions);
    if (!actor) {
      throw new Error('Plugin config mutation requires an authoritative message actor.');
    }
    const result = await plugins.unsetConfig(
      pluginId,
      effectiveScopeId,
      key,
      requireStableIdentityAddress(actor).identityId
    );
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
      usage: '/plugin config-reset plugin.id [scopeId|--scope scopeId]',
      descriptionKey: 'core.help.description.pluginConfigReset'
    },
    targets: [PLUGIN_TARGET, SCOPE_AT_POSITION_1]
  }, async (context) => {
    const { actor, t } = context;
    const pluginId = pluginTargetId(context);
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageConfigReset'), messageSlot: { key: 'core.plugin.usageConfigReset' } };
    }
    const effectiveScopeId = await effectivePluginScopeId(context, permissions);
    if (!actor) {
      throw new Error('Plugin config mutation requires an authoritative message actor.');
    }
    const result = await plugins.resetConfig(pluginId, effectiveScopeId, requireStableIdentityAddress(actor).identityId);
    return { handled: true, text: formatPluginConfigMutation(result, t) };
  });

  router.register('plugin', 'status', {
    ...admin,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 50,
      usage: '/plugin status plugin.id [scopeId|--scope scopeId]',
      descriptionKey: 'core.help.description.pluginStatus'
    },
    targets: [PLUGIN_TARGET, SCOPE_AT_POSITION_1]
  }, async (context) => {
    const { t } = context;
    const pluginId = pluginTargetId(context);
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageStatus'), messageSlot: { key: 'core.plugin.usageStatus' } };
    }
    const effectiveScopeId = await effectivePluginScopeId(context, permissions);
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
  }, async ({ command, actor, t }) => {
    const pluginId = command.args[0];
    if (!pluginId) {
      return { handled: true, text: t('core.plugin.usageVerify'), messageSlot: { key: 'core.plugin.usageVerify' } };
    }
    return { handled: true, text: formatVerifyResult(await plugins.verify(pluginId, pluginCommandActorIdentityId(actor)), t) };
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
  }, async ({ command, actor, t }) => {
    const pluginId = command.args[0];
    const trustLevel = parseTrustLevel(command.args[1]);
    if (!pluginId || !trustLevel) {
      return { handled: true, text: t('core.plugin.usageTrust'), messageSlot: { key: 'core.plugin.usageTrust' } };
    }
    return { handled: true, text: formatTrustResult(await plugins.trust(pluginId, trustLevel, pluginCommandActorIdentityId(actor)), t) };
  });

  router.register('plugin', 'reload', {
    ...admin,
    permission: 'plugin.update',
    auditAction: 'plugin.reload.requested',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.plugins',
      familyOrder: 60,
      order: 57,
      usage: '/plugin reload [plugin.id|all]',
      descriptionKey: 'core.help.description.pluginReload'
    }
  }, async ({ command, actor, t }) => {
    const target = command.args[0];
    const result = await plugins.reload(
      !target || target === 'all' ? undefined : target,
      pluginCommandActorIdentityId(actor)
    );
    return {
      handled: true,
      text: t('core.plugin.reloadRequested', {
        desiredRevision: String(result.runtimeActivation.desiredRevision),
        pluginIds: result.pluginIds.join(', ') || 'none'
      }), messageSlot: { key: 'core.plugin.reloadRequested' }
    };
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
      return { handled: true, text: t('core.plugin.usageTest'), messageSlot: { key: 'core.plugin.usageTest' } };
    }
    const manifest = plugins.listManifests().find((candidate) => candidate.pluginId === pluginId);
    if (!manifest) {
      return { handled: true, text: t('core.plugin.unknown', { pluginId }), messageSlot: { key: 'core.plugin.unknown' } };
    }
    try {
      validatePluginManifest(manifest);
      manifest.configSchema.parse({});
      return { handled: true, text: t('core.plugin.testPassed', { pluginId, version: manifest.version }), messageSlot: { key: 'core.plugin.testPassed' } };
    } catch (error) {
      return {
        handled: true,
        text: t('core.plugin.testFailed', {
          pluginId,
          reason: error instanceof Error ? error.message : String(error)
        }), messageSlot: { key: 'core.plugin.testFailed' }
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

function pluginTargetId(context: CommandContext): string | undefined {
  return context.targets?.plugin?.id ?? context.command.args[0];
}

function pluginRestArgs(context: CommandContext): string[] {
  if (context.targets?.plugin || context.targets?.scope) {
    return context.remainingArgs ?? [];
  }
  return stripScopeFlagArgs(context.command.args.slice(1));
}

async function effectivePluginScopeId(context: CommandContext, permissions: PermissionManager): Promise<string> {
  return context.targets?.scope?.id
    ?? context.scopeId
    ?? await permissions.ensureGlobalScope(context.message.senderWid);
}

function stripScopeFlagArgs(args: string[]): string[] {
  const stripped: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === '--scope' || arg === '--scope-id') {
      index += 1;
      continue;
    }
    if (arg.startsWith('--scope=') || arg.startsWith('--scope-id=')) {
      continue;
    }
    stripped.push(arg);
  }
  return stripped;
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
  const message = t(action === 'installed' ? 'core.plugin.installed' : 'core.plugin.updated', {
    pluginId: result.pluginId,
    version: result.version,
    trustLevel: result.trustLevel,
    sourceKind: result.sourceKind
  });
  return appendRuntimeActivation(message, result, t);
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
    case 'removal-options-conflict':
      return t('core.plugin.removalOptionsConflict', {
        pluginId: result.pluginId,
        activePurgeData: String(result.activePurgeData),
        requestedPurgeData: String(result.requestedPurgeData)
      });
    case 'removing':
      return appendRuntimeActivation(t('core.plugin.removing', {
        pluginId: result.pluginId,
        pendingConsumers: String(result.pendingConsumers.length),
        pendingAccounts: String(result.pendingAccounts.length),
        consumerDetails: result.pendingConsumers
          .map((consumer) => `${consumer.consumerKey}/${consumer.expectedProcessInstanceId}`)
          .join(', ') || 'none',
        accountDetails: result.pendingAccounts
          .map((account) => account.whatsAppAccountId)
          .join(', ') || 'none'
      }), result, t);
    case 'removed':
      return appendRuntimeActivation(t('core.plugin.removed', {
        pluginId: result.pluginId,
        disabledPlugins: result.disabledPlugins.join(', ') || 'none',
        purgedDatabaseFiles: String(result.purgedDatabaseFiles),
        purgedDatabaseBytes: String(result.purgedDatabaseBytes)
      }), result, t);
  }
}

function formatRemovalAbandonResult(result: PluginRemovalAbandonResult, t: TranslateFn): string {
  switch (result.kind) {
    case 'not-removing':
      return t('core.plugin.notRemoving', { pluginId: result.pluginId });
    case 'updated':
      return t('core.plugin.removalAbandoned', {
        pluginId: result.pluginId,
        consumers: result.abandonedConsumers
          .map((consumer) => `${consumer.consumerKey}/${consumer.processInstanceId}`)
          .join(', ')
      });
  }
}

function formatVerifyResult(result: PluginVerifyResult, t: TranslateFn): string {
  switch (result.kind) {
    case 'not-installed':
      return t('core.plugin.notInstalled', { pluginId: result.pluginId });
    case 'verified':
      return appendRuntimeActivation(t('core.plugin.verified', {
        pluginId: result.pluginId,
        checksumSha256: result.checksumSha256,
        trustLevel: result.trustLevel
      }), result, t);
  }
}

function formatTrustResult(result: PluginTrustResult, t: TranslateFn): string {
  switch (result.kind) {
    case 'not-installed':
      return t('core.plugin.notInstalled', { pluginId: result.pluginId });
    case 'updated':
      return appendRuntimeActivation(t('core.plugin.trustUpdated', {
        pluginId: result.pluginId,
        trustLevel: result.trustLevel
      }), result, t);
  }
}

function appendRuntimeActivation(
  message: string,
  result: { runtimeActivation?: { desiredRevision: number } | undefined },
  t: TranslateFn
): string {
  if (!result.runtimeActivation) {
    return message;
  }
  return [
    message,
    t('core.plugin.runtimeActivationRequested', {
      desiredRevision: String(result.runtimeActivation.desiredRevision)
    })
  ].join('\n');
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
