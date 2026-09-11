import { randomUUID } from 'node:crypto';
import type { CommandMetadata, CommandTargetSpec } from '../../adminBot/router/commandMetadata';
import type { CommandContext } from '../../adminBot/router/commandRouter';
import type { PluginManifest } from '../../platform/pluginRuntime/manifest';
import type { PluginDataStore } from '../../platform/pluginRuntime/manager/pluginDataStore';
import type { PluginCommandContext } from '../../platform/pluginRuntime/types';
import type { PluginEphemeralStore } from '../../platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginDatabaseRegistry } from '../../platform/pluginRuntime/runtime/pluginDatabase';
import type { PluginMediaStore } from '../../platform/pluginRuntime/runtime/pluginMediaStore';

export interface OfficialPluginCommandRuntime {
  pluginId: string;
  manifest: PluginManifest;
  config: PluginCommandContext['config'];
  dataStore: PluginDataStore;
  ephemeralStore: PluginEphemeralStore;
  databases?: PluginDatabaseRegistry | undefined;
  mediaStore?: PluginMediaStore | undefined;
  services?: PluginCommandContext['services'] | undefined;
  configFor(scopeId: string, actorIdentityId?: string | undefined): Promise<Record<string, unknown>>;
  setConfig(scopeId: string, config: Record<string, unknown>): Promise<void>;
  configureIdentity?: NonNullable<PluginCommandContext['configureIdentity']> | undefined;
  unsetIdentityConfig?: NonNullable<PluginCommandContext['unsetIdentityConfig']> | undefined;
  communityGroupWidForScope?: NonNullable<PluginCommandContext['communityGroupWidForScope']> | undefined;
  ensureChatArchivePolicyForScope?: NonNullable<PluginCommandContext['ensureChatArchivePolicyForScope']> | undefined;
  sendAssistantStatusText?: NonNullable<PluginCommandContext['sendAssistantStatusText']> | undefined;
  enqueuePluginJob: NonNullable<PluginCommandContext['enqueuePluginJob']>;
}

export function requireOfficialCommandRuntime(context: Omit<PluginCommandContext, 'router' | 'permissions'>): OfficialPluginCommandRuntime {
  if (
    !context.pluginId ||
    !context.manifest ||
    !context.dataStore ||
    !context.ephemeralStore ||
    !context.configFor ||
    !context.setConfig ||
    !context.enqueuePluginJob
  ) {
    throw new Error('Official plugin commands require plugin runtime command context.');
  }
  return {
    pluginId: context.pluginId,
    manifest: context.manifest,
    config: context.config,
    dataStore: context.dataStore,
    ephemeralStore: context.ephemeralStore,
    ...(context.databases ? { databases: context.databases } : {}),
    ...(context.mediaStore ? { mediaStore: context.mediaStore } : {}),
    ...(context.services ? { services: context.services } : {}),
    configFor: context.configFor,
    setConfig: context.setConfig,
    ...(context.configureIdentity ? { configureIdentity: context.configureIdentity } : {}),
    ...(context.unsetIdentityConfig ? { unsetIdentityConfig: context.unsetIdentityConfig } : {}),
    ...(context.communityGroupWidForScope ? { communityGroupWidForScope: context.communityGroupWidForScope } : {}),
    ...(context.ensureChatArchivePolicyForScope ? { ensureChatArchivePolicyForScope: context.ensureChatArchivePolicyForScope } : {}),
    ...(context.sendAssistantStatusText ? { sendAssistantStatusText: context.sendAssistantStatusText } : {}),
    enqueuePluginJob: context.enqueuePluginJob
  };
}

export function groupPluginCommand(pluginId: string, input: {
  permission?: string | undefined;
  auditAction?: string | undefined;
  mutation?: CommandMetadata['mutation'] | undefined;
  dangerous?: boolean | undefined;
  help?: CommandMetadata['help'] | undefined;
  assistant?: CommandMetadata['assistant'] | undefined;
  targets?: readonly CommandTargetSpec[] | undefined;
} = {}): CommandMetadata {
  const namespace = pluginId;
  const mutation = input.mutation ?? 'durable';
  return {
    plane: 'group_operation',
    interaction: 'group_same_chat',
    pluginId,
    permission: input.permission ?? 'plugin.configure',
    requiresManagedGroup: true,
    targets: [
      { kind: 'scope', flag: ['scope', 'scope-id'], fallback: 'current_scope' },
      ...(input.targets ?? [])
    ],
    mutation,
    ...(input.auditAction ? { auditAction: input.auditAction } : {}),
    ...(input.dangerous !== undefined ? { dangerous: input.dangerous } : {}),
    assistant: input.assistant ?? {
      intentTags: assistantTagsFromUsage(input.help?.usage),
      executable: true,
      requiresConfirmation: mutation !== 'none' || Boolean(input.dangerous)
    },
    help: input.help ?? {
      familyKey: `${namespace}.help.family`,
      descriptionKey: `${namespace}.help.command`
    }
  };
}

function assistantTagsFromUsage(usage: string | undefined): string[] {
  return usage
    ? usage.replace(/^\//, '').split(/\s+/).filter(Boolean).slice(0, 3)
    : [];
}

export function requireScopeId(context: CommandContext): string {
  const scopeId = context.targets?.scope?.id ?? context.scopeId;
  if (!scopeId) {
    throw new Error('This plugin command requires a managed group scope.');
  }
  return scopeId;
}

export function parseBoolean(input: string | undefined): boolean | undefined {
  if (!input) {
    return undefined;
  }
  const normalized = input.toLowerCase();
  if (['on', 'true', 'yes', '1', 'enabled'].includes(normalized)) {
    return true;
  }
  if (['off', 'false', 'no', '0', 'disabled'].includes(normalized)) {
    return false;
  }
  return undefined;
}

export function parsePositiveInteger(input: string | undefined): number | undefined {
  if (!input) {
    return undefined;
  }
  const value = Number(input);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function parseUserReference(context: CommandContext): { userWid?: string | undefined; consumedArgs: number } {
  const mention = context.command.mentions[0];
  if (mention) {
    return { userWid: mention, consumedArgs: 1 };
  }
  const firstArg = context.command.args[0];
  if (!firstArg) {
    return { consumedArgs: 0 };
  }
  return { userWid: firstArg, consumedArgs: 1 };
}

export function normalizeDomain(input: string): string {
  return input.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0] ?? '';
}

export function domainMatches(hostname: string, domain: string): boolean {
  const normalizedHost = normalizeDomain(hostname);
  const normalizedDomain = normalizeDomain(domain);
  return normalizedHost === normalizedDomain || normalizedHost.endsWith(`.${normalizedDomain}`);
}

export function isoDate(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function daysAgo(days: number, from = new Date()): Date {
  return new Date(from.getTime() - days * 86_400_000);
}

export function addSeconds(date: Date, seconds: number): Date {
  return new Date(date.getTime() + seconds * 1000);
}

export function makeId(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

export function commandText(context: CommandContext, startArg = 0): string {
  return context.command.args.slice(startArg).join(' ').trim();
}
