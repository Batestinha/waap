import { z } from 'zod';
import { FlowSessionStatus } from '@prisma/client';
import { FlowEngine, type FlowPromptLock } from '../flows/flowEngine';
import type { FlowDefinition, FlowState } from '../flows/flowTypes';
import {
  flowScopeSelection,
  withFlowScopeDisambiguation
} from '../flows/scopeDisambiguation';
import { parseCommand, type ParsedCommand } from './commandParser';
import type { PrivateManagedTargetSelection } from './commandGuard';
import { messageActorSchema, type MessageActor } from '../../platform/identity/messageActor';
import type { TranslateFn } from '../../platform/i18n';
import type { NormalizedMessage } from '../../platform/transport/transportTypes';

export const PRIVATE_MANAGED_TARGET_FLOW_TYPE = 'core.command.private-managed-target.v2';
const PRIVATE_MANAGED_TARGET_STEP_ID = 'target';
const PRIVATE_MANAGED_TARGET_PROMPT_PURPOSE =
  `flow.${PRIVATE_MANAGED_TARGET_FLOW_TYPE}.${PRIVATE_MANAGED_TARGET_STEP_ID}`;

const persistedMentionSchema = z.object({
  wid: z.string().min(1),
  token: z.string(),
  start: z.number().int().nonnegative().optional(),
  length: z.number().int().nonnegative().optional()
});

const persistedReplySchema = z.object({
  messageId: z.string().min(1)
});

/** A message kept in a flow's state until the person answers. */
export const persistedFlowMessageSchema = z.object({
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
  replyTo: persistedReplySchema.optional(),
  mentions: z.array(persistedMentionSchema),
  context: z.enum(['private', 'group'])
});

const pendingSelectionSchema = z.object({
  commandBody: z.string().min(1),
  commandMentions: z.array(z.string().min(1)),
  question: z.string().min(1),
  commandFailedText: z.string().min(1),
  choices: z.array(z.object({
    id: z.string().min(1),
    label: z.string().min(1),
    scopeId: z.string().min(1)
  })).min(2),
  actor: messageActorSchema,
  message: persistedFlowMessageSchema
});

type PendingSelection = z.infer<typeof pendingSelectionSchema>;

export interface PrivateManagedTargetFlowStartInput {
  message: NormalizedMessage;
  actor: MessageActor;
  command: ParsedCommand;
  selection: PrivateManagedTargetSelection;
  t: TranslateFn;
}

export interface PrivateManagedTargetFlowExecutionInput {
  message: NormalizedMessage;
  actor: MessageActor;
  command: ParsedCommand;
  privateManagedTargetId: string;
  scopeId: string;
}

export class PrivateManagedTargetFlow {
  constructor(
    private readonly flowEngine: FlowEngine,
    private readonly execute: (input: PrivateManagedTargetFlowExecutionInput) => Promise<void>,
    private readonly fallbackT: TranslateFn
  ) {
    this.flowEngine.register(privateManagedTargetFlowDefinition(fallbackT));
    this.flowEngine.registerPromptHandler(
      PRIVATE_MANAGED_TARGET_PROMPT_PURPOSE,
      (lock, transport) => this.handlePromptLock(lock, transport),
      { recoverLocked: true }
    );
  }

  async start(input: PrivateManagedTargetFlowStartInput): Promise<void> {
    const pending = pendingSelectionSchema.parse({
      commandBody: input.command.rawBody,
      commandMentions: input.command.mentions,
      question: input.selection.question ?? input.t('core.guard.privateManagedTargetQuestion', {
        command: commandInvocationName(input.command)
      }),
      commandFailedText: input.t('core.router.commandFailed'),
      choices: input.selection.choices,
      actor: input.actor,
      message: serializeMessage(input.message)
    });

    await this.flowEngine.startFlow({
      definition: privateManagedTargetFlowDefinition(input.t),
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
    if (!snapshot) {
      return false;
    }
    if (snapshot.flowType !== PRIVATE_MANAGED_TARGET_FLOW_TYPE) {
      await this.flowEngine.acknowledgePromptLock(lock.flowPromptId);
      return true;
    }
    if (snapshot.status === FlowSessionStatus.ACTIVE) {
      return false;
    }
    if (snapshot.status !== FlowSessionStatus.COMPLETED) {
      await this.flowEngine.acknowledgePromptLock(lock.flowPromptId);
      return true;
    }
    const parsed = pendingSelectionSchema.safeParse(snapshot.state.data.pending);
    const selected = selectedTargetFromState(snapshot.state);
    if (!parsed.success || !selected) {
      const fallbackChatId = parsed.success ? parsed.data.message.chatId : snapshot.chatId;
      const fallbackText = parsed.success ? parsed.data.commandFailedText : this.fallbackT('core.router.commandFailed');
      if (!await this.flowEngine.acknowledgePromptLock(lock.flowPromptId)) {
        return true;
      }
      await transport?.sendText(fallbackChatId, fallbackText, {
        idempotencyKey: `private-managed-target:${lock.flowPromptId}:failed`
      });
      return true;
    }
    const command = parseCommand(parsed.data.commandBody, parsed.data.commandMentions);
    if (!command) {
      if (!await this.flowEngine.acknowledgePromptLock(lock.flowPromptId)) {
        return true;
      }
      await transport?.sendText(parsed.data.message.chatId, parsed.data.commandFailedText, {
        idempotencyKey: `private-managed-target:${lock.flowPromptId}:failed`
      });
      return true;
    }

    // The selected command may have non-idempotent effects. Claim the durable
    // lock before dispatch so a crash can lose this attempt, but can never
    // replay the command after any of those effects have happened.
    if (!await this.flowEngine.acknowledgePromptLock(lock.flowPromptId)) {
      return true;
    }
    await this.execute({
      message: restoreMessage(parsed.data),
      actor: parsed.data.actor,
      command,
      privateManagedTargetId: selected.id,
      scopeId: selected.scopeId
    });
    return true;
  }
}

function privateManagedTargetFlowDefinition(t: TranslateFn): FlowDefinition {
  const fallbackPrompt = t('core.guard.privateManagedTargetQuestion', { command: '' });
  const definition: FlowDefinition = {
    flowType: PRIVATE_MANAGED_TARGET_FLOW_TYPE,
    t,
    initialStepId: 'deferred-command',
    context: 'either',
    timeoutMinutes: 10,
    completionReply: false,
    steps: {
      'deferred-command': {
        id: 'deferred-command',
        kind: 'text',
        prompt: fallbackPrompt,
        privateOnly: true
      }
    }
  };
  return withFlowScopeDisambiguation(definition, {
    stepId: PRIVATE_MANAGED_TARGET_STEP_ID,
    prompt: fallbackPrompt,
    promptForState: (state) => pendingSelection(state)?.question ?? fallbackPrompt,
    choicesForState: (state) => (pendingSelection(state)?.choices ?? []).map((choice) => ({
      id: choice.id,
      label: choice.label,
      scopeIds: [choice.scopeId]
    })),
    terminal: true,
    privateOnly: false
  });
}

function pendingSelection(state: FlowState): PendingSelection | undefined {
  const parsed = pendingSelectionSchema.safeParse(state.data.pending);
  return parsed.success ? parsed.data : undefined;
}

function selectedTargetFromState(state: FlowState): PendingSelection['choices'][number] | undefined {
  const pending = pendingSelection(state);
  if (!pending) {
    return undefined;
  }
  const selectedId = flowScopeSelection(privateManagedTargetFlowDefinition(() => ''), state)?.choiceIds[0];
  return pending.choices.find((choice) => choice.id === selectedId);
}

function commandInvocationName(command: ParsedCommand): string {
  return `/${[
    command.namespace,
    command.subcommand
  ].filter((value): value is string => Boolean(value)).join(' ')}`;
}

export function serializeMessage(message: NormalizedMessage): z.infer<typeof persistedFlowMessageSchema> {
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
    context: message.context
  };
}

function restoreMessage(pending: PendingSelection): NormalizedMessage {
  return restoreFlowMessage(pending.message);
}

export function restoreFlowMessage(message: z.infer<typeof persistedFlowMessageSchema>): NormalizedMessage {
  return { ...message, timestamp: new Date(message.timestamp) };
}
