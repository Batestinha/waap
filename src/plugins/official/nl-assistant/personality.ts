import type { AssistantConfig } from '../../../platform/nlAssistant/config';
import type { AssistantModel } from '../../../platform/nlAssistant/model';
import { runAssistant, type AssistantRunResult } from '../../../platform/nlAssistant/assistant';
import { throwIfAborted } from '../../../platform/nlAssistant/cancellation';
import type { AssistantPersonalityStore } from '../../../platform/nlAssistant/personalityStore';
import { composedReply, eligibleReply, learnedProfile, reflectionEvidence, replyParts, type PersonalityModelContext,
  type PersonalityTicket, type ReflectionInput } from '../../../platform/nlAssistant/personality';
import type { AssistantReplyAudience } from '../../../platform/nlAssistant/replyStyle';
import { logger } from '../../../platform/logging/logger';

async function textOnly(model: AssistantModel, config: AssistantConfig, context: PersonalityModelContext, signal?: AbortSignal) {
  const question = context.mode === 'compose' ? context.question : context.feedback;
  const result = await runAssistant({ question, model, config, context, tools: [], history: [], maxSteps: 1, signal,
    modelTurnTimeoutMs: Math.min(config.model.turnTimeoutSeconds * 1000, context.mode === 'compose' ? 12000 : 30000),
    executeTool: async () => { throw new Error('Personality processing has no tool access'); } });
  return result.kind === 'final' ? result.text : '';
}
export async function interpretFeedback(input: ReflectionInput, model: AssistantModel, config: AssistantConfig) {
  const raw = await textOnly(model, config, { mode: 'reflect', ...input });
  return reflectionEvidence(raw, input);
}
export function assistantReplyAudience(input: {
  chatId: string; chatSurface: 'group' | 'private'; context: string;
  plane: 'managed_group' | 'platform_admin' | 'personal'; groupWid?: string | undefined; actorIdentityId: string;
}): AssistantReplyAudience | undefined {
  if (input.plane === 'personal') return;
  if (input.chatSurface === 'private' && input.context === 'private') return { memberIdentityId: input.actorIdentityId };
  if (input.plane === 'managed_group' && input.chatSurface === 'group' && input.groupWid === input.chatId) {
    return { groupWid: input.groupWid };
  }
  return undefined;
}

interface ReplyInput {
  humour?: { keepSerious: boolean } | undefined;
  store?: AssistantPersonalityStore | undefined;
  botIdentityId?: string | undefined;
  scopeId: string;
  audience: AssistantReplyAudience;
  question: string;
  locale?: string | undefined;
  signal?: AbortSignal | undefined;
  result: AssistantRunResult;
  config: AssistantConfig;
  model: AssistantModel;
}
export async function personalizeReply(input: ReplyInput): Promise<{ text: string; ticket?: PersonalityTicket }> {
  const original = { text: input.result.text };
  const { store, botIdentityId, scopeId, audience } = input;
  if (!store || !botIdentityId || !eligibleReply(input.result)) return original;
  const address = 'groupWid' in audience ? await store.address(scopeId, audience.groupWid, botIdentityId) : undefined;
  const read = () => 'memberIdentityId' in audience ? store.memberProfile(scopeId, audience.memberIdentityId, botIdentityId)
    : address ? store.groupProfile(address) : undefined;
  try {
    const room = await read();
    if (!room || room.mode === 'PAUSED') return original;
    // Only group replies get a feedback receipt. A private conversation can use the profile but cannot train it.
    const receipt = address ? { ticket: { id: room.id, generation: room.generation } } : {};
    if (room.mode === 'REVIEW' || input.humour?.keepSerious) return { ...original, ...receipt };
    const profile = learnedProfile(room.summary);
    if (!profile.moves.length && !profile.terms.length) return { ...original, ...receipt };
    const context = { mode: 'compose' as const, parts: replyParts(original.text), question: input.question, profile, locale: input.locale };
    const raw = await textOnly(input.model, input.config, context, input.signal);
    throwIfAborted(input.signal);
    const current = await read();
    if (current?.id !== room.id || current.generation !== room.generation) return original;
    if (JSON.stringify(profile) !== JSON.stringify(learnedProfile(current.summary))) return original;
    return { text: composedReply(context, raw, original.text), ...receipt };
  } catch (error) {
    throwIfAborted(input.signal);
    logger.warn({ errorName: error instanceof Error ? error.name : 'unknown' }, 'Assistant personality unavailable');
    return original;
  }
}
