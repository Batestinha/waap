import type { ParsedCommand } from './commandParser';
import type { NormalizedMessage, TransportAdapter } from '../../platform/transport/transportTypes';
import { logger } from '../../platform/logging/logger';
import { CommandGuard } from './commandGuard';
import {
  resolveCommandMetadata,
  SYSTEM_SAME_CHAT,
  type CommandMetadata,
  type ResolvedCommandMetadata
} from './commandMetadata';
import type { CommandResponse } from './responseDispatcher';
import type { UserFacingText } from '../../platform/identity/userLabel';
import { messageWithActor, resolveMessageActor, type MessageActor } from '../../platform/identity/messageActor';
import type { AuditLogger } from '../../platform/audit/auditLog';
import { IdentityAddressService } from '../../platform/identity/identityAddressService';
import { I18nService, type TranslateFn } from '../../platform/i18n';
import type { PluginAction } from '../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { ResolvedCommandTargets } from './commandTargets';
import type { PrivateManagedTargetSelection } from './commandGuard';
import { isAssistantCancellation, throwIfAborted } from '../../platform/nlAssistant/cancellation';
import { isReservedCoreCommandNamespace } from '../../platform/commands/reservedCommands';
import { commandRouteCandidates } from './commandRoute';

export interface CommandRouteInput {
  message: NormalizedMessage;
  command: ParsedCommand;
  transport: TransportAdapter;
  actor?: MessageActor | undefined;
  scopeId?: string | undefined;
  privateManagedTargetId?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface CommandContext extends CommandRouteInput {
  locale: string;
  t: TranslateFn;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  targets?: ResolvedCommandTargets | undefined;
  remainingArgs?: string[] | undefined;
}

export interface CommandResult {
  handled: boolean;
  text?: UserFacingText;
  response?: CommandResponse | undefined;
  pluginActions?: PluginAction[] | undefined;
  privateManagedTargetSelection?: PrivateManagedTargetSelection | undefined;
}

export type CommandHandler = (context: CommandContext) => Promise<CommandResult>;

export interface RoutedCommandResult extends CommandResult {
  metadata: ResolvedCommandMetadata;
  scopeId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  targets?: ResolvedCommandTargets | undefined;
  remainingArgs?: string[] | undefined;
}

export interface RegisteredCommand {
  namespace: string;
  subcommand: string;
  metadata: ResolvedCommandMetadata;
  registrationOrder: number;
}

interface CommandRegistration {
  namespace: string;
  subcommand: string;
  metadata: ResolvedCommandMetadata;
  handler: CommandHandler;
  registrationOrder: number;
}

export class CommandRouter {
  private readonly handlers = new Map<string, CommandRegistration>();
  private registrationSequence = 0;
  constructor(
    private readonly guard: CommandGuard = new CommandGuard(),
    private readonly audit?: AuditLogger | undefined,
    private readonly resolveAuditActor = false,
    private readonly i18n: I18nService = new I18nService(),
    private readonly identityAddresses: IdentityAddressService = new IdentityAddressService()
  ) {}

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
  }

  listCommands(): RegisteredCommand[] {
    return [...this.handlers.values()]
      .map((registration) => ({
        namespace: registration.namespace,
        subcommand: registration.subcommand,
        metadata: registration.metadata,
        registrationOrder: registration.registrationOrder
      }))
      .sort((left, right) => left.registrationOrder - right.registrationOrder);
  }

  resolveActor(message: NormalizedMessage, transport: TransportAdapter): Promise<MessageActor> {
    return resolveMessageActor(message, this.identityAddresses, transport);
  }

  async route(context: CommandRouteInput): Promise<RoutedCommandResult> {
    const actor = context.actor ?? await this.resolveActor(context.message, context.transport);
    throwIfAborted(context.signal);
    const resolvedLocale = await this.i18n.resolveLocale({
      message: context.message,
      actor,
      scopeId: context.scopeId
    });
    const t = this.i18n.translator(resolvedLocale.locale, resolvedLocale.languagePackScopes);
    const registration = commandRouteCandidates(context.command)
      .map((route) => this.handlers.get(commandKey(route.namespace, route.subcommand)))
      .find((candidate): candidate is CommandRegistration => Boolean(candidate));

    if (!registration) {
      return {
        metadata: resolveCommandMetadata(SYSTEM_SAME_CHAT),
        handled: false,
        response: { kind: 'text', text: t('core.router.unknownCommand') }
      };
    }

    const routeCommand = commandForRegistration(context.command, registration.subcommand);
    const baseActorContext = {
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
    const decision = await this.guard.authorize(baseActorContext, registration.metadata);
    const effectiveScopeId = context.scopeId ?? decision.scopeId;
    const scopedLocale = effectiveScopeId
      ? await this.i18n.resolveLocale({
          message: context.message,
          actor,
          scopeId: effectiveScopeId
        })
      : resolvedLocale;
    const scopedT = this.i18n.translator(scopedLocale.locale, scopedLocale.languagePackScopes);
    const actorContext = {
      ...baseActorContext,
      locale: scopedLocale.locale,
      t: scopedT
    };
    if (decision.privateManagedTargetSelection) {
      await this.auditCommand(registration, actorContext, effectiveScopeId, decision.groupId, 'deferred', 'private_managed_target_selection');
      return {
        metadata: registration.metadata,
        handled: true,
        ...(effectiveScopeId ? { scopeId: effectiveScopeId } : {}),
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
      await this.auditCommand(registration, actorContext, effectiveScopeId, decision.groupId, 'denied', denialText);
      return {
        metadata: registration.metadata,
        handled: true,
        ...(effectiveScopeId ? { scopeId: effectiveScopeId } : {}),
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
    try {
      result = await registration.handler({
        ...actorContext,
        ...(effectiveScopeId ? { scopeId: effectiveScopeId } : {}),
        ...(decision.groupId ? { groupId: decision.groupId } : {}),
        ...(decision.groupWid ? { groupWid: decision.groupWid } : {}),
        ...(decision.managementMode ? { managementMode: decision.managementMode } : {}),
        targets: decision.targets ?? {},
        remainingArgs: decision.remainingArgs ?? context.command.args
      });
    } catch (error) {
      if (isAssistantCancellation(error)) {
        throw error;
      }
      logger.error({
        error,
        command: `${registration.namespace}:${registration.subcommand}`,
        messageId: context.message.id
      }, 'Command handler failed');
      await this.auditCommand(
        registration,
        actorContext,
        effectiveScopeId,
        decision.groupId,
        'failed',
        error instanceof Error ? error.message : String(error)
      );
      return {
        metadata: registration.metadata,
        handled: true,
        ...(effectiveScopeId ? { scopeId: effectiveScopeId } : {}),
        ...(decision.groupId ? { groupId: decision.groupId } : {}),
        ...(decision.groupWid ? { groupWid: decision.groupWid } : {}),
        ...(decision.managementMode ? { managementMode: decision.managementMode } : {}),
        ...(decision.targets ? { targets: decision.targets } : {}),
        ...(decision.remainingArgs ? { remainingArgs: decision.remainingArgs } : {}),
        response: { kind: 'text', text: scopedT('core.router.commandFailed') }
      };
    }
    await this.auditCommand(registration, actorContext, effectiveScopeId, decision.groupId, 'allowed');
    return {
      ...result,
      metadata: registration.metadata,
      ...(effectiveScopeId ? { scopeId: effectiveScopeId } : {}),
      ...(decision.groupId ? { groupId: decision.groupId } : {}),
      ...(decision.groupWid ? { groupWid: decision.groupWid } : {}),
      ...(decision.managementMode ? { managementMode: decision.managementMode } : {}),
      ...(decision.targets ? { targets: decision.targets } : {}),
      ...(decision.remainingArgs ? { remainingArgs: decision.remainingArgs } : {}),
      response: result.response ?? (result.text ? { kind: 'text', text: result.text } : undefined)
    };
  }

  private async auditCommand(
    registration: CommandRegistration,
    context: CommandContext & { actor: MessageActor },
    scopeId: string | undefined,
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
        actorIdentityId: actor?.id,
        scopeId,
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
