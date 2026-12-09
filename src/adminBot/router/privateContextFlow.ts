import { z } from 'zod';
import { FlowSessionStatus } from '@prisma/client';
import { FlowEngine, type FlowPromptLock } from '../flows/flowEngine';
import type { FlowDefinition, FlowState } from '../flows/flowTypes';
import { flowScopeSelection, withFlowScopeDisambiguation } from '../flows/scopeDisambiguation';
import { persistedFlowMessageSchema, restoreFlowMessage, serializeMessage } from './privateManagedTargetFlow';
import { messageActorSchema, type MessageActor } from '../../platform/identity/messageActor';
import type { TranslateFn } from '../../platform/i18n';
import type { NormalizedMessage } from '../../platform/transport/transportTypes';
import type { PrivateContext, PrivateContextResolver } from '../../platform/governance/units/privateContextResolver';

/**
 * Bot Profiles v2: when several of a person's private contexts could answer a private message for one plugin (say
 * "Walking club" and "Group 5"), the bot asks once which one they mean, remembers the answer for each plugin that
 * was waiting, and hands the waiting message to those plugins in the chosen context.
 */
export const PRIVATE_CONTEXT_FLOW_TYPE = 'core.private-context-choice.v1';
const STEP_ID = 'context';
const PROMPT_PURPOSE = `flow.${PRIVATE_CONTEXT_FLOW_TYPE}.${STEP_ID}`;

const contextSchema = z.object({
  key: z.string().min(1),
  source: z.enum(['GROUP', 'COMMUNITY', 'PRIVATE']),
  unitId: z.string().min(1),
  botProfileId: z.string().min(1),
  label: z.string().min(1)
});

const pendingSchema = z.object({
  pluginIds: z.array(z.string().min(1)).min(1),
  question: z.string().min(1),
  failedText: z.string().min(1),
  contexts: z.array(contextSchema).min(2),
  actor: messageActorSchema,
  message: persistedFlowMessageSchema
});
type Pending = z.infer<typeof pendingSchema>;

export interface PrivateContextFlowExecution {
  message: NormalizedMessage;
  actor: MessageActor;
  /** The plugins that were waiting for the answer. */
  pluginIds: string[];
  context: PrivateContext;
}

export class PrivateContextFlow {
  constructor(
    private readonly flowEngine: FlowEngine,
    private readonly contexts: Pick<PrivateContextResolver, 'remember'>,
    private readonly execute: (input: PrivateContextFlowExecution) => Promise<void>,
    private readonly fallbackT: TranslateFn
  ) {
    this.flowEngine.register(definition(fallbackT));
    this.flowEngine.registerPromptHandler(PROMPT_PURPOSE, (lock, transport) => this.handlePromptLock(lock, transport), { recoverLocked: true });
  }

  async ask(input: { message: NormalizedMessage; actor: MessageActor; pluginIds: readonly string[]; contexts: readonly PrivateContext[]; t: TranslateFn }): Promise<void> {
    const pending = pendingSchema.parse({
      pluginIds: input.pluginIds,
      question: input.t('core.privateContext.question'),
      failedText: input.t('core.router.commandFailed'),
      contexts: input.contexts,
      actor: input.actor,
      message: serializeMessage(input.message)
    });
    await this.flowEngine.startFlow({ definition: definition(input.t), message: input.message, initialData: { pending } });
  }

  private async handlePromptLock(lock: FlowPromptLock, transport: Parameters<FlowEngine['dispatchPromptLock']>[1]): Promise<boolean> {
    if (!lock.flowSessionId) return false;
    const snapshot = await this.flowEngine.getSessionSnapshot(lock.flowSessionId);
    if (!snapshot) return false;
    if (snapshot.flowType !== PRIVATE_CONTEXT_FLOW_TYPE || snapshot.status !== FlowSessionStatus.COMPLETED) {
      if (snapshot.flowType === PRIVATE_CONTEXT_FLOW_TYPE && snapshot.status === FlowSessionStatus.ACTIVE) return false;
      await this.flowEngine.acknowledgePromptLock(lock.flowPromptId);
      return true;
    }
    const pending = pendingFrom(snapshot.state);
    const chosen = pending && chosenContext(pending, snapshot.state);
    if (!pending || !chosen) {
      if (await this.flowEngine.acknowledgePromptLock(lock.flowPromptId)) {
        const chatId = pending?.message.chatId ?? snapshot.chatId;
        await transport?.sendText(chatId, pending?.failedText ?? this.fallbackT('core.router.commandFailed'), {
          idempotencyKey: `private-context:${lock.flowPromptId}:failed`
        });
      }
      return true;
    }
    // The plugin's handling may have effects: claim the lock first, so a crash loses the attempt but never repeats it.
    if (!await this.flowEngine.acknowledgePromptLock(lock.flowPromptId)) return true;
    const identityId = pending.actor.identityAddress?.identityId;
    // One answer serves every plugin that was waiting; each remembers it for itself.
    if (identityId) for (const pluginId of pending.pluginIds) await this.contexts.remember({ identityId, pluginId, context: chosen });
    await this.execute({ message: restoreFlowMessage(pending.message), actor: pending.actor, pluginIds: pending.pluginIds, context: chosen });
    return true;
  }
}

function definition(t: TranslateFn): FlowDefinition {
  const fallbackPrompt = t('core.privateContext.question');
  const base: FlowDefinition = {
    flowType: PRIVATE_CONTEXT_FLOW_TYPE,
    t,
    initialStepId: 'deferred-message',
    context: 'private',
    timeoutMinutes: 10,
    completionReply: false,
    steps: { 'deferred-message': { id: 'deferred-message', kind: 'text', prompt: fallbackPrompt, privateOnly: true } }
  };
  return withFlowScopeDisambiguation(base, {
    stepId: STEP_ID,
    prompt: fallbackPrompt,
    promptForState: (state) => pendingFrom(state)?.question ?? fallbackPrompt,
    choicesForState: (state) => (pendingFrom(state)?.contexts ?? []).map((context) => ({
      id: context.key, label: context.label, scopeIds: [context.unitId]
    })),
    terminal: true,
    privateOnly: true
  });
}

function pendingFrom(state: FlowState): Pending | undefined {
  const parsed = pendingSchema.safeParse(state.data.pending);
  return parsed.success ? parsed.data : undefined;
}

function chosenContext(pending: Pending, state: FlowState): PrivateContext | undefined {
  const selected = flowScopeSelection(definition(() => ''), state)?.choiceIds[0];
  return pending.contexts.find((context) => context.key === selected);
}
