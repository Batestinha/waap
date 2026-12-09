import type { PrivateContext } from './privateContextResolver';

/**
 * Bot Profiles v2 (user 12-09, "follow profiles"): in a private chat the assistant chooses among the person's profiles,
 * the way plugins do. A managed target (a group or community the bot manages) is offered once per profile the person
 * holds there, each checked with that profile's settings; targets the person holds no profile in (an admin's managed
 * groups) stay as the host's own check left them.
 *
 * Private-only contexts are not offered: who may use the assistant is checked against a group the bot manages.
 */
export interface AssistantTargetLike {
  id: string;
  scopeId: string;
  displayName: string;
  matchNames: string[];
}

export function assistantContexts(contexts: readonly PrivateContext[]): PrivateContext[] {
  return contexts.filter((context) => context.source !== 'PRIVATE');
}

export async function expandAssistantTargetsByProfile<T extends AssistantTargetLike>(input: {
  targets: readonly T[];
  contexts: readonly PrivateContext[];
  /** Whether the assistant may answer this person about the target under this profile. */
  usable: (target: T, context: PrivateContext) => Promise<boolean>;
}): Promise<Array<T & { botProfileId?: string | undefined }>> {
  const contexts = assistantContexts(input.contexts);
  const expanded: Array<T & { botProfileId?: string | undefined }> = [];
  for (const target of input.targets) {
    const mine = contexts.filter((context) => context.unitId === target.scopeId);
    if (!mine.length) {
      expanded.push(target);
      continue;
    }
    const usable: PrivateContext[] = [];
    for (const context of mine) if (await input.usable(target, context)) usable.push(context);
    if (usable.length === 1) {
      expanded.push({ ...target, botProfileId: usable[0]!.botProfileId });
      continue;
    }
    for (const context of usable) {
      expanded.push({
        ...target,
        id: `${target.id}#${context.botProfileId}`,
        displayName: context.label,
        matchNames: [...new Set([context.label, ...target.matchNames])],
        botProfileId: context.botProfileId
      });
    }
  }
  return expanded;
}

/** The person's remembered answer to "which one?" among the assistant's targets, if it names one of them. */
export function rememberedAssistantTarget<T extends AssistantTargetLike & { botProfileId?: string | undefined }>(
  targets: readonly T[], remembered: PrivateContext | undefined
): T | undefined {
  if (!remembered || remembered.source === 'PRIVATE') return undefined;
  return targets.find((target) => target.scopeId === remembered.unitId && target.botProfileId === remembered.botProfileId);
}

/** The context an answered target stands for, to remember the person's answer. */
export function contextForAssistantTarget(
  target: { scopeId: string; botProfileId?: string | undefined }, contexts: readonly PrivateContext[]
): PrivateContext | undefined {
  if (!target.botProfileId) return undefined;
  return assistantContexts(contexts).find((context) => context.unitId === target.scopeId && context.botProfileId === target.botProfileId);
}
