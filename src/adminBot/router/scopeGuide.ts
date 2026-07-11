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
}

export async function buildScopeNewcomerGuideMessages(input: ScopeNewcomerGuideInput): Promise<string[]> {
  const visibleCommands: RegisteredCommand[] = [];
  const maxEntries = input.maxEntries ?? Number.MAX_SAFE_INTEGER;
  if (maxEntries <= 0) {
    return [];
  }

  for (const command of input.commands) {
    if (!isCommandVisibleInHelp(command, NEWCOMER_AUDIENCE)) {
      continue;
    }
    if (!canInvokeFromManagedGroup(command)) {
      continue;
    }
    if (!(await commandAvailableInScope(command, input))) {
      continue;
    }
    visibleCommands.push(command);
  }

  const limitedCommands = visibleCommands.sort(compareHelpCommands).slice(0, maxEntries);
  return limitedCommands.length > 0
    ? buildHelpMessages(limitedCommands, NEWCOMER_AUDIENCE, input.t)
    : [];
}

function canInvokeFromManagedGroup(command: RegisteredCommand): boolean {
  return command.metadata.invocation !== 'private_only' &&
    (command.metadata.plane === 'group_operation' || command.metadata.plane === 'system');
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
    const decision = await safePermission(() => input.explainPermission!({
      actorWid: input.actorWid,
      action: command.metadata.permission!,
      scopeId: input.scopeId,
      ...(command.metadata.pluginId ? { pluginId: command.metadata.pluginId } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {}),
      ...(command.metadata.requiresCurrentManagedGroupMembership !== undefined
        ? { requiresCurrentManagedGroupMembership: command.metadata.requiresCurrentManagedGroupMembership }
        : {})
    }));
    if (!decision.allowed) {
      return false;
    }
  }

  return botCapabilitiesSatisfy(command.metadata.requiredBotCapabilities ?? [], input.botCapabilities, input.groupWid);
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

async function safePermission(read: () => Promise<PluginPermissionExplanation>): Promise<PluginPermissionExplanation> {
  try {
    return await read();
  } catch {
    return { allowed: false, reasons: [] };
  }
}
