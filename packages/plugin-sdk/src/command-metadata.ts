import type { AccessPlane, CurrentManagedGroupMembershipMode, KnownAccountType } from './access-types';
import { commandInteractionPolicySchema, type CommandInteractionPolicy } from './command-interaction';
export * from './command-interaction';

export type CommandPlane = 'bot_admin' | 'group_operation' | 'system';
export type InvocationMode = 'private_only' | 'group_only' | 'either';
export type CommandPrincipal = 'bot_admin' | 'bound_owner' | 'active_subowner';
export type CommandMutation = 'none' | 'cache' | 'durable';
export type CommandTargetKind =
  | 'scope'
  | 'group'
  | 'identity'
  | 'plugin'
  | 'permission'
  | 'role'
  | 'record'
  | 'languageSubject';
export type CommandTargetFallback = 'current_scope' | 'current_group' | 'sender';
export type ConversationMode =
  | 'same_chat'
  | 'private_chat'
  | 'group_to_private'
  | 'group_ack_then_private'
  | 'silent';

export type InteractionProfileId =
  | 'private_same_chat'
  | 'group_same_chat'
  | 'group_private_continuation'
  | 'group_ack_private_continuation'
  | 'either_same_chat'
  | 'silent';

export interface InteractionProfile {
  invocation: InvocationMode;
  conversation: ConversationMode;
}

export interface CommandHelpMetadata {
  familyKey: string;
  descriptionKey: string;
  usage?: string | undefined;
  order?: number | undefined;
  familyOrder?: number | undefined;
  knownTypes?: KnownAccountType[] | undefined;
  hidden?: boolean | undefined;
  featureId?: string | undefined;
  topicId?: string | undefined;
  titleKey?: string | undefined;
  exampleKeys?: string[] | undefined;
  aliases?: string[] | undefined;
  keywords?: string[] | undefined;
  requiredConfigBooleanPath?: string | undefined;
}

export interface CommandTargetSpec {
  kind: CommandTargetKind;
  name?: string | undefined;
  required?: boolean | undefined;
  position?: number | undefined;
  flag?: string | readonly string[] | undefined;
  mention?: boolean | undefined;
  fallback?: CommandTargetFallback | readonly CommandTargetFallback[] | undefined;
  currentOnlyJustification?: string | undefined;
}

export interface CommandAssistantMetadata {
  summary?: string | undefined;
  intentTags?: string[] | undefined;
  argumentHints?: string[] | undefined;
  examples?: string[] | undefined;
  executable?: boolean | undefined;
  requiresConfirmation?: boolean | undefined;
  optOutReason?: string | undefined;
}

export interface PrivateManagedTargetSpec {
  mode: 'infer_group_or_community';
  explicitTargetName?: string | undefined;
  explicitArgPosition?: number | undefined;
  collapseCommunities?: boolean | undefined;
  qualifyWithCommunity?: boolean | undefined;
}

export const INTERACTION_PROFILES: Record<InteractionProfileId, InteractionProfile> = {
  private_same_chat: {
    invocation: 'private_only',
    conversation: 'same_chat'
  },
  group_same_chat: {
    invocation: 'group_only',
    conversation: 'same_chat'
  },
  group_private_continuation: {
    invocation: 'group_only',
    conversation: 'group_to_private'
  },
  group_ack_private_continuation: {
    invocation: 'group_only',
    conversation: 'group_ack_then_private'
  },
  either_same_chat: {
    invocation: 'either',
    conversation: 'same_chat'
  },
  silent: {
    invocation: 'either',
    conversation: 'silent'
  }
};

export interface CommandMetadata {
  plane: CommandPlane;
  /** Required for plugin commands. The host owns handoff and clarification budgets. */
  interactionPolicy?: CommandInteractionPolicy | undefined;
  interaction?: InteractionProfileId | undefined;
  invocation?: InvocationMode | undefined;
  conversation?: ConversationMode | undefined;
  pluginId?: string | undefined;
  /**
   * Lets a trusted plugin handler resolve and authorize its effective scope for
   * private invocations. The command guard still parses targets and enforces
   * every non-scope authorization check. Group invocations always use the
   * normal guard path.
   */
  privateScopeAuthorization?: 'handler' | undefined;
  permission?: string | undefined;
  requiredAccessPlane?: AccessPlane | undefined;
  requiredPrincipal?: CommandPrincipal | readonly CommandPrincipal[] | undefined;
  requiresManagedGroup?: boolean | undefined;
  requiresCurrentManagedGroupMembership?: boolean | undefined;
  currentManagedGroupMembershipMode?: CurrentManagedGroupMembershipMode | undefined;
  allowCurrentManagedGroupMember?: boolean | undefined;
  allowCurrentManagedGroupMemberConfigPath?: string | undefined;
  privateManagedTarget?: PrivateManagedTargetSpec | undefined;
  requiredBotCapabilities?: string[] | undefined;
  targets?: readonly CommandTargetSpec[] | undefined;
  mutation: CommandMutation;
  auditAction?: string | undefined;
  dangerous?: boolean | undefined;
  /** Skip the generic 60-second dangerous-command throttle; authorization and auditing still apply. */
  rateLimitExempt?: boolean | undefined;
  help?: CommandHelpMetadata | undefined;
  assistant?: CommandAssistantMetadata | undefined;
}

/** New plugin commands must classify each operation and declare invocation eligibility. */
export interface PluginCommandMetadata extends CommandMetadata {
  pluginId: string;
  invocation: InvocationMode;
  interactionPolicy: CommandInteractionPolicy;
}

export function validatePluginCommandMetadata(metadata: CommandMetadata): void {
  if (!metadata.pluginId) return;
  if (!metadata.invocation || !metadata.interactionPolicy) {
    throw new Error(`Plugin ${metadata.pluginId} commands must declare invocation and interactionPolicy.`);
  }
  commandInteractionPolicySchema.parse(metadata.interactionPolicy);
}

export interface ResolvedCommandMetadata extends Omit<CommandMetadata, 'interaction'> {
  invocation: InvocationMode;
  conversation: ConversationMode;
}

const CORE_HELP_HIERARCHY: Readonly<Record<string, { featureId: string; topicId: string }>> = {
  'core.help.family.ownerOnboarding': { featureId: 'owner-onboarding', topicId: 'owner-onboarding' },
  'core.help.family.ownerManagement': { featureId: 'owner-management', topicId: 'owners' },
  'core.help.family.subowners': { featureId: 'owner-management', topicId: 'subowners' },
  'core.help.family.access': { featureId: 'access-control', topicId: 'accounts' },
  'core.help.family.permissions': { featureId: 'access-control', topicId: 'permissions' },
  'core.help.family.groupManagement': { featureId: 'managed-groups', topicId: 'groups' },
  'core.help.family.scopes': { featureId: 'managed-groups', topicId: 'scopes' },
  'core.help.family.audit': { featureId: 'audit', topicId: 'audit' },
  'core.help.family.ops': { featureId: 'operations', topicId: 'runtime-operations' },
  'core.help.family.chatArchive': { featureId: 'chat-archive', topicId: 'chat-archive' },
  'core.help.family.plugins': { featureId: 'plugins', topicId: 'plugins' },
  'core.help.family.language': { featureId: 'language', topicId: 'language' },
  'core.help.family.system': { featureId: 'system', topicId: 'system' }
};

export function resolveCommandMetadata(metadata: CommandMetadata): ResolvedCommandMetadata {
  if (metadata.interactionPolicy) commandInteractionPolicySchema.parse(metadata.interactionPolicy);
  if (metadata.privateScopeAuthorization === 'handler' && !metadata.pluginId?.trim()) {
    throw new Error('Handler-owned private scope authorization requires a pluginId.');
  }
  const profile = metadata.interaction ? INTERACTION_PROFILES[metadata.interaction] : undefined;
  const help = resolveCoreHelpHierarchy(metadata.help);
  return {
    ...metadata,
    ...(help ? { help } : {}),
    invocation: metadata.invocation ?? profile?.invocation ?? defaultInvocation(metadata.plane),
    conversation: metadata.conversation ?? profile?.conversation ?? defaultConversation(metadata.plane)
  };
}

function resolveCoreHelpHierarchy(help: CommandHelpMetadata | undefined): CommandHelpMetadata | undefined {
  if (!help) {
    return undefined;
  }
  const hierarchy = CORE_HELP_HIERARCHY[help.familyKey];
  if (!hierarchy) {
    return help;
  }
  const featureId = help.featureId ?? hierarchy.featureId;
  const topicId = help.topicId ?? hierarchy.topicId;
  return {
    ...help,
    featureId,
    topicId,
    aliases: [...new Set([...(help.aliases ?? []), featureId, topicId])],
    keywords: [...new Set([...(help.keywords ?? []), featureId, topicId])]
  };
}

function defaultInvocation(plane: CommandPlane): InvocationMode {
  if (plane === 'bot_admin') {
    return 'private_only';
  }
  if (plane === 'group_operation') {
    return 'group_only';
  }
  return 'either';
}

function defaultConversation(plane: CommandPlane): ConversationMode {
  if (plane === 'system') {
    return 'same_chat';
  }
  return 'same_chat';
}

export const SYSTEM_SAME_CHAT: CommandMetadata = {
  plane: 'system',
  interaction: 'either_same_chat',
  mutation: 'none'
};
