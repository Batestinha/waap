import { recordStatistic } from '../../platform/statistics/runtime';
import { runWithPaceTier } from '../../platform/transport/paceGate';
import { withConfiguredTextLocale } from '../../platform/i18n/configuredTextContext';
import type { CommandRouteInput, CommandContext, CommandResponse, CommandResult, CommandHandler, RoutedCommandResult, RegisteredCommand, AtomicCommandNamespaceAlias } from '../../../packages/plugin-sdk/src/commands';
export type { CommandRouteInput, CommandContext, CommandResult, CommandHandler, RoutedCommandResult, RegisteredCommand, AtomicCommandNamespaceAlias } from '../../../packages/plugin-sdk/src/commands';
import { scopeMessageSlot } from '../../platform/delivery/deliverMessageSlot';
import { withInvocationAudience } from '../../platform/pluginRuntime/runtime/invocationAudience';
import { currentUnitClockContext, withUnitClockContext } from '../../platform/governance/scopes/unitClockContext';
import type { ParsedCommand } from './commandParser';
import type { NormalizedMessage, TransportAdapter } from '../../platform/transport/transportTypes';
import { logger } from '../../platform/logging/logger';
import { CommandGuard, type GuardDecision } from './commandGuard';
import {
  resolveCommandMetadata,
  SYSTEM_SAME_CHAT,
  type CommandMetadata,
  type ResolvedCommandMetadata
} from './commandMetadata';
import { messageWithActor, resolveMessageActor, type MessageActor } from '../../platform/identity/messageActor';
import type { AuditLogger } from '../../platform/audit/auditLog';
import { IdentityAddressService } from '../../platform/identity/identityAddressService';
import { I18nService } from '../../platform/i18n';
import { isAssistantCancellation, throwIfAborted } from '../../platform/nlAssistant/cancellation';
import { isReservedCoreCommandNamespace } from '../../platform/commands/reservedCommands';
import { commandRouteCandidates } from './commandRoute';
import { workflowDigest } from '../../platform/workflows/contracts';
import { delegatedCommandExecution, isDelegatedCommandRunning } from './commandDelegation';
import type { CommandInput } from './commandMetadata';
import { requireStableIdentityAddress } from '../../platform/identity/messageActor';
import { botSendOriginForPlugin, withBotSendOrigin } from '../../platform/delivery/sendOrigin';
import { resolveRuntimeBindingId } from '../../platform/tenancy/accountTenant';
import type { CommandConversationContext } from './commandMetadata';
import { commandConversationExecution, commandConversationId } from './commandConversation';

function attachMessageSlot(
  response: CommandResponse | undefined,
  slot: CommandResult['messageSlot'],
  unitId?: string
): CommandResponse | undefined {
  if (!response) return response;
  if (response.kind === 'multi') {
    return { ...response, responses: response.responses.map(child => attachMessageSlot(child, slot, unitId) ?? child) };
  }
  if (response.kind !== 'text') return response;
  const resolved = scopeMessageSlot(response.messageSlot ?? slot, unitId);
  return resolved ? { ...response, messageSlot: resolved } : response;
}

interface CommandRegistration {
  namespace: string;
  subcommand: string;
  metadata: ResolvedCommandMetadata;
  handler: CommandHandler;
  registrationOrder: number;
  dynamicAliasOwner?: string | undefined;
}

export interface AcceptedCommand {
  message: NormalizedMessage;
  actor: MessageActor;
  command: ParsedCommand;
  kind: 'command' | 'target-selection';
}

export interface DelegatedCommand {
  sourceMessageId: string;
  approvedBinding?: string | undefined;
}

export type CommandPreflight =
  | { status: 'allowed'; binding: string; requiresConfirmation: boolean; groupWid?: string | undefined; preview?: Record<string, unknown> | undefined }
  | { status: 'denied' | 'unhandled'; reason?: string | undefined }
  | { status: 'needs_input'; reason?: string | undefined; selection?: RoutedCommandResult['privateManagedTargetSelection'] };

export class CommandRouter {
  private readonly handlers = new Map<string, CommandRegistration>();
  private readonly acceptanceHandlers = new Set<(input: AcceptedCommand) => Promise<boolean | void>>();
  private registrationSequence = 0;
  private inventoryGeneration = 0;
  private commandInventory: RegisteredCommand[] | undefined;
  constructor(
    private readonly guard: CommandGuard = new CommandGuard(),
    private readonly audit?: AuditLogger | undefined,
    private readonly resolveAuditActor = false,
    private readonly i18n: I18nService = new I18nService(),
    private readonly identityAddresses: IdentityAddressService = new IdentityAddressService(),
    private readonly statisticsBinding?: string
  ) {}

  /** Runs after recognition/authorization, before a handler or target-selection flow. */
  onAccepted(handler: (input: AcceptedCommand) => Promise<boolean | void>): () => void {
    this.acceptanceHandlers.add(handler);
    return () => { this.acceptanceHandlers.delete(handler); };
  }

  register(namespace: string, subcommand: string | '*', handler: CommandHandler): void;
  register(namespace: string, subcommand: string | '*', metadata: CommandMetadata, handler: CommandHandler): void;
  register(
    namespace: string,
    subcommand: string | '*',
    metadataOrHandler: CommandMetadata | CommandHandler,
    maybeHandler?: CommandHandler
  ): void {
    const metadata = typeof metadataOrHandler === 'function' ? SYSTEM_SAME_CHAT : metadataOrHandler;
    const handler = typeof metadataOrHandler === 'function' ? metadataOrHandler : maybeHandler;
    if (!handler) {
      throw new Error(`Missing handler for ${namespace}:${subcommand}`);
    }
    const key = commandKey(namespace, subcommand);
    if (this.handlers.has(key)) {
      throw new Error(`Duplicate command registration: ${key}`);
    }

    const resolvedMetadata = resolveCommandMetadata(metadata);
    if (resolvedMetadata.pluginId && isReservedCoreCommandNamespace(namespace)) {
      throw new Error(`Plugin command cannot use reserved core command namespace: ${namespace}`);
    }

    this.handlers.set(key, {
      namespace: namespace.toLowerCase(),
      subcommand: subcommand.toLowerCase(),
      metadata: resolvedMetadata,
      handler,
      registrationOrder: this.registrationSequence
    });
    this.registrationSequence += 1;
    this.commandInventory = undefined;
    this.inventoryGeneration += 1;
  }

  /**
   * Replaces one provider's catalog-declared top-level aliases as one in-memory
   * operation. The existing catalog remains routable when any candidate is
   * malformed, reserved, duplicated, or conflicts with another command.
   */
  replaceNamespaceAliasesAtomically(
    owner: string,
    aliases: readonly AtomicCommandNamespaceAlias[]
  ): void {
    const normalizedOwner = owner.trim();
    if (!normalizedOwner || normalizedOwner.length > 160) {
      throw new Error('Dynamic command alias owner is invalid.');
    }

    const prepared = aliases.map((alias) => {
      const namespace = alias.namespace.trim().toLowerCase();
      if (!/^[a-z][a-z0-9-]{0,47}$/u.test(namespace)) {
        throw new Error(`Dynamic command alias is malformed: ${alias.namespace}`);
      }
      if (isReservedCoreCommandNamespace(namespace)) {
        throw new Error(`Dynamic command alias is reserved: ${namespace}`);
      }
      return {
        namespace,
        subcommand: '*' as const,
        metadata: resolveCommandMetadata(alias.metadata),
        handler: alias.handler
      };
    });
    const namespaces = new Set<string>();
    for (const alias of prepared) {
      if (namespaces.has(alias.namespace)) {
        throw new Error(`Duplicate dynamic command alias: ${alias.namespace}`);
      }
      namespaces.add(alias.namespace);
      const conflict = [...this.handlers.values()].find((registration) =>
        registration.namespace === alias.namespace &&
        registration.dynamicAliasOwner !== normalizedOwner
      );
      if (conflict) {
        throw new Error(`Dynamic command alias conflicts with an installed command: ${alias.namespace}`);
      }
    }

    const replacement = new Map(this.handlers);
    for (const [key, registration] of replacement) {
      if (registration.dynamicAliasOwner === normalizedOwner) replacement.delete(key);
    }
    for (const alias of prepared) {
      const key = commandKey(alias.namespace, alias.subcommand);
      replacement.set(key, {
        ...alias,
        dynamicAliasOwner: normalizedOwner,
        registrationOrder: this.registrationSequence++
      });
    }
    this.commandInventory = undefined;
    this.inventoryGeneration += 1;
    this.handlers.clear();
    for (const [key, registration] of replacement) this.handlers.set(key, registration);
  }

  commandInventoryGeneration(): number {
    return this.inventoryGeneration;
  }

  recognizes(command: ParsedCommand): boolean {
    return commandRouteCandidates(command).some(route => this.handlers.has(commandKey(route.namespace, route.subcommand)));
  }

  /** The plugin that owns the command as written (undefined for core commands and unknown ones). */
  pluginOfCommand(command: ParsedCommand): string | undefined {
    return commandRouteCandidates(command)
      .map((route) => this.handlers.get(commandKey(route.namespace, route.subcommand)))
      .find((candidate): candidate is CommandRegistration => Boolean(candidate))?.metadata.pluginId;
  }

  /** Automatic recovery is limited to declared in-group commands without durable mutations. */
  groupRecoveryCommand(command: ParsedCommand): { command: string; pluginId?: string | undefined } | undefined {
    const registration = commandRouteCandidates(command)
      .map(route => this.handlers.get(commandKey(route.namespace, route.subcommand)))
      .find(candidate => candidate !== undefined);
    if (!registration) return;
    const { metadata } = registration;
    const policy = metadata.interactionPolicy;
    if (metadata.invocation === 'private_only' || metadata.dangerous || metadata.mutation === 'durable'
      || policy?.kind !== 'immediate' || policy.conversationAudience !== 'invoking_chat' || policy.resultAudience !== 'invoking_chat') return;
    return { command: commandKey(registration.namespace, registration.subcommand), ...(metadata.pluginId ? { pluginId: metadata.pluginId } : {}) };
  }

  listCommands(): RegisteredCommand[] {
    this.commandInventory ??= [...this.handlers.values()]
      .map((registration) => ({
        namespace: registration.namespace,
        subcommand: registration.subcommand,
        metadata: registration.metadata,
        registrationOrder: registration.registrationOrder,
        ...(registration.dynamicAliasOwner
          ? { dynamicAliasOwner: registration.dynamicAliasOwner }
          : {})
      }))
      .sort((left, right) => left.registrationOrder - right.registrationOrder);
    return [...this.commandInventory];
  }

  resolveActor(message: NormalizedMessage, transport: TransportAdapter): Promise<MessageActor> {
    return resolveMessageActor(message, this.identityAddresses, transport);
  }

  private async resolve(context: CommandRouteInput) {
    const actor = context.actor ?? await this.resolveActor(context.message, context.transport);
    throwIfAborted(context.signal);
    const resolvedLocale = await this.i18n.resolveLocale({
      message: context.message,
      actor,
      unitId: context.unitId
    });
    const t = this.i18n.translator(resolvedLocale.locale, resolvedLocale.languagePackSubjects);
    const registration = commandRouteCandidates(context.command)
      .map((route) => this.handlers.get(commandKey(route.namespace, route.subcommand)))
      .find((candidate): candidate is CommandRegistration => Boolean(candidate));

    if (!registration) return { registration, t };

    const routeCommand = commandForRegistration(context.command, registration.subcommand);
    const actorContext = {
      ...context,
      command: routeCommand,
      locale: resolvedLocale.locale,
      t,
      actor,
      message: messageWithActor(context.message, actor),
      targets: {},
      remainingArgs: routeCommand.args
    };
    throwIfAborted(context.signal);
    const decision = await this.guard.authorize(actorContext, registration.metadata, { consumeRateLimit: false });
    const commandInput: CommandInput = {
      args: decision.remainingArgs ?? routeCommand.args,
      rawArgs: routeCommand.rawArgs,
      targets: decision.targets ?? {}
    };
    const inputError = decision.allowed ? registration.metadata.input?.validate?.(commandInput) : undefined;
    return {
      registration, actorContext, resolvedLocale, commandInput,
      decision: inputError ? { ...decision, allowed: false, missingInput: true, reason: inputError } : decision
    };
  }

  async preflight(context: CommandRouteInput, delegated: DelegatedCommand, options?: { includePreview?: boolean | undefined }): Promise<CommandPreflight> {
    const resolved = await this.resolve(context);
    if (!resolved.registration) return { status: 'unhandled' };
    const { registration, actorContext, decision, commandInput } = resolved;
    if (registration.metadata.startsAssistantRun || isDelegatedCommandRunning()) return { status: 'denied' };
    if (decision.privateManagedTargetSelection || decision.missingInput) {
      return { status: 'needs_input', reason: decision.reason, selection: decision.privateManagedTargetSelection };
    }
    if (!decision.allowed) return { status: 'denied', reason: decision.silent ? undefined : decision.reason };
    return {
      status: 'allowed',
      binding: delegatedCommandBinding(registration, actorContext, decision, delegated),
      requiresConfirmation: commandRequiresConfirmation(registration.metadata),
      groupWid: decision.groupWid,
      preview: options?.includePreview === false ? undefined : registration.metadata.input?.preview?.(commandInput)
    };
  }

  async route(context: CommandRouteInput, delegated?: DelegatedCommand): Promise<RoutedCommandResult> {
    const resolved = await this.resolve(context);
    if (!resolved.registration) {
      const { t } = resolved;
      return {
        metadata: resolveCommandMetadata(SYSTEM_SAME_CHAT),
        outcome: 'unhandled',
        handled: false,
        response: attachMessageSlot({ kind: 'text', text: t('core.router.unknownCommand'), messageSlot: { key: 'core.router.unknownCommand' } }, { key: 'core.router.unknownCommand' }, context.unitId)
      };
    }

    // A command is a direct request: what it asks of WhatsApp is interactive (pace gate tiers).
    const result = await runWithPaceTier('interactive', () => this.executeRegistered(context, delegated, resolved));
    if (this.statisticsBinding) {
      const { registration } = resolved;
      const name = [registration.metadata.pluginId ?? 'core', registration.namespace, registration.subcommand].join('/');
      await recordStatistic(this.statisticsBinding, context.message.chatId, 'command.' + (result.outcome ?? 'unhandled'),
        JSON.stringify([context.message.id, name]), name);
    }
    return result;
  }

  private async executeRegistered(context: CommandRouteInput, delegated: DelegatedCommand | undefined,
    resolved: Extract<Awaited<ReturnType<CommandRouter['resolve']>>, { registration: CommandRegistration }>): Promise<RoutedCommandResult> {
    const { registration, actorContext: baseActorContext, resolvedLocale } = resolved;
    const { actor, command: routeCommand } = baseActorContext;
    let { decision } = resolved;
    if (delegated && (isDelegatedCommandRunning() || registration.metadata.startsAssistantRun)) {
      decision = { allowed: false, reasonKey: 'core.router.notAuthorized' };
    } else if (delegated && decision.allowed
        && (delegated.approvedBinding || commandRequiresConfirmation(registration.metadata))
        && delegated.approvedBinding !== delegatedCommandBinding(registration, baseActorContext, decision, delegated)) {
      decision = { ...decision, allowed: false, reasonKey: 'core.router.notAuthorized' };
    }
    if (decision.allowed && registration.metadata.dangerous && !registration.metadata.rateLimitExempt) {
      decision = await this.guard.enforceRateLimit(baseActorContext, registration.metadata, decision);
    }
    const effectiveUnitId = decision.unitId ?? context.unitId;
    const scopedLocale = effectiveUnitId
      ? await this.i18n.resolveLocale({
          message: context.message,
          actor,
          unitId: effectiveUnitId
        })
      : resolvedLocale;
    const scopedT = this.i18n.translator(scopedLocale.locale, scopedLocale.languagePackSubjects);
    const actorContext = {
      ...baseActorContext,
      locale: scopedLocale.locale,
      t: scopedT
    };
    if (decision.allowed || decision.privateManagedTargetSelection) {
      throwIfAborted(context.signal);
      for (const handler of this.acceptanceHandlers) {
        const accepted = await handler({
          message: actorContext.message, actor, command: routeCommand,
          kind: decision.privateManagedTargetSelection ? 'target-selection' : 'command'
        });
        if (accepted === false) {
          return { metadata: registration.metadata, outcome: 'denied', handled: true, response: { kind: 'none' } };
        }
      }
    }
    if (decision.privateManagedTargetSelection) {
      await this.auditCommand(registration, actorContext, effectiveUnitId, decision.groupId, 'deferred', 'private_managed_target_selection');
      return {
        metadata: registration.metadata,
        outcome: 'needs_input',
        handled: true,
        ...(effectiveUnitId ? { unitId: effectiveUnitId } : {}),
        ...(decision.targets ? { targets: decision.targets } : {}),
        ...(decision.remainingArgs ? { remainingArgs: decision.remainingArgs } : {}),
        privateManagedTargetSelection: decision.privateManagedTargetSelection,
        response: { kind: 'none' }
      };
    }
    if (!decision.allowed) {
      const denialText = decision.reasonMessages?.length
        ? decision.reasonMessages.map((message) => scopedT(message.key, message.params)).join('\n')
        : decision.reasonKey
          ? scopedT(decision.reasonKey, decision.reasonParams)
          : decision.reason ?? scopedT('core.router.notAuthorized');
      await this.auditCommand(registration, actorContext, effectiveUnitId, decision.groupId, 'denied', denialText);
      return {
        metadata: registration.metadata,
        outcome: decision.missingInput ? 'needs_input' : 'denied',
        handled: true,
        ...(effectiveUnitId ? { unitId: effectiveUnitId } : {}),
        ...(decision.groupId ? { groupId: decision.groupId } : {}),
        ...(decision.groupWid ? { groupWid: decision.groupWid } : {}),
        ...(decision.managementMode ? { managementMode: decision.managementMode } : {}),
        ...(decision.targets ? { targets: decision.targets } : {}),
        ...(decision.remainingArgs ? { remainingArgs: decision.remainingArgs } : {}),
        response: decision.silent ? { kind: 'none' } : { kind: 'text', text: denialText }
      };
    }

    throwIfAborted(context.signal);
    let result: CommandResult;
    const address = registration.metadata.interactionPolicy ? requireStableIdentityAddress(actor) : undefined;
    // A delegated command's message id is synthetic; the member's real message is the origin.
    const origin = { chatId: context.message.chatId, context: context.message.context, messageId: delegated?.sourceMessageId ?? context.message.id };
    const inheritedConversation = commandConversationExecution.getStore();
    if (inheritedConversation && address && inheritedConversation.actorIdentityId !== address.identityId) throw new Error('Command requester differs from its conversation.');
    const commandConversation: CommandConversationContext | undefined = inheritedConversation ?? (registration.metadata.interactionPolicy && address ? {
      id: commandConversationId(resolveRuntimeBindingId(), `${context.message.archive?.mutation?.kind === 'edit' ? context.message.archive.sourceEventId ?? context.message.id : context.message.id}:${registration.namespace}:${registration.subcommand}`),
      runtimeBindingId: resolveRuntimeBindingId(),
      actorIdentityId: address.identityId,
      originChatId: origin.chatId,
      originContext: origin.context,
      originMessageId: origin.messageId,
      targetGroupWid: decision.groupWid,
      requesterChatId: address.deliveryChatId,
      requesterMentionWid: address.mentionWid,
      policy: registration.metadata.interactionPolicy
    } : undefined);
    try {
      const sendOrigin = registration.metadata.pluginId
        ? botSendOriginForPlugin(registration.metadata.pluginId, {
            // A delegated command's message id is synthetic; the member's real message is the cause.
            triggerMessageId: delegated?.sourceMessageId ?? context.message.id
          })
        : undefined;
      const run = () => withBotSendOrigin(sendOrigin, () => withConfiguredTextLocale(effectiveUnitId, actorContext.locale, this.i18n.localeFallbackChain(scopedLocale.locale, scopedLocale.languagePackSubjects), () => withUnitClockContext({ unitId: effectiveUnitId, groupWid: decision.groupWid, botProfileId: decision.botProfileId ?? (effectiveUnitId ? currentUnitClockContext(effectiveUnitId).botProfileId : undefined) }, () => registration.handler({
        profileId: decision.botProfileId ?? (effectiveUnitId ? currentUnitClockContext(effectiveUnitId).botProfileId : undefined),
        ...actorContext,
        ...(commandConversation ? { commandConversation } : {}),
        ...(effectiveUnitId ? { unitId: effectiveUnitId } : {}),
        ...(decision.groupId ? { groupId: decision.groupId } : {}),
        ...(decision.groupWid ? { groupWid: decision.groupWid } : {}),
        ...(decision.managementMode ? { managementMode: decision.managementMode } : {}),
        targets: decision.targets ?? {},
        remainingArgs: decision.remainingArgs ?? context.command.args
      }))));
      // Everything the handler sends, prompts or enqueues belongs to its classified conversation.
      const classified = () => commandConversation ? commandConversationExecution.run(commandConversation, run) : run();
      const execute = () => delegated ? delegatedCommandExecution.run(true, classified) : classified();
      // A delegated command inherits the original audience and cannot turn a group request into a personal read.
      const privateResult = origin.context !== 'private' || (commandConversation &&
        commandConversation.policy.resultAudience !== 'target_group' && commandConversation.policy.conversationAudience !== 'target_group');
      result = effectiveUnitId && address && !delegated && privateResult
        ? await withInvocationAudience({unitId: effectiveUnitId, actorIdentityId: address.identityId,
          surface: origin.context, chatId: origin.chatId}, execute) : await execute();
    } catch (error) {
      if (isAssistantCancellation(error)) {
        throw error;
      }
      logger.error({
        err: error,
        command: `${registration.namespace}:${registration.subcommand}`,
        messageId: context.message.id
      }, 'Command handler failed');
      await this.auditCommand(
        registration,
        actorContext,
        effectiveUnitId,
        decision.groupId,
        'failed',
        error instanceof Error ? error.message : String(error)
      );
      return {
        metadata: registration.metadata,
        outcome: 'failed',
        handled: true,
        ...(effectiveUnitId ? { unitId: effectiveUnitId } : {}),
        ...(decision.groupId ? { groupId: decision.groupId } : {}),
        ...(decision.groupWid ? { groupWid: decision.groupWid } : {}),
        ...(decision.managementMode ? { managementMode: decision.managementMode } : {}),
        ...(decision.targets ? { targets: decision.targets } : {}),
        ...(decision.remainingArgs ? { remainingArgs: decision.remainingArgs } : {}),
        response: attachMessageSlot({ kind: 'text', text: scopedT('core.router.commandFailed'), messageSlot: { key: 'core.router.commandFailed' } }, { key: 'core.router.commandFailed' }, effectiveUnitId)
      };
    }
    const outcome = result.outcome ?? (result.privateManagedTargetSelection ? 'needs_input' : result.handled ? 'executed' : 'unhandled');
    await this.auditCommand(registration, actorContext, effectiveUnitId, decision.groupId,
      outcome === 'failed' || outcome === 'denied' ? outcome : outcome === 'needs_input' ? 'deferred' : 'allowed');
    return {
      ...result,
      ...(commandConversation ? { commandConversation } : {}),
      metadata: registration.metadata,
      outcome,
      ...(effectiveUnitId ? { unitId: effectiveUnitId } : {}),
      ...(decision.groupId ? { groupId: decision.groupId } : {}),
      ...(decision.groupWid ? { groupWid: decision.groupWid } : {}),
      ...(decision.managementMode ? { managementMode: decision.managementMode } : {}),
      ...(decision.targets ? { targets: decision.targets } : {}),
      ...(decision.remainingArgs ? { remainingArgs: decision.remainingArgs } : {}),
      response: attachMessageSlot(
        result.response ?? (result.text ? { kind: 'text' as const, text: result.text } : undefined),
        result.messageSlot,
        effectiveUnitId
      )
    };
  }

  private async auditCommand(
    registration: CommandRegistration,
    context: CommandContext & { actor: MessageActor },
    unitId: string | undefined,
    groupId: string | undefined,
    outcome: 'allowed' | 'deferred' | 'denied' | 'failed',
    reason?: string | undefined
  ): Promise<void> {
    if (!registration.metadata.auditAction || !this.audit) {
      return;
    }
    try {
      const actor = this.resolveAuditActor ? await this.findAuditActor(context.message.senderWid) : null;
      await this.audit.record({
        actorIdentityId: context.actor.identityAddress?.identityId ?? actor?.id,
        unitId,
        groupId,
        action: registration.metadata.auditAction,
        metadataJson: {
          outcome,
          command: `/${registration.namespace} ${registration.subcommand}`,
          messageId: context.message.id,
          ...(reason ? { reason } : {})
        }
      });
    } catch (error) {
      logger.warn({
        error,
        command: `${registration.namespace}:${registration.subcommand}`,
        messageId: context.message.id
      }, 'Command audit failed');
    }
  }

  private async findAuditActor(wid: string): Promise<{ id: string } | null> {
    try {
      return await this.identityAddresses.findByWid(wid);
    } catch (error) {
      logger.debug({ error, wid }, 'Unable to resolve audit actor identity');
      return null;
    }
  }
}

export function commandRequiresConfirmation(metadata: ResolvedCommandMetadata): boolean {
  return metadata.mutation !== 'none' || Boolean(metadata.dangerous);
}

function delegatedCommandBinding(
  registration: CommandRegistration,
  context: CommandContext & { actor: MessageActor },
  decision: GuardDecision,
  delegated: DelegatedCommand
): string {
  return workflowDigest({
    route: [registration.namespace, registration.subcommand, registration.metadata.pluginId ?? null, registration.dynamicAliasOwner ?? null],
    command: context.command.rawBody,
    arguments: decision.remainingArgs ?? context.command.args,
    mentions: context.command.mentions,
    actor: requireStableIdentityAddress(context.actor).identityId,
    chat: context.message.chatId,
    sourceMessage: delegated.sourceMessageId,
    quotedMessage: context.message.replyTo?.messageId ?? null,
    scope: decision.unitId ?? context.unitId ?? null,
    group: decision.groupId ?? decision.groupWid ?? null,
    targets: Object.entries(decision.targets ?? {}).map(([name, target]) =>
      [name, target?.kind ?? null, target?.id ?? null, target?.dbId ?? null]).sort(([left], [right]) => String(left).localeCompare(String(right)))
  });
}

export function commandKey(namespace: string, subcommand: string): string {
  return `${namespace.toLowerCase()}:${subcommand.toLowerCase()}`;
}

function commandForRegistration(command: ParsedCommand, registeredSubcommand: string): ParsedCommand {
  if (registeredSubcommand !== '*' || !command.subcommand) {
    return command;
  }
  return {
    ...command,
    subcommand: undefined,
    args: [command.subcommand, ...command.args]
  };
}
