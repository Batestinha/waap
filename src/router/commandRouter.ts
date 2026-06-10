import type { ParsedCommand } from './commandParser';
import type { NormalizedMessage, TransportAdapter } from '../wa/transportTypes';
import { logger } from '../logger';
import { CommandGuard } from './commandGuard';
import {
  resolveCommandMetadata,
  SYSTEM_SAME_CHAT,
  type CommandMetadata,
  type ResolvedCommandMetadata
} from './commandMetadata';
import type { CommandResponse } from './responseDispatcher';
import type { UserFacingText } from '../identity/userLabel';
import { messageWithActor, resolveMessageActor, type MessageActor } from '../identity/messageActor';

export interface CommandContext {
  message: NormalizedMessage;
  command: ParsedCommand;
  transport: TransportAdapter;
  actor?: MessageActor | undefined;
  scopeId?: string | undefined;
}

export interface CommandResult {
  handled: boolean;
  text?: UserFacingText;
  response?: CommandResponse | undefined;
}

export type CommandHandler = (context: CommandContext) => Promise<CommandResult>;

export interface RoutedCommandResult extends CommandResult {
  metadata: ResolvedCommandMetadata;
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

  constructor(private readonly guard: CommandGuard = new CommandGuard()) {}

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
    this.handlers.set(commandKey(namespace, subcommand), {
      namespace: namespace.toLowerCase(),
      subcommand: subcommand.toLowerCase(),
      metadata: resolveCommandMetadata(metadata),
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

  async route(context: CommandContext): Promise<RoutedCommandResult> {
    const actor = context.actor ?? await resolveMessageActor(context.message, context.transport);
    const actorContext = {
      ...context,
      actor,
      message: messageWithActor(context.message, actor)
    };
    const { namespace, subcommand } = context.command;
    const registration =
      (subcommand ? this.handlers.get(commandKey(namespace, subcommand)) : undefined) ??
      this.handlers.get(commandKey(namespace, '*'));

    if (!registration) {
      return {
        metadata: resolveCommandMetadata(SYSTEM_SAME_CHAT),
        handled: false,
        response: { kind: 'text', text: 'Unknown command. Try /help.' }
      };
    }

    const decision = await this.guard.authorize(actorContext, registration.metadata);
    if (!decision.allowed) {
      return {
        metadata: registration.metadata,
        handled: true,
        response: decision.silent ? { kind: 'none' } : { kind: 'text', text: decision.reason ?? 'Not authorized.' }
      };
    }

    let result: CommandResult;
    try {
      result = await registration.handler({
        ...actorContext,
        scopeId: context.scopeId ?? decision.scopeId
      });
    } catch (error) {
      logger.error({
        error,
        command: `${registration.namespace}:${registration.subcommand}`,
        messageId: context.message.id
      }, 'Command handler failed');
      return {
        metadata: registration.metadata,
        handled: true,
        response: { kind: 'text', text: 'Command failed. Check the bot logs for details.' }
      };
    }
    return {
      ...result,
      metadata: registration.metadata,
      response: result.response ?? (result.text ? { kind: 'text', text: result.text } : undefined)
    };
  }
}

export function commandKey(namespace: string, subcommand: string): string {
  return `${namespace.toLowerCase()}:${subcommand.toLowerCase()}`;
}
