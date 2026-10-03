import type { ParsedCommand } from './commandParser';

export interface CommandRouteIdentity {
  namespace: string;
  subcommand: string;
}

export function commandRouteCandidates(command: ParsedCommand): CommandRouteIdentity[] {
  return [
    ...(command.subcommand ? [{ namespace: command.namespace, subcommand: command.subcommand }] : []),
    { namespace: command.namespace, subcommand: '*' }
  ];
}

export function resolveCommandRoute<T extends CommandRouteIdentity>(
  commands: readonly T[],
  command: ParsedCommand
): T | undefined {
  for (const candidate of commandRouteCandidates(command)) {
    const match = commands.find((registered) => sameCommandRoute(registered, candidate));
    if (match) {
      return match;
    }
  }
  return undefined;
}

export function sameCommandRoute(
  left: CommandRouteIdentity,
  right: CommandRouteIdentity
): boolean {
  return left.namespace === right.namespace && left.subcommand === right.subcommand;
}
