import { FlowSessionStatus } from '@prisma/client';
import { z } from 'zod';
import { FlowEngine, type FlowPromptLock } from '../../adminBot/flows/flowEngine';
import type { FlowDefinition, FlowState } from '../../adminBot/flows/flowTypes';
import { flowScopeSelection, withFlowScopeDisambiguation } from '../../adminBot/flows/scopeDisambiguation';
import { messageActorSchema, type MessageActor } from '../../platform/identity/messageActor';
import type { TranslateFn } from '../../platform/i18n';
import type { NormalizedMessage } from '../../platform/transport/transportTypes';

export const PRIVATE_ASSISTANT_SCOPE_FLOW_TYPE = 'core.assistant.private-scope.v1';
const SCOPE_STEP_ID = 'scope';
const PROMPT_PURPOSE = `flow.${PRIVATE_ASSISTANT_SCOPE_FLOW_TYPE}.${SCOPE_STEP_ID}`;

const pendingSchema = z.object({
  text: z.string().min(1),
  question: z.string().min(1),
  failedText: z.string().min(1),
  choices: z.array(z.object({
    id: z.string().min(1),
    label: z.string().min(1),
    scopeId: z.string().min(1)
  }).strict()).min(2),
  actor: messageActorSchema,
  message: z.object({
    id: z.string().min(1),
    chatId: z.string().min(1),
    authorWid: z.string().min(1),
    senderWid: z.string().min(1),
    senderDisplayName: z.string().optional(),
    fromMe: z.boolean(),
    timestamp: z.string().datetime(),
    type: z.string().min(1),
    body: z.string(),
    hasMedia: z.boolean(),
    media: z.object({
      filename: z.string().optional(),
      mimeType: z.string().optional(),
      sizeBytes: z.number().nonnegative().optional(),
      width: z.number().nonnegative().optional(),
      height: z.number().nonnegative().optional(),
      durationSeconds: z.number().nonnegative().optional()
    }).optional(),
    links: z.array(z.object({
      raw: z.string(),
      url: z.string(),
      hostname: z.string().optional()
    })),
    replyTo: z.object({ messageId: z.string().min(1) }).optional(),
    mentions: z.array(z.object({
      wid: z.string().min(1),
      token: z.string(),
      start: z.number().int().nonnegative().optional(),
      length: z.number().int().nonnegative().optional()
    })),
    context: z.literal('private')
  }).strict()
}).strict();

type Pending = z.infer<typeof pendingSchema>;

export interface PrivateAssistantScopeFlowStartInput {
  message: NormalizedMessage;
  actor: MessageActor;
  text: string;
  question: string;
  failedText: string;
  choices: Array<{ id: string; label: string; scopeId: string }>;
  t: TranslateFn;
}

export interface PrivateAssistantScopeFlowExecutionInput {
  message: NormalizedMessage;
  actor: MessageActor;
  text: string;
  targetId: string;
  scopeId: string;
}

export class PrivateAssistantScopeFlow {
  constructor(
    private readonly flowEngine: FlowEngine,
    private readonly execute: (input: PrivateAssistantScopeFlowExecutionInput) => Promise<void>,
    private readonly fallbackT: TranslateFn
  ) {
    this.flowEngine.register(definition(fallbackT));
    this.flowEngine.registerPromptHandler(
      PROMPT_PURPOSE,
      (lock, transport) => this.handlePromptLock(lock, transport),
      { recoverLocked: true }
    );
  }

  async start(input: PrivateAssistantScopeFlowStartInput): Promise<void> {
    if (input.message.context !== 'private') {
      throw new Error('Private assistant scope selection requires a private chat.');
    }
    const pending = pendingSchema.parse({
      text: input.text,
      question: input.question,
      failedText: input.failedText,
      choices: input.choices,
      actor: input.actor,
      message: serializeMessage(input.message)
    });
    await this.flowEngine.startFlow({
      definition: definition(input.t),
      message: input.message,
      initialData: { pending }
    });
  }

  private async handlePromptLock(
    lock: FlowPromptLock,
    transport: Parameters<FlowEngine['dispatchPromptLock']>[1]
  ): Promise<boolean> {
    if (!lock.flowSessionId) {
      return false;
    }
    const snapshot = await this.flowEngine.getSessionSnapshot(lock.flowSessionId);
    if (!snapshot || snapshot.flowType !== PRIVATE_ASSISTANT_SCOPE_FLOW_TYPE) {
      return false;
    }
    if (snapshot.status === FlowSessionStatus.ACTIVE) {
      return false;
    }
    if (snapshot.status !== FlowSessionStatus.COMPLETED) {
      await this.flowEngine.acknowledgePromptLock(lock.flowPromptId);
      return true;
    }
    const pending = pendingForState(snapshot.state);
    const selected = selectedChoice(snapshot.state);
    if (!pending || !selected) {
      if (!await this.flowEngine.acknowledgePromptLock(lock.flowPromptId)) {
        return true;
      }
      await transport?.sendText(snapshot.chatId, pending?.failedText ?? this.fallbackT('core.router.commandFailed'), {
        idempotencyKey: `private-assistant-scope:${lock.flowPromptId}:failed`
      });
      return true;
    }
    if (!await this.flowEngine.acknowledgePromptLock(lock.flowPromptId)) {
      return true;
    }
    await this.execute({
      message: restoreMessage(pending),
      actor: pending.actor,
      text: pending.text,
      targetId: selected.id,
      scopeId: selected.scopeId
    });
    return true;
  }
}

function definition(t: TranslateFn): FlowDefinition {
  const base: FlowDefinition = {
    flowType: PRIVATE_ASSISTANT_SCOPE_FLOW_TYPE,
    t,
    initialStepId: 'assistant',
    context: 'private',
    timeoutMinutes: 10,
    completionReply: false,
    steps: {
      assistant: {
        id: 'assistant',
        kind: 'text',
        prompt: t('official.nl-assistant.privateTargetQuestion'),
        privateOnly: true
      }
    }
  };
  return withFlowScopeDisambiguation(base, {
    stepId: SCOPE_STEP_ID,
    prompt: t('official.nl-assistant.privateTargetQuestion'),
    promptForState: (state) => pendingForState(state)?.question ?? t('official.nl-assistant.privateTargetQuestion'),
    choicesForState: (state) => (pendingForState(state)?.choices ?? []).map((choice) => ({
      id: choice.id,
      label: choice.label,
      scopeIds: [choice.scopeId]
    })),
    terminal: true,
    privateOnly: true
  });
}

function pendingForState(state: FlowState): Pending | undefined {
  const parsed = pendingSchema.safeParse(state.data.pending);
  return parsed.success ? parsed.data : undefined;
}

function selectedChoice(state: FlowState): Pending['choices'][number] | undefined {
  const pending = pendingForState(state);
  const selectedId = flowScopeSelection(definition(() => ''), state)?.choiceIds[0];
  return pending?.choices.find((choice) => choice.id === selectedId);
}

function serializeMessage(message: NormalizedMessage): Pending['message'] {
  return {
    id: message.id,
    chatId: message.chatId,
    authorWid: message.authorWid,
    senderWid: message.senderWid,
    ...(message.senderDisplayName ? { senderDisplayName: message.senderDisplayName } : {}),
    fromMe: message.fromMe,
    timestamp: message.timestamp.toISOString(),
    type: message.type,
    body: message.body,
    hasMedia: message.hasMedia,
    ...(message.media ? { media: message.media } : {}),
    links: message.links,
    ...(message.replyTo ? { replyTo: { messageId: message.replyTo.messageId } } : {}),
    mentions: message.mentions,
    context: 'private'
  };
}

function restoreMessage(pending: Pending): NormalizedMessage {
  return { ...pending.message, timestamp: new Date(pending.message.timestamp) };
}
