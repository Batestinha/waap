import type { AccessPlane, CurrentManagedGroupMembershipMode } from '../../platform/governance/authz/accessPlanes';
import type { KnownAccountType } from '../../platform/governance/authz/knownAccounts';
import type { HelpAvailabilityMetadata } from '../../platform/pluginRuntime/manifest';
import type {
  PluginPermissionExplanation,
  PluginRuntimeCatalog
} from '../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { GroupCapabilities } from '../../platform/transport/transportTypes';
import type { CommandPrincipal, InvocationMode } from './commandMetadata';
import type { RegisteredCommand } from './commandRouter';

export interface HelpPermissionInput {
  actorIdentityId: string;
  action: string;
  scopeId: string;
  pluginId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  requiresCurrentManagedGroupMembership?: boolean | undefined;
  currentManagedGroupMembershipMode?: CurrentManagedGroupMembershipMode | undefined;
  allowCurrentManagedGroupMember?: boolean | undefined;
  permissionAllowedByDefault?: boolean | undefined;
}

export interface HelpAvailabilityContext {
  surface: 'private' | 'group';
  knownType?: KnownAccountType | undefined;
  accessPlanes: AccessPlane[];
  principals?: CommandPrincipal[] | undefined;
  actorIdentityId: string;
  scopeId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  catalog?: PluginRuntimeCatalog | undefined;
  botCapabilities?: GroupCapabilities | undefined;
  explainPermission?: ((input: HelpPermissionInput) => Promise<PluginPermissionExplanation>) | undefined;
  hasCurrentManagedGroupMembership?: ((input: {
    actorIdentityId: string;
    scopeId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    mode?: CurrentManagedGroupMembershipMode | undefined;
  }) => Promise<boolean>) | undefined;
}

export async function filterAvailableHelpCommands(
  commands: RegisteredCommand[],
  context: HelpAvailabilityContext
): Promise<RegisteredCommand[]> {
  const evaluator = new HelpAvailabilityEvaluator(context);
  const decisions = await Promise.all(commands.map(async (command) => ({
    command,
    available: await evaluator.commandAvailable(command)
  })));
  return decisions.filter((decision) => decision.available).map((decision) => decision.command);
}

export async function instructionTopicAvailable(
  availability: HelpAvailabilityMetadata | undefined,
  pluginId: string,
  context: HelpAvailabilityContext
): Promise<boolean> {
  return new HelpAvailabilityEvaluator(context).instructionTopicAvailable(availability, pluginId);
}

export function invocationAvailable(invocation: InvocationMode, surface: HelpAvailabilityContext['surface']): boolean {
  return invocation === 'either' ||
    (invocation === 'private_only' && surface === 'private') ||
    (invocation === 'group_only' && surface === 'group');
}

export function accessPlaneAvailable(
  required: AccessPlane | undefined,
  plane: RegisteredCommand['metadata']['plane'] | undefined,
  accessPlanes: readonly AccessPlane[]
): boolean {
  const hasBotAdmin = accessPlanes.includes('bot_admin');
  const hasGroupAdmin = accessPlanes.includes('group_admin');
  const hasGroupMember = hasGroupAdmin || accessPlanes.includes('group_member');
  switch (required) {
    case 'bot_admin':
      return hasBotAdmin;
    case 'group_admin':
      return hasGroupAdmin;
    case 'group_member':
      return hasGroupMember;
    case undefined:
      return plane === 'bot_admin' ? hasBotAdmin : plane === 'group_operation' ? hasGroupMember : true;
  }
}

export function requiredPrincipalAvailable(
  required: CommandPrincipal | readonly CommandPrincipal[] | undefined,
  accessPlanes: readonly AccessPlane[],
  principals: readonly CommandPrincipal[] = []
): boolean {
  if (!required) {
    return true;
  }
  const available = new Set(principals);
  if (accessPlanes.includes('bot_admin')) {
    available.add('bot_admin');
  }
  const choices = Array.isArray(required) ? required : [required];
  return choices.some((principal) => available.has(principal));
}

export function botCapabilitiesSatisfy(
  required: readonly string[],
  capabilities: GroupCapabilities | undefined
): boolean {
  return required.length === 0 || required.every((capability) => capabilityIsAvailable(capabilities, capability));
}

export function capabilityIsAvailable(capabilities: GroupCapabilities | undefined, capability: string): boolean {
  if (!capabilities) {
    return false;
  }
  return Boolean((capabilities as unknown as Record<string, unknown>)[capability]);
}

export function nestedConfigBoolean(config: Record<string, unknown>, path: string): boolean | undefined {
  let current: unknown = config;
  for (const segment of path.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return typeof current === 'boolean' ? current : undefined;
}

class HelpAvailabilityEvaluator {
  private readonly pluginEnabled = new Map<string, Promise<boolean>>();
  private readonly configs = new Map<string, Promise<Record<string, unknown>>>();

  constructor(private readonly context: HelpAvailabilityContext) {}

  async commandAvailable(command: RegisteredCommand): Promise<boolean> {
    const metadata = command.metadata;
    const help = metadata.help;
    if (!help || help.hidden || !invocationAvailable(metadata.invocation, this.context.surface)) {
      return false;
    }
    if (help.knownTypes && (!this.context.knownType || !help.knownTypes.includes(this.context.knownType))) {
      return false;
    }
    if (this.context.knownType === 'bot_contact' && !help.knownTypes?.includes('bot_contact')) {
      return false;
    }
    if (!requiredPrincipalAvailable(metadata.requiredPrincipal, this.context.accessPlanes, this.context.principals)) {
      return false;
    }
    if (!accessPlaneAvailable(metadata.requiredAccessPlane, metadata.plane, this.context.accessPlanes)) {
      return false;
    }

    const requiresManagedGroup = metadata.requiresManagedGroup ?? metadata.plane === 'group_operation';
    if (requiresManagedGroup && (
      !this.context.scopeId || (!this.context.groupId && !this.context.groupWid)
    )) {
      return false;
    }
    if (metadata.pluginId) {
      if (!this.context.scopeId || !(await this.isPluginEnabled(metadata.pluginId))) {
        return false;
      }
      if (
        help.requiredConfigBooleanPath
        && !(await this.configBooleanAvailable(metadata.pluginId, help.requiredConfigBooleanPath))
      ) {
        return false;
      }
    }

    const requiresMembership = metadata.requiresCurrentManagedGroupMembership ??
      Boolean(metadata.pluginId && requiresManagedGroup);
    if (requiresMembership && !(await this.hasCurrentMembership(metadata.currentManagedGroupMembershipMode))) {
      return false;
    }
    if (metadata.permission && !(await this.permissionAvailable({
      permission: metadata.permission,
      pluginId: metadata.pluginId,
      requiresMembership,
      membershipMode: metadata.currentManagedGroupMembershipMode,
      allowMember: metadata.allowCurrentManagedGroupMember,
      allowMemberConfigPath: metadata.allowCurrentManagedGroupMemberConfigPath,
      allowedByDefault: metadata.permissionDefault === 'allow'
    }))) {
      return false;
    }
    return botCapabilitiesSatisfy(metadata.requiredBotCapabilities ?? [], this.context.botCapabilities);
  }

  async instructionTopicAvailable(
    availability: HelpAvailabilityMetadata | undefined,
    pluginId: string
  ): Promise<boolean> {
    if (!this.context.scopeId || !(await this.isPluginEnabled(pluginId))) {
      return false;
    }
    if (!availability) {
      return true;
    }
    if (availability.invocation && !invocationAvailable(availability.invocation, this.context.surface)) {
      return false;
    }
    if (!requiredPrincipalAvailable(
      availability.requiredPrincipal,
      this.context.accessPlanes,
      this.context.principals
    )) {
      return false;
    }
    if (!accessPlaneAvailable(availability.requiredAccessPlane, undefined, this.context.accessPlanes)) {
      return false;
    }
    if (
      availability.requiresCurrentManagedGroupMembership &&
      !(await this.hasCurrentMembership(availability.currentManagedGroupMembershipMode))
    ) {
      return false;
    }
    if (availability.permission && !(await this.permissionAvailable({
      permission: availability.permission,
      pluginId,
      requiresMembership: Boolean(availability.requiresCurrentManagedGroupMembership),
      membershipMode: availability.currentManagedGroupMembershipMode,
      allowMember: availability.allowCurrentManagedGroupMember,
      allowMemberConfigPath: availability.allowCurrentManagedGroupMemberConfigPath
    }))) {
      return false;
    }
    if (
      availability.requiredConfigBooleanPath
      && !(await this.configBooleanAvailable(pluginId, availability.requiredConfigBooleanPath))
    ) {
      return false;
    }
    return botCapabilitiesSatisfy(availability.requiredBotCapabilities ?? [], this.context.botCapabilities);
  }

  private async configBooleanAvailable(pluginId: string, path: string): Promise<boolean> {
    return nestedConfigBoolean(await this.pluginConfig(pluginId), path) === true;
  }

  private async isPluginEnabled(pluginId: string): Promise<boolean> {
    if (!this.context.catalog || !this.context.scopeId) {
      return false;
    }
    const key = `${pluginId}:${this.context.scopeId}`;
    const existing = this.pluginEnabled.get(key);
    if (existing) {
      return existing;
    }
    const read = this.context.catalog.enabledFor(pluginId, this.context.scopeId).catch(() => false);
    this.pluginEnabled.set(key, read);
    return read;
  }

  private async hasCurrentMembership(mode?: CurrentManagedGroupMembershipMode | undefined): Promise<boolean> {
    if (!this.context.hasCurrentManagedGroupMembership || !this.context.actorIdentityId.trim()) {
      return false;
    }
    try {
      return await this.context.hasCurrentManagedGroupMembership({
        actorIdentityId: this.context.actorIdentityId,
        ...(this.context.scopeId ? { scopeId: this.context.scopeId } : {}),
        ...(this.context.groupId ? { groupId: this.context.groupId } : {}),
        ...(this.context.groupWid ? { groupWid: this.context.groupWid } : {}),
        ...(mode ? { mode } : {})
      });
    } catch {
      // Availability checks fail closed.
      return false;
    }
  }

  private async permissionAvailable(input: {
    permission: string;
    pluginId?: string | undefined;
    requiresMembership: boolean;
    membershipMode?: CurrentManagedGroupMembershipMode | undefined;
    allowMember?: boolean | undefined;
    allowMemberConfigPath?: string | undefined;
    allowedByDefault?: boolean | undefined;
  }): Promise<boolean> {
    if (!this.context.explainPermission || !this.context.scopeId) {
      return false;
    }
    const allowCurrentManagedGroupMember = input.allowMember === true ||
      (input.pluginId && input.allowMemberConfigPath
        ? nestedConfigBoolean(
            await this.pluginConfig(input.pluginId),
            input.allowMemberConfigPath
          ) === true
        : false);
    try {
      const decision = await this.context.explainPermission({
        actorIdentityId: this.context.actorIdentityId,
        action: input.permission,
        scopeId: this.context.scopeId,
        ...(input.pluginId ? { pluginId: input.pluginId } : {}),
        ...(this.context.groupId ? { groupId: this.context.groupId } : {}),
        ...(this.context.groupWid ? { groupWid: this.context.groupWid } : {}),
        requiresCurrentManagedGroupMembership: input.requiresMembership,
        ...(input.membershipMode
          ? { currentManagedGroupMembershipMode: input.membershipMode }
          : {}),
        ...(allowCurrentManagedGroupMember ? { allowCurrentManagedGroupMember: true } : {}),
        ...(input.allowedByDefault ? { permissionAllowedByDefault: true } : {})
      });
      return decision.allowed;
    } catch {
      // Availability checks fail closed.
      return false;
    }
  }

  private async pluginConfig(pluginId: string): Promise<Record<string, unknown>> {
    if (!this.context.catalog || !this.context.scopeId) {
      return {};
    }
    const key = `${pluginId}:${this.context.scopeId}:${this.context.actorIdentityId}`;
    const existing = this.configs.get(key);
    if (existing) {
      return existing;
    }
    const read = this.context.catalog.configFor(
      pluginId,
      this.context.scopeId,
      this.context.actorIdentityId
    ).catch(() => ({}));
    this.configs.set(key, read);
    return read;
  }
}
