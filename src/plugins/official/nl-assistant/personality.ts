import type { AssistantConfig } from '../../../platform/nlAssistant/config';
import type { AssistantModel } from '../../../platform/nlAssistant/model';
import { runAssistant, type AssistantRunResult } from '../../../platform/nlAssistant/assistant';
import { throwIfAborted } from '../../../platform/nlAssistant/cancellation';
import type { AssistantPersonalityStore } from '../../../platform/nlAssistant/personalityStore';
import { composedReply, eligibleReply, reflectionEvidence, replyParts, type PersonalityModelContext,
  type PersonalityTicket, type ReflectionInput } from '../../../platform/nlAssistant/personality';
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
interface ReplyInput {
  store?: AssistantPersonalityStore | undefined;
  botIdentityId?: string | undefined;
  scopeId: string;
  groupWid?: string | undefined;
  question: string;
  locale?: string | undefined;
  signal?: AbortSignal | undefined;
  result: AssistantRunResult;
  config: AssistantConfig;
  model: AssistantModel;
}
export async function personalizeReply(input: ReplyInput): Promise<{ text: string; ticket?: PersonalityTicket }> {
  const original = { text: input.result.text };
  const { store } = input;
  if (!store || !input.botIdentityId || !input.groupWid || !eligibleReply(input.result)) return original;
  const a = store.address(input.scopeId, input.groupWid, input.botIdentityId);
  if (!a) return original;
  try {
    const room = await store.room(a);
    if (!room || room.mode === 'PAUSED') return original;
    const ticket = { id: room.id, generation: room.generation };
    if (room.mode === 'REVIEW') return { ...original, ticket };
    const profile = await store.profile(a, room);
    if (!profile.moves.length && !profile.terms.length) return { ...original, ticket };
    const context = { mode: 'compose' as const, parts: replyParts(original.text), question: input.question, profile, locale: input.locale };
    const raw = await textOnly(input.model, input.config, context, input.signal);
    throwIfAborted(input.signal);
    const current = await store.room(a);
    if (current?.id !== room.id || current.generation !== room.generation) return original;
    if (JSON.stringify(profile) !== JSON.stringify(await store.profile(a, current))) return original;
    return { text: composedReply(context, raw, original.text), ticket };
  } catch (error) {
    throwIfAborted(input.signal);
    logger.warn({ errorName: error instanceof Error ? error.name : 'unknown' }, 'Assistant personality unavailable');
    return original;
  }
}
