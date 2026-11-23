import type { TranslateFn } from '../../platform/i18n';
import type { CurrentManagedGroupMembershipMode } from '../../platform/governance/authz/accessPlanes';
import type {
  PluginGroupCapabilities,
  PluginPermissionExplanation,
  PluginRuntimeCatalog
} from '../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { RegisteredCommand } from './commandRouter';
import { buildHelpMessages, compareHelpCommands, isCommandVisibleInHelp, type HelpAudience } from './help';
import { buildHelpCatalog, helpCatalogCommands } from './helpCatalog';

const NEWCOMER_AUDIENCE: HelpAudience = {
  knownType: 'bot_group',
  accessPlanes: ['group_member'],
  principals: []
};

export type NewcomerGuideExposureMode = 'available' | 'selected' | 'all-except';

export interface NewcomerGuideExposureFilter {
  exposureMode?: NewcomerGuideExposureMode | undefined;
  includeCommands?: readonly string[] | undefined;
  excludeCommands?: readonly string[] | undefined;
  includeFamilies?: readonly string[] | undefined;
  excludeFamilies?: readonly string[] | undefined;
  includeDangerous?: boolean | undefined;
}

export interface ScopeNewcomerGuideInput {
  result?: 'topicIds' | undefined;
  commands: RegisteredCommand[];
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  actorIdentityId: string;
  t: TranslateFn;
  catalog?: PluginRuntimeCatalog | undefined;
  botCapabilities?: PluginGroupCapabilities | undefined;
  explainPermission?: ((input: {
    actorIdentityId: string;
    action: string;
    scopeId: string;
    pluginId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    requiresCurrentManagedGroupMembership?: boolean | undefined;
    currentManagedGroupMembershipMode?: CurrentManagedGroupMembershipMode | undefined;
    allowCurrentManagedGroupMember?: boolean | undefined;
  }) => Promise<PluginPermissionExplanation>) | undefined;
  hasCurrentManagedGroupMembership?: ((input: {
    actorIdentityId: string;
    scopeId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    mode?: CurrentManagedGroupMembershipMode | undefined;
  }) => Promise<boolean>) | undefined;
  maxEntries?: number | undefined;
  exposure?: NewcomerGuideExposureFilter | undefined;
}

export async function buildScopeNewcomerGuideMessages(input: ScopeNewcomerGuideInput): Promise<string[]> {
  const maxEntries = input.maxEntries ?? Number.MAX_SAFE_INTEGER;
  if (maxEntries <= 0) {
    return [];
  }

  const catalog = await buildHelpCatalog({
    commands: input.commands,
    manifests: input.catalog?.listManifests() ?? [],
    t: input.t,
    availability: {
      surface: 'group',
      knownType: 'bot_group',
      accessPlanes: ['group_member'],
      principals: [],
      actorIdentityId: input.actorIdentityId,
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {}),
      ...(input.catalog ? { catalog: input.catalog } : {}),
      ...(input.botCapabilities ? { botCapabilities: input.botCapabilities } : {}),
      ...(input.explainPermission ? { explainPermission: input.explainPermission } : {}),
      hasCurrentManagedGroupMembership: input.hasCurrentManagedGroupMembership ?? (async () => true)
    }
  });
  const visibleCommands = helpCatalogCommands(catalog).filter((command) =>
    isCommandEligibleForNewcomerGuide(command) && includedByExposureFilter(command, input.exposure)
  );

  if (input.result === 'topicIds') {
    return [...new Set(visibleCommands.map(command => {
      const help = command.metadata.help;
      return help?.featureId && help.topicId ? help.featureId + '/' + help.topicId : registeredCommandName(command);
    }))].sort();
  }
  const limitedCommands = visibleCommands.sort(compareHelpCommands).slice(0, maxEntries);
  return limitedCommands.length > 0
    ? buildHelpMessages(limitedCommands, NEWCOMER_AUDIENCE, input.t)
    : [];
}

export function registeredCommandName(command: RegisteredCommand): string {
  return command.subcommand === '*' ? `/${command.namespace}` : `/${command.namespace} ${command.subcommand}`;
}

export function isCommandEligibleForNewcomerGuide(command: RegisteredCommand): boolean {
  if (!isCommandVisibleInHelp(command, NEWCOMER_AUDIENCE)) {
    return false;
  }
  return canInvokeFromManagedGroup(command);
}

function canInvokeFromManagedGroup(command: RegisteredCommand): boolean {
  return command.metadata.invocation !== 'private_only' &&
    (command.metadata.plane === 'group_operation' || command.metadata.plane === 'system');
}

function includedByExposureFilter(
  command: RegisteredCommand,
  filter: NewcomerGuideExposureFilter | undefined
): boolean {
  if (command.metadata.dangerous && filter?.includeDangerous !== true) {
    return false;
  }

  const mode = filter?.exposureMode ?? 'available';
  if (mode === 'available') {
    return true;
  }

  const commandNames = commandFilterSet(filter?.includeCommands);
  const excludedCommandNames = commandFilterSet(filter?.excludeCommands);
  const families = filterSet(filter?.includeFamilies);
  const excludedFamilies = filterSet(filter?.excludeFamilies);
  const commandName = normalizeCommandFilterValue(registeredCommandName(command));
  const familyKey = normalizeFilterValue(command.metadata.help?.familyKey);

  if (mode === 'selected') {
    return commandNames.has(commandName) || (familyKey !== undefined && families.has(familyKey));
  }

  return !excludedCommandNames.has(commandName) && (familyKey === undefined || !excludedFamilies.has(familyKey));
}

function commandFilterSet(values: readonly string[] | undefined): Set<string> {
  return new Set((values ?? []).map(normalizeCommandFilterValue).filter(Boolean));
}

function filterSet(values: readonly string[] | undefined): Set<string> {
  return new Set((values ?? []).map(normalizeFilterValue).filter((value): value is string => value !== undefined));
}

function normalizeCommandFilterValue(value: string): string {
  const normalized = value.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!normalized) {
    return '';
  }
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

function normalizeFilterValue(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized.toLowerCase() : undefined;
}
