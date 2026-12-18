import type { ParsedCommand } from './command-parser';
import type {
  CommandTargetFallback,
  CommandTargetKind,
  CommandTargetSpec,
  ResolvedCommandMetadata
} from './command-metadata';
import type { NormalizedMessage } from './transport';
import type { MessageParams } from './i18n';

export type CommandTargetSource =
  | 'flag'
  | 'position'
  | 'mention'
  | 'current_scope'
  | 'current_group'
  | 'sender';

export interface ResolvedCommandTarget {
  kind: CommandTargetKind;
  name: string;
  id: string;
  source: CommandTargetSource;
  raw?: string | undefined;
  dbId?: string | undefined;
}

export type ResolvedCommandTargets = Record<string, ResolvedCommandTarget | undefined>;

export type CommandTargetResolution =
  | {
      ok: true;
      targets: ResolvedCommandTargets;
      remainingArgs: string[];
    }
  | {
      ok: false;
      reason: string;
      reasonKey?: string | undefined;
      reasonParams?: MessageParams | undefined;
      targets: ResolvedCommandTargets;
      remainingArgs: string[];
    };

export interface ResolveCommandTargetsInput {
  metadata: ResolvedCommandMetadata;
  command: ParsedCommand;
  message: NormalizedMessage;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
}

interface PositionalArg {
  value: string;
  originalIndex: number;
}

export function resolveCommandTargets(input: ResolveCommandTargetsInput): CommandTargetResolution {
  const specs = input.metadata.targets ?? [];
  if (specs.length === 0) {
    return { ok: true, targets: {}, remainingArgs: input.command.args };
  }

  const knownFlags = flagsForSpecs(specs);
  const parsedArgs = splitTargetFlags(input.command.args, knownFlags);
  const targets: ResolvedCommandTargets = {};
  const consumedPositions = new Set<number>();

  for (const spec of specs) {
    const targetName = spec.name ?? spec.kind;
    const flagValue = valueFromFlags(spec, parsedArgs.flagValues);
    if (flagValue !== undefined) {
      targets[targetName] = buildTarget(spec, targetName, flagValue, 'flag');
      continue;
    }

    if (spec.mention && input.command.mentions[0]) {
      targets[targetName] = buildTarget(spec, targetName, input.command.mentions[0], 'mention');
      continue;
    }

    if (spec.position !== undefined) {
      const candidate = parsedArgs.positional[spec.position];
      if (candidate) {
        consumedPositions.add(candidate.originalIndex);
        targets[targetName] = buildTarget(spec, targetName, candidate.value, 'position');
        continue;
      }
    }

    const fallback = resolveFallback(input, spec, targetName);
    if (fallback) {
      targets[targetName] = fallback;
      continue;
    }

    if (spec.required) {
      const missing = missingTargetReason(spec, targetName);
      return {
        ok: false,
        reason: missing.reason,
        reasonKey: missing.reasonKey,
        reasonParams: missing.reasonParams,
        targets,
        remainingArgs: remainingArgs(input.command.args, parsedArgs.consumedArgIndexes, consumedPositions)
      };
    }
  }

  return {
    ok: true,
    targets,
    remainingArgs: remainingArgs(input.command.args, parsedArgs.consumedArgIndexes, consumedPositions)
  };
}

function flagsForSpecs(specs: readonly CommandTargetSpec[]): Set<string> {
  const flags = new Set<string>();
  for (const spec of specs) {
    for (const flag of toArray(spec.flag)) {
      flags.add(normalizeFlag(flag));
    }
  }
  return flags;
}

function splitTargetFlags(args: string[], knownFlags: Set<string>): {
  flagValues: Map<string, string | undefined>;
  consumedArgIndexes: Set<number>;
  positional: PositionalArg[];
} {
  const flagValues = new Map<string, string | undefined>();
  const consumedArgIndexes = new Set<number>();
  const positional: PositionalArg[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (!arg.startsWith('--') || arg === '--') {
      positional.push({ value: arg, originalIndex: index });
      continue;
    }

    const [rawFlag, inlineValue] = splitFlag(arg);
    const normalizedFlag = normalizeFlag(rawFlag);
    if (!knownFlags.has(normalizedFlag)) {
      positional.push({ value: arg, originalIndex: index });
      continue;
    }

    consumedArgIndexes.add(index);
    if (inlineValue !== undefined) {
      flagValues.set(normalizedFlag, inlineValue);
      continue;
    }

    const next = args[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      consumedArgIndexes.add(index + 1);
      flagValues.set(normalizedFlag, next);
      index += 1;
      continue;
    }

    flagValues.set(normalizedFlag, undefined);
  }

  return { flagValues, consumedArgIndexes, positional };
}

function splitFlag(arg: string): [string, string | undefined] {
  const separator = arg.indexOf('=');
  if (separator < 0) {
    return [arg, undefined];
  }
  return [arg.slice(0, separator), arg.slice(separator + 1)];
}

function valueFromFlags(
  spec: CommandTargetSpec,
  flagValues: Map<string, string | undefined>
): string | undefined {
  for (const flag of toArray(spec.flag)) {
    const value = flagValues.get(normalizeFlag(flag));
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function resolveFallback(
  input: ResolveCommandTargetsInput,
  spec: CommandTargetSpec,
  targetName: string
): ResolvedCommandTarget | undefined {
  for (const fallback of toArray(spec.fallback)) {
    const target = targetFromFallback(input, spec, targetName, fallback);
    if (target) {
      return target;
    }
  }
  return undefined;
}

function targetFromFallback(
  input: ResolveCommandTargetsInput,
  spec: CommandTargetSpec,
  targetName: string,
  fallback: CommandTargetFallback
): ResolvedCommandTarget | undefined {
  switch (fallback) {
    case 'current_scope':
      return input.scopeId
        ? buildTarget(spec, targetName, input.scopeId, 'current_scope')
        : undefined;
    case 'current_group': {
      const groupWid = input.groupWid ?? (input.message.context === 'group' ? input.message.chatId : undefined);
      return groupWid
        ? {
            ...buildTarget(spec, targetName, groupWid, 'current_group'),
            ...(input.groupId ? { dbId: input.groupId } : {})
          }
        : undefined;
    }
    case 'sender':
      return input.message.senderWid
        ? buildTarget(spec, targetName, input.message.senderWid, 'sender')
        : undefined;
  }
}

function buildTarget(
  spec: CommandTargetSpec,
  targetName: string,
  value: string,
  source: CommandTargetSource
): ResolvedCommandTarget {
  return {
    kind: spec.kind,
    name: targetName,
    id: value,
    source,
    raw: value
  };
}

function remainingArgs(
  args: string[],
  consumedArgIndexes: Set<number>,
  consumedPositions: Set<number>
): string[] {
  return args.filter((_, index) => !consumedArgIndexes.has(index) && !consumedPositions.has(index));
}

function missingTargetReason(spec: CommandTargetSpec, targetName: string): {
  reason: string;
  reasonKey: string;
  reasonParams: MessageParams;
} {
  const flag = toArray(spec.flag)[0];
  if (flag) {
    const normalizedFlag = normalizeFlag(flag);
    return {
      reason: `Missing required ${targetName} target. Supply --${normalizedFlag} <${targetName}>.`,
      reasonKey: 'core.guard.missingRequiredTargetWithFlag',
      reasonParams: { targetName, flag: normalizedFlag }
    };
  }
  return {
    reason: `Missing required ${targetName} target.`,
    reasonKey: 'core.guard.missingRequiredTarget',
    reasonParams: { targetName }
  };
}

function normalizeFlag(flag: string): string {
  return flag.replace(/^--/, '');
}

function toArray<T>(value: T | readonly T[] | undefined): T[] {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? Array.from(value as readonly T[]) : [value as T];
}
