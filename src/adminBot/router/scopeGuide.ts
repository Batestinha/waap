import type { TranslateFn } from '../../platform/i18n';
import type {
  PluginGroupCapabilities,
  PluginPermissionExplanation,
  PluginRuntimeCatalog
} from '../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { RegisteredCommand } from './commandRouter';
import { buildHelpMessages, compareHelpCommands, isCommandVisibleInHelp, type HelpAudience } from './help';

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
  commands: RegisteredCommand[];
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  actorWid: string;
  t: TranslateFn;
  catalog?: PluginRuntimeCatalog | undefined;
  botCapabilities?: PluginGroupCapabilities | undefined;
  explainPermission?: ((input: {
    actorWid: string;
    action: string;
    scopeId: string;
    pluginId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    requiresCurrentManagedGroupMembership?: boolean | undefined;
    allowCurrentManagedGroupMember?: boolean | undefined;
  }) => Promise<PluginPermissionExplanation>) | undefined;
  maxEntries?: number | undefined;
  exposure?: NewcomerGuideExposureFilter | undefined;
}

export async function buildScopeNewcomerGuideMessages(input: ScopeNewcomerGuideInput): Promise<string[]> {
  const visibleCommands: RegisteredCommand[] = [];
  const maxEntries = input.maxEntries ?? Number.MAX_SAFE_INTEGER;
  if (maxEntries <= 0) {
    return [];
  }

  for (const command of input.commands) {
    if (!isCommandEligibleForNewcomerGuide(command)) {
      continue;
    }
    if (!(await commandAvailableInScope(command, input))) {
      continue;
    }
    if (!includedByExposureFilter(command, input.exposure)) {
      continue;
    }
    visibleCommands.push(command);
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

async function commandAvailableInScope(
  command: RegisteredCommand,
  input: ScopeNewcomerGuideInput
): Promise<boolean> {
  if (command.metadata.pluginId) {
    if (!input.catalog) {
      return false;
    }
    const enabled = await safeBoolean(() => input.catalog!.enabledFor(command.metadata.pluginId!, input.scopeId));
    if (!enabled) {
      return false;
    }
  }

  if (command.metadata.permission) {
    if (!input.explainPermission) {
      return false;
    }
    const allowCurrentManagedGroupMember = await commandAllowsCurrentManagedGroupMember(command, input);
    const decision = await safePermission(() => input.explainPermission!({
      actorWid: input.actorWid,
      action: command.metadata.permission!,
      scopeId: input.scopeId,
      ...(command.metadata.pluginId ? { pluginId: command.metadata.pluginId } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {}),
      ...(command.metadata.requiresCurrentManagedGroupMembership !== undefined
        ? { requiresCurrentManagedGroupMembership: command.metadata.requiresCurrentManagedGroupMembership }
        : {}),
      ...(allowCurrentManagedGroupMember
        ? { allowCurrentManagedGroupMember: true }
        : {})
    }));
    if (!decision.allowed) {
      return false;
    }
  }

  return botCapabilitiesSatisfy(command.metadata.requiredBotCapabilities ?? [], input.botCapabilities, input.groupWid);
}

async function commandAllowsCurrentManagedGroupMember(
  command: RegisteredCommand,
  input: ScopeNewcomerGuideInput
): Promise<boolean> {
  if (command.metadata.allowCurrentManagedGroupMember === true) {
    return true;
  }
  if (!command.metadata.pluginId || !command.metadata.allowCurrentManagedGroupMemberConfigPath || !input.catalog) {
    return false;
  }
  const config = await safeConfig(() =>
    input.catalog!.configFor(command.metadata.pluginId!, input.scopeId, input.actorWid)
  );
  return nestedConfigBoolean(config, command.metadata.allowCurrentManagedGroupMemberConfigPath) === true;
}

function botCapabilitiesSatisfy(
  required: readonly string[],
  capabilities: PluginGroupCapabilities | undefined,
  groupWid: string | undefined
): boolean {
  if (required.length === 0 || !groupWid) {
    return true;
  }
  if (!capabilities) {
    return false;
  }
  return required.every((capability) => capabilityIsAvailable(capability, capabilities));
}

function capabilityIsAvailable(capability: string, capabilities: PluginGroupCapabilities): boolean {
  switch (capability) {
    case 'botIsMember':
      return capabilities.botIsMember;
    case 'botIsAdmin':
      return capabilities.botIsAdmin;
    case 'canSend':
      return capabilities.canSend;
    case 'canChangeInfo':
      return capabilities.canChangeInfo;
    case 'canAddMembers':
      return capabilities.canAddMembers;
    case 'canRemoveMembers':
      return capabilities.canRemoveMembers;
    case 'canPromoteDemote':
      return capabilities.canPromoteDemote;
    case 'canDeleteMessages':
      return capabilities.canDeleteMessages;
    case 'canApproveMembers':
      return capabilities.canApproveMembers;
    case 'canManageInvite':
      return capabilities.canManageInvite;
    case 'canSetSubject':
      return capabilities.canSetSubject;
    case 'canSetDescription':
      return capabilities.canSetDescription;
    default:
      return false;
  }
}

async function safeBoolean(read: () => Promise<boolean>): Promise<boolean> {
  try {
    return await read();
  } catch {
    return false;
  }
}

async function safeConfig(read: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  try {
    return await read();
  } catch {
    return {};
  }
}

async function safePermission(read: () => Promise<PluginPermissionExplanation>): Promise<PluginPermissionExplanation> {
  try {
    return await read();
  } catch {
    return { allowed: false, reasons: [] };
  }
}

function nestedConfigBoolean(config: Record<string, unknown>, path: string): boolean | undefined {
  let current: unknown = config;
  for (const segment of path.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return typeof current === 'boolean' ? current : undefined;
}
