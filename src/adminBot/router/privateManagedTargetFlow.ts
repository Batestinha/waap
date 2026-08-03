import { z } from 'zod';
import { FlowSessionStatus } from '@prisma/client';
import { FlowEngine, type FlowPromptLock } from '../flows/flowEngine';
import type { FlowDefinition, FlowState } from '../flows/flowTypes';
import { parseCommand, type ParsedCommand } from './commandParser';
import type { PrivateManagedTargetSelection } from './commandGuard';
import type { MessageActor } from '../../platform/identity/messageActor';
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

const pendingSelectionSchema = z.object({
  commandBody: z.string().min(1),
  commandMentions: z.array(z.string().min(1)),
  question: z.string().min(1),
  commandFailedText: z.string().min(1),
  choices: z.array(z.object({
    id: z.string().min(1),
    label: z.string().min(1)
  })).min(2),
  actor: z.object({
    wid: z.string().min(1),
    aliases: z.array(z.string().min(1)).min(1),
    fromMe: z.boolean()
  }),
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
    replyTo: persistedReplySchema.optional(),
    mentions: z.array(persistedMentionSchema),
    context: z.enum(['private', 'group'])
  })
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
    if (input.message.context !== 'private') {
      throw new Error('Private managed target selection requires a private chat.');
    }
    const pending = pendingSelectionSchema.parse({
      commandBody: input.command.rawBody,
      commandMentions: input.command.mentions,
      question: input.t('core.guard.privateManagedTargetQuestion', {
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
    const selectedTargetId = selectedTargetIdFromState(snapshot.state);
    if (!parsed.success || !selectedTargetId) {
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
      privateManagedTargetId: selectedTargetId
    });
    return true;
  }
}

function privateManagedTargetFlowDefinition(t: TranslateFn): FlowDefinition {
  const fallbackPrompt = t('core.guard.privateManagedTargetQuestion', { command: '' });
  return {
    flowType: PRIVATE_MANAGED_TARGET_FLOW_TYPE,
    t,
    initialStepId: PRIVATE_MANAGED_TARGET_STEP_ID,
    context: 'private',
    timeoutMinutes: 10,
    completionReply: false,
    steps: {
      [PRIVATE_MANAGED_TARGET_STEP_ID]: {
        id: PRIVATE_MANAGED_TARGET_STEP_ID,
        kind: 'choice',
        prompt: fallbackPrompt,
        promptForState: (state) => pendingSelection(state)?.question ?? fallbackPrompt,
        optionsForState: (state) => (pendingSelection(state)?.choices ?? []).map((choice) => ({
          label: choice.label,
          value: choice.id
        })),
        minSelections: 1,
        maxSelections: 1,
        privateOnly: true
      }
    }
  };
}

function pendingSelection(state: FlowState): PendingSelection | undefined {
  const parsed = pendingSelectionSchema.safeParse(state.data.pending);
  return parsed.success ? parsed.data : undefined;
}

function selectedTargetIdFromState(state: FlowState): string | undefined {
  const value = state.data[PRIVATE_MANAGED_TARGET_STEP_ID];
  if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== 'string') {
    return undefined;
  }
  return value[0];
}

function commandInvocationName(command: ParsedCommand): string {
  return `/${[
    command.namespace,
    command.subcommand
  ].filter((value): value is string => Boolean(value)).join(' ')}`;
}

function serializeMessage(message: NormalizedMessage): PendingSelection['message'] {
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
  return {
    ...pending.message,
    timestamp: new Date(pending.message.timestamp)
  };
}
