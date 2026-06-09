import type { ParsedCommand } from './commandParser';
import type { NormalizedMessage, TransportAdapter } from '../wa/transportTypes';

export interface CommandContext {
  message: NormalizedMessage;
  command: ParsedCommand;
  transport: TransportAdapter;
  scopeId?: string | undefined;
}

export interface CommandResult {
  handled: boolean;
  text?: string;
}

export type CommandHandler = (context: CommandContext) => Promise<CommandResult>;

export class CommandRouter {
  private readonly handlers = new Map<string, CommandHandler>();

  register(namespace: string, subcommand: string | '*', handler: CommandHandler): void {
    this.handlers.set(commandKey(namespace, subcommand), handler);
  }

  async route(context: CommandContext): Promise<CommandResult> {
    const { namespace, subcommand } = context.command;
    const handler =
      (subcommand ? this.handlers.get(commandKey(namespace, subcommand)) : undefined) ??
      this.handlers.get(commandKey(namespace, '*'));

    if (!handler) {
      return {
        handled: false,
        text: `Unknown command. Try /help.`
      };
    }

    return handler(context);
  }
}

export function commandKey(namespace: string, subcommand: string): string {
  return `${namespace.toLowerCase()}:${subcommand.toLowerCase()}`;
}
