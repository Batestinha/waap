import {
  selectPrivateManagedTargetPrefix,
  type PrivateManagedTarget
} from '../../adminBot/router/privateManagedTargetResolver';

export type PrivateAssistantManagedTargetSelection<T extends PrivateManagedTarget> =
  | { kind: 'selected'; target: T; question: string }
  | { kind: 'ambiguous'; targets: T[] }
  | { kind: 'platform-default' }
  | { kind: 'none' };

export function selectPrivateAssistantManagedTarget<T extends PrivateManagedTarget>(input: {
  targets: T[];
  text: string;
  preferPlatformDefault: boolean;
  continuationScopeId?: string | undefined;
}): PrivateAssistantManagedTargetSelection<T> {
  const explicit = selectPrivateManagedTargetPrefix(input.targets, input.text);
  if (explicit.kind === 'selected') {
    return {
      kind: 'selected',
      target: explicit.target as T,
      question: explicit.remainingText || input.text.trim()
    };
  }
  if (explicit.kind === 'ambiguous') {
    const selectedIds = new Set(explicit.targets.map((target) => target.id));
    return {
      kind: 'ambiguous',
      targets: input.targets.filter((target) => selectedIds.has(target.id))
    };
  }
  const continuation = input.targets.find((target) => target.scopeId === input.continuationScopeId);
  if (continuation) {
    return { kind: 'selected', target: continuation, question: input.text };
  }
  if (input.preferPlatformDefault) {
    return { kind: 'platform-default' };
  }
  if (input.targets.length === 1) {
    return { kind: 'selected', target: input.targets[0]!, question: input.text };
  }
  if (input.targets.length > 1) {
    return { kind: 'ambiguous', targets: input.targets };
  }
  return { kind: 'none' };
}
