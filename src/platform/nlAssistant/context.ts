import { commandOperationId } from '../../adminBot/router/commandOperations';
import type { RegisteredCommand } from '../../adminBot/router/commandRouter';
import type { CommandRouteIdentity } from '../../adminBot/router/commandRoute';
import type { CommandAssistantMetadata, CommandHelpMetadata } from '../../adminBot/router/commandMetadata';
import { nestedConfigBoolean, type HelpPermissionInput } from '../../adminBot/router/helpAvailability';
import type { PluginAssistantMetadata, PluginManifest } from '../pluginRuntime/manifest';
import type { ControlDescriptor } from '../operatorConsole/controlCatalog/types';
import { pluginConfigControls } from '../pluginRuntime/runtime/pluginConfigControls';
import type { NormalizedMessage } from '../transport/transportTypes';
import { liveMessageContent, type AssistantMessageContent } from './messageContent';
import type { ResolvedLocale } from '../i18n/types';
import type {
  PluginGroupCapabilities,
  PluginPermissionExplanation,
  PluginRuntimeCatalog
} from '../pluginRuntime/runtime/pluginRuntimeContext';
import type { AssistantConfig } from './config';
import type { AssistantReplyStyle } from './replyStyle';
import type { LearnedScopeVoice } from './personalityConversation';
import type { AssistantToolDescriptor } from './tools';
import type { AssistantHelpModelContext } from './helpTools';
import type { CommandPreflight } from '../../adminBot/router/commandRouter';

export type AssistantPlane = 'managed_group' | 'platform_admin' | 'personal';
export type AssistantModelContext = AssistantContext | AssistantHelpModelContext | AssistantFlowHelpContext | import('./personality').PersonalityModelContext;

export interface AssistantFlowHelpContext {
  mode: 'flow_help';
  locale: string;
  prompt: string;
  options: { number: number; label: string; description?: string | undefined }[];
  minSelections: number;
  maxSelections: number;
  fallback: string;
}

export interface AssistantWorkflowActionSummary {
  actionId: string;
  version: number;
  pluginId: string;
  inputSchema: Record<string, unknown>;
}

export interface AssistantTargetGroupSummary {
  name: string;
  groupWid: string;
}

export interface AssistantContext {
  plane: AssistantPlane;
  scope: {
    scopeId: string;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE' | 'UNKNOWN';
  };
  caller: {
    actorWid: string;
    permission: PluginPermissionExplanation;
  };
  assistant: {
    config: Pick<
      AssistantConfig,
      'enabled' | 'respondToMentions' | 'requireConfirmation' | 'allowCommandExecution'
    >;
    model: AssistantConfig['model'];
    invocationPolicy: AssistantInvocationPolicy;
  };
  replyStyle?: AssistantReplyStyle | undefined;
  learnedPersonality?: LearnedScopeVoice | undefined;
  message?: AssistantMessageSummary | undefined;
  conversation?: AssistantConversationContext | undefined;
  ambientConversation?: AssistantAmbientConversationContext | undefined;
  /** The message the requester replied to, when it is not part of an assistant thread. */
  quotedMessage?: AssistantQuotedMessageContext | undefined;
  responseLocale?: AssistantResponseLocale | undefined;
  botCapabilities?: PluginGroupCapabilities | undefined;
  platform?: AssistantPlatformContext | undefined;
  /** Declared business operations available to a confirmed task (the assistant.actions.list result). */
  workflowActions?: AssistantWorkflowActionSummary[] | undefined;
  /** Groups a task requested from a private chat may act in. */
  targetGroups?: AssistantTargetGroupSummary[] | undefined;
  /** A group task whose conversation has moved to the requester's private chat. */
  taskConversation?: { continuesIn: 'requester_private_chat' } | undefined;
  tools: AssistantToolDescriptor[];
  plugins: AssistantPluginSummary[];
  commands: AssistantCommandSummary[];
}

export interface AssistantConversationContext {
  source: 'quote_thread';
  partial: boolean;
  messages: AssistantConversationMessage[];
  missingQuotedMessageId?: string | undefined;
}

export interface AssistantAmbientConversationContext {
  /** The group's latest messages, or in a private chat the latest messages of the requester's own chat with the bot. */
  source: 'count_bounded_group_messages' | 'count_bounded_private_messages';
  relevancePolicy: 'candidate_only';
  window: {
    maxMessages: number;
    returnedMessages: number;
    /** How many of the returned messages are this bot account's own posts. */
    maxOwnMessages?: number | undefined;
    returnedOwnMessages?: number | undefined;
    referenceTimestamp: string;
  };
  messages: AssistantConversationMessage[];
}

/**
 * Which part of this bot account sent a message. `feature` is the declared
 * feature name; `pluginId` is shown to platform administrators only.
 */
export interface AssistantMessageOrigin {
  kind: 'plugin' | 'assistant' | 'operator';
  feature?: string | undefined;
  pluginId?: string | undefined;
}

/**
 * Why the bot sent a message: a scheduled job, or the message it answered. The answered
 * message is read from the same chat only; one elsewhere is reported without its content.
 */
export type AssistantSendCause =
  | { kind: 'scheduled' }
  | {
      kind: 'message';
      inThisChat: true;
      fromMe: boolean;
      command: boolean;
      authorDisplayName?: string | undefined;
      timestamp?: string | undefined;
      type: string;
      /** Omitted for another member's ordinary message where member text is not shared. */
      text?: string | undefined;
    }
  | { kind: 'message'; inThisChat: false };

export interface AssistantQuotedMessageContext {
  waMsgId: string;
  /** True when this bot account sent the quoted message. */
  fromMe: boolean;
  authorDisplayName?: string | undefined;
  timestamp?: string | undefined;
  ageMinutes?: number | undefined;
  type: string;
  text: string;
  hasMedia: boolean;
  /** What the message shows besides its text: a poll and its votes, an event card, a form, contacts, media. */
  content?: AssistantMessageContent | undefined;
  origin?: AssistantMessageOrigin | undefined;
  cause?: AssistantSendCause | undefined;
  source: 'chat_archive' | 'quoted_snapshot';
}

export interface AssistantConversationMessage {
  role: 'user' | 'assistant' | 'other';
  waMsgId: string;
  replyToMessageId?: string | undefined;
  chatId: string;
  authorWid?: string | undefined;
  authorIdentityId?: string | undefined;
  authorDisplayName?: string | undefined;
  fromMe: boolean;
  timestamp: string;
  ageMinutes?: number | undefined;
  type: string;
  text: string;
  content?: AssistantMessageContent | undefined;
  source: 'current_message' | 'transport' | 'assistant_thread_store' | 'ambient_context_store';
  origin?: AssistantMessageOrigin | undefined;
  cause?: AssistantSendCause | undefined;
}

export interface AssistantResponseLocale {
  locale: string;
  source: ResolvedLocale['source'];
  subjectId?: string | undefined;
}

export interface AssistantInvocationPolicy {
  group: {
    newThread: 'mention_required' | 'disabled';
    continuation: 'mention_and_quote_reply_required' | 'disabled';
    unmentionedQuoteReply: 'ignored';
  };
}

export interface AssistantPlatformContext {
  summaries: string[];
}

export interface AssistantPluginSummary {
  pluginId: string;
  /** The feature name the plugin declares for people. */
  name?: string | undefined;
  description: string;
  assistant?: PluginAssistantMetadata | undefined;
  enabled: boolean;
  commands: string[];
  dangerousActions: string[];
  requiredPermissions: string[];
  requiredBotCapabilities: string[];
  config: {
    flags: Record<string, boolean | number | string>;
    summary: string[];
  };
}

export interface AssistantCommandSummary {
  operationId?: string | undefined;
  route: CommandRouteIdentity;
  usage: string;
  pluginId?: string | undefined;
  permission?: string | undefined;
  help?: CommandHelpSummary | undefined;
  assistant?: CommandAssistantMetadata | undefined;
  dangerous: boolean;
  mutation: 'none' | 'cache' | 'durable';
  requiredBotCapabilities: string[];
  inputSchema?: Record<string, unknown> | undefined;
}

export interface CommandHelpSummary {
  familyKey: string;
  descriptionKey: string;
  usage?: string | undefined;
  order?: number | undefined;
  familyOrder?: number | undefined;
  hidden?: boolean | undefined;
}

export interface AssistantMessageSummary {
  /** The message being answered, for a reply that reuses its media. */
  waMsgId: string;
  context: NormalizedMessage['context'];
  chatId: string;
  senderWid: string;
  authorWid: string;
  type: string;
  hasMedia: boolean;
  mediaMimeType?: string | undefined;
  content?: AssistantMessageContent | undefined;
  botIdentityId?: string | undefined;
  mentionsBot: boolean;
  isQuoteReplyToBot: boolean;
  linkHostnames: string[];
}

export type AssistantPluginConfigSummary = AssistantPluginSummary['config'];

export type AssistantPluginConfigSummarizer = (input: {
  manifest: PluginManifest;
  pluginId: string;
  config: Record<string, unknown>;
}) => AssistantPluginConfigSummary | Promise<AssistantPluginConfigSummary>;

export async function buildAssistantContext(input: {
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  actorWid: string;
  assistantConfig: AssistantConfig;
  replyStyle?: AssistantReplyStyle | undefined;
  learnedPersonality?: LearnedScopeVoice | undefined;
  permission: PluginPermissionExplanation;
  catalog?: PluginRuntimeCatalog | undefined;
  botCapabilities?: PluginGroupCapabilities | undefined;
  commandInventory?: AssistantCommandSummary[] | undefined;
  plane?: AssistantPlane | undefined;
  platform?: AssistantPlatformContext | undefined;
  message?: NormalizedMessage | undefined;
  conversation?: AssistantConversationContext | undefined;
  ambientConversation?: AssistantAmbientConversationContext | undefined;
  quotedMessage?: AssistantQuotedMessageContext | undefined;
  botIdentityId?: string | undefined;
  mentionsBot?: boolean | undefined;
  isQuoteReplyToBot?: boolean | undefined;
  responseLocale?: Pick<ResolvedLocale, 'locale' | 'source' | 'subjectId'> | undefined;
  tools?: AssistantToolDescriptor[] | undefined;
  summarizePluginConfig?: AssistantPluginConfigSummarizer | undefined;
  translatePluginMessage?: ((key: string) => string) | undefined;
}): Promise<AssistantContext> {
  const manifests = input.catalog?.listManifests() ?? [];
  const plane = input.plane ?? (input.groupWid ? 'managed_group' : 'platform_admin');
  return {
    plane,
    scope: {
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {}),
      managementMode: input.managementMode ?? 'UNKNOWN'
    },
    caller: {
      actorWid: input.actorWid,
      permission: input.permission
    },
    assistant: {
      config: {
        enabled: input.assistantConfig.enabled,
        respondToMentions: input.assistantConfig.respondToMentions,
        requireConfirmation: input.assistantConfig.requireConfirmation,
        allowCommandExecution: input.assistantConfig.allowCommandExecution
      },
      model: input.assistantConfig.model,
      invocationPolicy: assistantInvocationPolicy(input.assistantConfig)
    },
    ...(input.replyStyle ? { replyStyle: input.replyStyle } : {}),
    ...(input.learnedPersonality ? { learnedPersonality: input.learnedPersonality } : {}),
    ...(input.message ? {
      message: summarizeMessage(
        input.message,
        input.botIdentityId,
        Boolean(input.mentionsBot),
        input.isQuoteReplyToBot
      )
    } : {}),
    ...(input.conversation ? { conversation: input.conversation } : {}),
    ...(input.ambientConversation ? {
      ambientConversation: {
        ...input.ambientConversation,
        messages: input.ambientConversation.messages.map((message) => withLabelledOrigin(message, plane, manifests))
      }
    } : {}),
    ...(input.quotedMessage ? { quotedMessage: withLabelledOrigin(input.quotedMessage, plane, manifests) } : {}),
    ...(input.responseLocale ? { responseLocale: summarizeResponseLocale(input.responseLocale) } : {}),
    ...(input.botCapabilities ? { botCapabilities: input.botCapabilities } : {}),
    ...(input.platform ? { platform: input.platform } : {}),
    tools: input.tools ?? [],
    plugins: await Promise.all(manifests.map((manifest) =>
      summarizePlugin(
        manifest,
        input.scopeId,
        input.catalog,
        input.summarizePluginConfig,
        input.translatePluginMessage
      )
    )),
    commands: input.commandInventory ?? []
  };
}

function assistantInvocationPolicy(config: AssistantConfig): AssistantInvocationPolicy {
  return {
    group: {
      newThread: config.enabled && config.respondToMentions ? 'mention_required' : 'disabled',
      continuation: config.enabled && config.respondToMentions ? 'mention_and_quote_reply_required' : 'disabled',
      unmentionedQuoteReply: 'ignored'
    }
  };
}

/**
 * Names the feature that sent a message. Managed groups see only the declared
 * feature name, and an operator's message there is simply the bot's own;
 * platform administrators also see the plugin ID.
 */
export function labelMessageOrigin(
  origin: AssistantMessageOrigin,
  plane: AssistantPlane,
  manifests: readonly Pick<PluginManifest, 'pluginId' | 'name'>[]
): AssistantMessageOrigin | undefined {
  if (origin.kind === 'operator' && plane === 'managed_group') {
    return undefined;
  }
  // A continuation rebuilds an already labelled context, so keep a name found earlier.
  const feature = (origin.kind === 'plugin' && origin.pluginId
    ? manifests.find((manifest) => manifest.pluginId === origin.pluginId)?.name?.trim()
    : undefined) || origin.feature;
  return {
    kind: origin.kind,
    ...(feature ? { feature } : {}),
    ...(plane === 'platform_admin' && origin.pluginId ? { pluginId: origin.pluginId } : {})
  };
}

function withLabelledOrigin<T extends { origin?: AssistantMessageOrigin | undefined }>(
  message: T,
  plane: AssistantPlane,
  manifests: readonly Pick<PluginManifest, 'pluginId' | 'name'>[]
): T {
  if (!message.origin) {
    return message;
  }
  const { origin, ...rest } = message;
  const labelled = labelMessageOrigin(origin, plane, manifests);
  return (labelled ? { ...rest, origin: labelled } : rest) as T;
}

function summarizeResponseLocale(
  responseLocale: Pick<ResolvedLocale, 'locale' | 'source' | 'subjectId'>
): AssistantResponseLocale {
  return {
    locale: responseLocale.locale,
    source: responseLocale.source,
    ...(responseLocale.subjectId ? { subjectId: responseLocale.subjectId } : {})
  };
}

export function commandInventoryFromRouter(commands: RegisteredCommand[]): AssistantCommandSummary[] {
  return commands.map(command => summarizeCommand(command));
}

function summarizeCommand(command: RegisteredCommand, manifest?: PluginManifest): AssistantCommandSummary {
  return {
    route: commandRouteIdentity(command),
    operationId: commandOperationId(command, manifest),
    usage: command.metadata.input?.usage ?? command.metadata.help?.usage ?? formatRegisteredCommand(command),
    ...(command.metadata.pluginId ? { pluginId: command.metadata.pluginId } : {}),
    ...(command.metadata.permission ? { permission: command.metadata.permission } : {}),
    ...(command.metadata.help ? { help: summarizeCommandHelp(command.metadata.help) } : {}),
    ...(command.metadata.assistant ? { assistant: command.metadata.assistant } : {}),
    dangerous: Boolean(command.metadata.dangerous),
    mutation: command.metadata.mutation,
    requiredBotCapabilities: [...(command.metadata.requiredBotCapabilities ?? [])],
    ...(command.metadata.input?.schema ? { inputSchema: command.metadata.input.schema } : {})
  };
}

export async function commandInventoryForAssistant(input: {
  commands: RegisteredCommand[];
  plane: AssistantPlane;
  actorIdentityId: string;
  scopeId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  catalog?: PluginRuntimeCatalog | undefined;
  botCapabilities?: PluginGroupCapabilities | undefined;
  explainPermission?: ((input: HelpPermissionInput) => Promise<PluginPermissionExplanation>) | undefined;
  preflight?: ((command: string) => Promise<CommandPreflight>) | undefined;
}): Promise<AssistantCommandSummary[]> {
  const summaries: AssistantCommandSummary[] = [];
  const manifests = new Map(input.catalog?.listManifests().map(manifest => [manifest.pluginId, manifest]));
  if (input.preflight) {
    const { preflight } = input;
    const batchSize = 4;
    for (let index = 0; index < input.commands.length; index += batchSize) {
      const checked = await Promise.all(input.commands.slice(index, index + batchSize).map(async command => ({
        command,
        verdict: await preflight(formatRegisteredCommand(command))
      })));
      for (const { command, verdict } of checked) {
        if (verdict.status === 'allowed' || verdict.status === 'needs_input') {
          summaries.push(summarizeCommand(command, manifests.get(command.metadata.pluginId ?? '')));
        }
      }
    }
    return summaries;
  }
  for (const command of input.commands) {
    const manifest = manifests.get(command.metadata.pluginId ?? '');
    if (!commandVisibleForPlane(command, input.plane)) {
      continue;
    }
    if (command.metadata.pluginId && input.scopeId && input.catalog) {
      const enabled = await safeBoolean(() => input.catalog!.enabledFor(command.metadata.pluginId!, input.scopeId!));
      if (!enabled) {
        continue;
      }
    }
    if (command.metadata.permission && input.scopeId && input.explainPermission) {
      const requiresManagedGroup = command.metadata.requiresManagedGroup
        ?? command.metadata.plane === 'group_operation';
      const requiresCurrentManagedGroupMembership = command.metadata.requiresCurrentManagedGroupMembership
        ?? Boolean(command.metadata.pluginId && requiresManagedGroup);
      const allowCurrentManagedGroupMember = await assistantCommandAllowsCurrentManagedGroupMember({
        command,
        actorIdentityId: input.actorIdentityId,
        scopeId: input.scopeId,
        catalog: input.catalog
      });
      const permission = await input.explainPermission({
        actorIdentityId: input.actorIdentityId,
        action: command.metadata.permission,
        scopeId: input.scopeId,
        ...(command.metadata.pluginId ? { pluginId: command.metadata.pluginId } : {}),
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(input.groupWid ? { groupWid: input.groupWid } : {}),
        ...(requiresCurrentManagedGroupMembership ? { requiresCurrentManagedGroupMembership } : {}),
        ...(command.metadata.currentManagedGroupMembershipMode
          ? { currentManagedGroupMembershipMode: command.metadata.currentManagedGroupMembershipMode }
          : {}),
        ...(allowCurrentManagedGroupMember ? { allowCurrentManagedGroupMember } : {}),
        ...(command.metadata.permissionDefault === 'allow' ? { permissionAllowedByDefault: true } : {})
      });
      if (!permission.allowed) {
        continue;
      }
    }
    if (!botCapabilitiesSatisfy(command.metadata.requiredBotCapabilities ?? [], input.botCapabilities, input.groupWid)) {
      continue;
    }
    summaries.push(summarizeCommand(command, manifest));
  }
  return summaries;
}

async function assistantCommandAllowsCurrentManagedGroupMember(input: {
  command: RegisteredCommand;
  actorIdentityId: string;
  scopeId: string;
  catalog?: PluginRuntimeCatalog | undefined;
}): Promise<boolean> {
  const metadata = input.command.metadata;
  if (metadata.allowCurrentManagedGroupMember === true) {
    return true;
  }
  const pluginId = metadata.pluginId;
  const configPath = metadata.allowCurrentManagedGroupMemberConfigPath;
  const catalog = input.catalog;
  if (!pluginId || !configPath || !catalog) {
    return false;
  }
  return safeBoolean(async () => nestedConfigBoolean(
    await catalog.configFor(pluginId, input.scopeId, input.actorIdentityId),
    configPath
  ) === true);
}

function summarizeCommandHelp(help: CommandHelpMetadata): CommandHelpSummary {
  return {
    familyKey: help.familyKey,
    descriptionKey: help.descriptionKey,
    ...(help.usage ? { usage: help.usage } : {}),
    ...(help.order !== undefined ? { order: help.order } : {}),
    ...(help.familyOrder !== undefined ? { familyOrder: help.familyOrder } : {}),
    ...(help.hidden !== undefined ? { hidden: help.hidden } : {})
  };
}

function summarizeMessage(
  message: NormalizedMessage,
  botIdentityId: string | undefined,
  mentionsBot: boolean,
  isQuoteReplyToBot: boolean | undefined
): AssistantMessageSummary {
  return {
    waMsgId: message.id,
    context: message.context,
    chatId: message.chatId,
    senderWid: message.senderWid,
    authorWid: message.authorWid,
    type: message.type,
    hasMedia: message.hasMedia,
    ...(message.mediaMimeType ? { mediaMimeType: message.mediaMimeType } : {}),
    ...withContent(liveMessageContent(message)),
    ...(botIdentityId ? { botIdentityId } : {}),
    mentionsBot,
    isQuoteReplyToBot: Boolean(isQuoteReplyToBot),
    linkHostnames: message.links.map((link) => link.hostname).filter((hostname): hostname is string => Boolean(hostname))
  };
}

function commandVisibleForPlane(command: RegisteredCommand, plane: AssistantPlane): boolean {
  if (plane === 'managed_group') {
    return command.metadata.plane === 'group_operation' || command.metadata.plane === 'system';
  }
  return command.metadata.plane === 'bot_admin' || command.metadata.plane === 'system';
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

async function summarizePlugin(
  manifest: PluginManifest,
  scopeId: string,
  catalog?: PluginRuntimeCatalog | undefined,
  summarizeConfig?: AssistantPluginConfigSummarizer | undefined,
  translatePluginMessage?: ((key: string) => string) | undefined
): Promise<AssistantPluginSummary> {
  const enabled = catalog ? await safeBoolean(() => catalog.enabledFor(manifest.pluginId, scopeId)) : false;
  const config = catalog ? await safeRecord(() => catalog.configFor(manifest.pluginId, scopeId)) : {};
  const controls = pluginConfigControls(manifest);
  const summary = controls.length ? summarizePluginConfigFromControls(config, controls) : summarizeConfig
    ? await summarizeConfig({ manifest, pluginId: manifest.pluginId, config })
    : summarizeUnknownPluginConfig(config);
  return {
    pluginId: manifest.pluginId,
    ...(manifest.name?.trim() ? { name: manifest.name.trim() } : {}),
    description: translatedPluginMessage(
      manifest,
      manifest.descriptionKey,
      manifest.descriptionKey,
      translatePluginMessage
    ),
    ...(manifest.assistant ? {
      assistant: {
        ...manifest.assistant,
        summary: manifest.assistant.summaryKey
          ? translatedPluginMessage(
              manifest,
              manifest.assistant.summaryKey,
              manifest.assistant.summary,
              translatePluginMessage
            )
          : manifest.assistant.summary,
        ...(manifest.assistant.workflows ? {
          workflows: manifest.assistant.workflows.map((workflow) => ({
            ...workflow,
            description: workflow.descriptionKey
              ? translatedPluginMessage(
                  manifest,
                  workflow.descriptionKey,
                  workflow.description,
                  translatePluginMessage
                )
              : workflow.description
          }))
        } : {})
      }
    } : {}),
    enabled,
    commands: [...manifest.commands],
    dangerousActions: [...manifest.dangerousActions],
    requiredPermissions: [...manifest.requiredPermissions],
    requiredBotCapabilities: [...manifest.requiredBotCapabilities],
    config: summary
  };
}

function translatedPluginMessage(
  manifest: PluginManifest,
  key: string,
  fallback: string,
  translatePluginMessage?: ((key: string) => string) | undefined
): string {
  if (translatePluginMessage) {
    return translatePluginMessage(key);
  }
  return manifest.defaultMessages[key] ?? fallback;
}

export function summarizeUnknownPluginConfig(
  config: Record<string, unknown>
): AssistantPluginConfigSummary {
  return {
    flags: {},
    summary: Object.keys(redactConfig(config)).sort().map((key) => `${key}=configured`)
  };
}

export function createControlDrivenPluginConfigSummarizer(
  controls: readonly ControlDescriptor[],
  fallback: (config: Record<string, unknown>) => AssistantPluginConfigSummary = summarizeUnknownPluginConfig
): AssistantPluginConfigSummarizer {
  return ({ pluginId, config }) => {
    const pluginControls = controls
      .filter((control) => control.storage.kind === 'plugin-scope-config' && control.storage.pluginId === pluginId)
      .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id));
    if (pluginControls.length === 0) {
      return fallback(config);
    }
    return summarizePluginConfigFromControls(config, pluginControls);
  };
}

export function summarizePluginConfigFromControls(
  config: Record<string, unknown>,
  controls: readonly ControlDescriptor[]
): AssistantPluginConfigSummary {
  const flags: Record<string, boolean | number | string> = {};
  const summary: string[] = [];
  for (const control of controls) {
    if (control.storage.kind !== 'plugin-scope-config') {
      continue;
    }
    const value = valueAtPath(config, control.storage.path);
    const formatted = formatControlValue(value, control);
    summary.push(`${control.storage.path}=${formatted}`);
    const flag = flagValue(value, control);
    if (flag !== undefined) {
      flags[control.storage.path] = flag;
    }
  }
  return { flags, summary };
}

function formatRegisteredCommand(command: RegisteredCommand): string {
  return command.subcommand === '*' ? `/${command.namespace}` : `/${command.namespace} ${command.subcommand}`;
}

function commandRouteIdentity(command: RegisteredCommand): CommandRouteIdentity {
  return {
    namespace: command.namespace,
    subcommand: command.subcommand
  };
}

async function safeBoolean(read: () => Promise<boolean>): Promise<boolean> {
  try {
    return await read();
  } catch {
    return false;
  }
}

async function safeRecord(read: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  try {
    return await read();
  } catch {
    return {};
  }
}

function redactConfig(config: Record<string, unknown>): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const key of Object.keys(config)) {
    redacted[key] = isSensitiveKey(key) ? '[redacted]' : config[key];
  }
  return redacted;
}

function isSensitiveKey(key: string): boolean {
  return /secret|token|key|password|credential/i.test(key);
}

function valueAtPath(config: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((current, part) => {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }
    return (current as Record<string, unknown>)[part];
  }, config);
}

function formatControlValue(value: unknown, control: ControlDescriptor): string {
  if (value === undefined || value === null || value === '') {
    return 'unset';
  }
  if (control.sensitivity.sensitive || control.schema.type === 'secret') {
    return configuredState(value);
  }
  switch (control.schema.type) {
    case 'boolean':
      return typeof value === 'boolean' ? String(value) : configuredState(value);
    case 'number':
      return typeof value === 'number' ? String(value) : configuredState(value);
    case 'enum':
      return typeof value === 'string' ? value : configuredState(value);
    case 'array':
      return Array.isArray(value) ? `${value.length} item${value.length === 1 ? '' : 's'}` : configuredState(value);
    case 'object':
      return value && typeof value === 'object' && !Array.isArray(value)
        ? `${Object.keys(value).length} key${Object.keys(value).length === 1 ? '' : 's'}`
        : configuredState(value);
    case 'string':
      return shouldExposeStringValue(control) && typeof value === 'string'
        ? truncateForAssistant(value, 80)
        : configuredState(value);
  }
}

function flagValue(value: unknown, control: ControlDescriptor): boolean | number | string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (control.sensitivity.sensitive || control.schema.type === 'secret') {
    return configuredState(value);
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (control.schema.type === 'enum' && typeof value === 'string') {
    return value;
  }
  if (control.schema.type === 'string' && shouldExposeStringValue(control) && typeof value === 'string') {
    return truncateForAssistant(value, 80);
  }
  return configuredState(value);
}

function shouldExposeStringValue(control: ControlDescriptor): boolean {
  return /(^|\.)(timezone|defaultTimezone)$/.test(control.storage.kind === 'plugin-scope-config' ? control.storage.path : '');
}

function configuredState(value: unknown): string {
  if (Array.isArray(value)) {
    return value.length > 0 ? 'configured' : 'empty';
  }
  if (value && typeof value === 'object') {
    return Object.keys(value).length > 0 ? 'configured' : 'empty';
  }
  return value === undefined || value === null || value === '' ? 'unset' : 'configured';
}

function truncateForAssistant(value: string, maxCharacters: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  const characters = Array.from(normalized);
  return characters.length <= maxCharacters
    ? normalized
    : `${characters.slice(0, Math.max(0, maxCharacters - 3)).join('')}...`;
}

function withContent(content: AssistantMessageContent | undefined): { content?: AssistantMessageContent } {
  return content ? { content } : {};
}
