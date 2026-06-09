import type { ParsedCommand } from './commandParser';
import type { NormalizedMessage, TransportAdapter } from '../wa/transportTypes';
import { CommandGuard } from './commandGuard';
import {
  resolveCommandMetadata,
  SYSTEM_SAME_CHAT,
  type CommandMetadata,
  type ResolvedCommandMetadata
} from './commandMetadata';
import type { CommandResponse } from './responseDispatcher';

export interface CommandContext {
  message: NormalizedMessage;
  command: ParsedCommand;
  transport: TransportAdapter;
  scopeId?: string | undefined;
}

export interface CommandResult {
  handled: boolean;
  text?: string;
  response?: CommandResponse | undefined;
}

export type CommandHandler = (context: CommandContext) => Promise<CommandResult>;

export interface RoutedCommandResult extends CommandResult {
  metadata: ResolvedCommandMetadata;
}

interface CommandRegistration {
  metadata: ResolvedCommandMetadata;
  handler: CommandHandler;
}

export class CommandRouter {
  private readonly handlers = new Map<string, CommandRegistration>();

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
      metadata: resolveCommandMetadata(metadata),
      handler
    });
  }

  async route(context: CommandContext): Promise<RoutedCommandResult> {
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

    const decision = await this.guard.authorize(context, registration.metadata);
    if (!decision.allowed) {
      return {
        metadata: registration.metadata,
        handled: true,
        response: decision.silent ? { kind: 'none' } : { kind: 'text', text: decision.reason ?? 'Not authorized.' }
      };
    }

    const result = await registration.handler({
      ...context,
      scopeId: context.scopeId ?? decision.scopeId
    });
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
