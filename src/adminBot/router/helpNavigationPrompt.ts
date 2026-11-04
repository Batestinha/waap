import { Buffer } from 'node:buffer';
import { PollSelectionRule } from '@prisma/client';
import { z } from 'zod';
import type { FlowEngine, FlowPromptLock, FlowPromptPromptInput } from '../flows/flowEngine';
import { FLOW_PROMPT_RECONCILE_DELAYS_MS } from '../flows/flowPromptManager';
import { runtimeBoundPromptSubjectType } from '../flows/runtimeBoundPrompt';
import {
  requireStableIdentityAddress,
  type MessageActor
} from '../../platform/identity/messageActor';
import type { StableIdentityAddressResolution } from '../../platform/identity/identityAddressService';
import type { TranslateFn } from '../../platform/i18n';
import type { NormalizedMessage } from '../../platform/transport/transportTypes';
import type { ParsedCommand } from './commandParser';
import { parseCommand } from './commandParser';
import type { HelpNavigationPage } from './helpRenderer';

export const HELP_NAVIGATION_PROMPT_PURPOSE = 'core.help.navigation';
const HELP_NAVIGATION_SUBJECT_TYPE = 'HelpNavigation';
const HELP_NAVIGATION_TIMEOUT_MS = 10 * 60_000;

const helpNavigationSubjectSchema = z.object({
  version: z.literal(2),
  runtimeBindingId: z.string().min(1),
  chatId: z.string().min(1),
  context: z.enum(['private', 'group']),
  actorIdentityId: z.string().min(1),
  actorWid: z.string().min(1),
  actorFromMe: z.boolean(),
  privateManagedTargetId: z.string().min(1).optional(),
  commandFailedText: z.string().min(1)
});

type HelpNavigationSubject = z.infer<typeof helpNavigationSubjectSchema>;

export interface HelpNavigationPromptStartInput {
  message: NormalizedMessage;
  actor: MessageActor;
  page: HelpNavigationPage;
  t: TranslateFn;
  privateManagedTargetId?: string | undefined;
}

export interface HelpNavigationPromptExecutionInput {
  message: NormalizedMessage;
  actor: MessageActor;
  command: ParsedCommand;
  privateManagedTargetId?: string | undefined;
}

export class HelpNavigationPrompt {
  private readonly subjectType: string;
  private readonly reconciliationTimers = new Map<string, Set<ReturnType<typeof setTimeout>>>();
  private readonly lockDispatches = new Map<string, Promise<boolean>>();
  private readonly subjectLockDispatches = new Map<string, {
    flowPromptId: string;
    dispatch: Promise<boolean>;
  }>();
  private readonly supersededFlowPromptIds = new Set<string>();

  constructor(
    private readonly flowEngine: FlowEngine,
    private readonly execute: (input: HelpNavigationPromptExecutionInput) => Promise<void>,
    private readonly runtimeBindingId: string,
    private readonly resolveStableIdentityById: (identityId: string) => Promise<StableIdentityAddressResolution>
  ) {
    this.subjectType = runtimeBoundPromptSubjectType({
      runtimeBindingId,
      subjectType: HELP_NAVIGATION_SUBJECT_TYPE,
      reconciliation: 'local'
    });
    // A help menu must never trap the chat: a typed command runs, the menu stays open until it expires or /cancel.
    this.flowEngine.registerPromptHandler(HELP_NAVIGATION_PROMPT_PURPOSE, (lock, transport) =>
      this.handlePromptLock(lock, transport), { commandsPassThrough: true }
    );
  }

  async start(input: HelpNavigationPromptStartInput): Promise<void> {
    const actorAddress = requireStableIdentityAddress(input.actor);
    const subject = helpNavigationSubjectSchema.parse({
      version: 2,
      runtimeBindingId: this.runtimeBindingId,
      chatId: input.message.chatId,
      context: input.message.context,
      actorIdentityId: actorAddress.identityId,
      actorWid: actorAddress.canonicalWid,
      actorFromMe: input.actor.fromMe,
      ...(input.privateManagedTargetId
        ? { privateManagedTargetId: input.privateManagedTargetId }
        : {}),
      commandFailedText: input.t('core.router.commandFailed')
    });
    const subjectId = encodeSubject(subject);
    const continuationFlowPromptId = navigationParentFlowPromptId(input.message.id);
    if (
      continuationFlowPromptId &&
      this.supersededFlowPromptIds.has(continuationFlowPromptId)
    ) {
      return;
    }
    const pendingDispatch = continuationFlowPromptId
      ? undefined
      : this.subjectLockDispatches.get(subjectId);
    if (pendingDispatch) {
      this.supersededFlowPromptIds.add(pendingDispatch.flowPromptId);
    }
    await this.flowEngine.cancelPromptBySubject({
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectId,
      ...(continuationFlowPromptId ? {} : { includeLocked: true })
    });
    if (pendingDispatch) {
      await pendingDispatch.dispatch.catch(() => undefined);
      await this.flowEngine.cancelPromptBySubject({
        purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
        subjectId,
        includeLocked: true
      });
    }
    const recipientWid = actorAddress.deliveryChatId;
    const promptInput: FlowPromptPromptInput = {
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: this.subjectType,
      subjectId,
      question: input.page.question,
      options: input.page.choices.map((choice) => ({
        id: choice.query,
        label: choice.label
      })),
      recipientWids: [recipientWid],
      eligibleVoterIdentityIds: [actorAddress.identityId],
      selectionRule: PollSelectionRule.SINGLE,
      ...(input.message.context === 'group' ? { presentation: 'text' as const } : {}),
      combineTextEntries: true,
      announceLock: false,
      scheduleReconciliation: false,
      expiresAt: new Date(Date.now() + HELP_NAVIGATION_TIMEOUT_MS),
      t: input.t
    };
    let prompt;
    try {
      prompt = await this.flowEngine.promptChoice(promptInput);
    } catch (error) {
      if (input.message.context !== 'private') {
        throw error;
      }
      await this.flowEngine.cancelPromptBySubject({
        purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
        subjectId
      });
      prompt = await this.flowEngine.promptChoice({
        ...promptInput,
        presentation: 'text'
      });
    }
    if (prompt.hasPollMessages) {
      this.scheduleLocalReconciliation(prompt.flowPromptId);
    }
  }

  async recoverPending(): Promise<number> {
    const lockedPrompts = await this.flowEngine.listLockedPromptLocks({
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: this.subjectType
    });
    let dispatched = 0;
    for (const lock of lockedPrompts) {
      try {
        if (await this.flowEngine.dispatchPromptLock(lock)) {
          dispatched += 1;
        }
      } catch {
        this.scheduleLocalReconciliation(lock.flowPromptId);
      }
    }

    const promptIds = await this.flowEngine.listOpenPromptIds({
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: this.subjectType,
      messageKind: 'poll'
    });
    for (const flowPromptId of promptIds) {
      let promptDispatches = 0;
      try {
        promptDispatches = await this.reconcileAndDispatch(flowPromptId);
      } catch {
        this.scheduleLocalReconciliation(flowPromptId);
        continue;
      }
      dispatched += promptDispatches;
      if (promptDispatches === 0) {
        this.scheduleLocalReconciliation(flowPromptId);
      }
    }
    return dispatched;
  }

  private async handlePromptLock(
    lock: FlowPromptLock,
    transport: Parameters<FlowEngine['dispatchPromptLock']>[1]
  ): Promise<boolean> {
    if (lock.subjectType !== this.subjectType) {
      return false;
    }
    const existing = this.lockDispatches.get(lock.flowPromptId);
    if (existing) {
      return existing;
    }
    const dispatch = this.dispatchOwnedPromptLock(lock, transport);
    this.lockDispatches.set(lock.flowPromptId, dispatch);
    if (lock.subjectId) {
      this.subjectLockDispatches.set(lock.subjectId, {
        flowPromptId: lock.flowPromptId,
        dispatch
      });
    }
    try {
      return await dispatch;
    } finally {
      if (this.lockDispatches.get(lock.flowPromptId) === dispatch) {
        this.lockDispatches.delete(lock.flowPromptId);
      }
      if (lock.subjectId && this.subjectLockDispatches.get(lock.subjectId)?.dispatch === dispatch) {
        this.subjectLockDispatches.delete(lock.subjectId);
      }
      this.supersededFlowPromptIds.delete(lock.flowPromptId);
    }
  }

  private async dispatchOwnedPromptLock(
    lock: FlowPromptLock,
    transport: Parameters<FlowEngine['dispatchPromptLock']>[1]
  ): Promise<boolean> {
    try {
      const persistedLock = await this.flowEngine.getLockedPromptLock(lock.flowPromptId);
      if (!persistedLock) {
        this.clearLocalReconciliation(lock.flowPromptId);
        return true;
      }
      lock = persistedLock;
      const subject = decodeSubject(lock.subjectId);
      const query = selectedQuery(lock);
      if (!subject) {
        await this.flowEngine.acknowledgePromptLock(lock.flowPromptId);
        this.clearLocalReconciliation(lock.flowPromptId);
        return true;
      }
      if (subject.runtimeBindingId !== this.runtimeBindingId) {
        return false;
      }
      const actorAddress = await this.resolveStableIdentityById(subject.actorIdentityId);
      const actor: MessageActor = {
        wid: actorAddress.canonicalWid,
        identityAddress: actorAddress,
        fromMe: subject.actorFromMe
      };
      if (!query) {
        await transport?.sendText(actorAddress.deliveryChatId, subject.commandFailedText);
        await this.flowEngine.acknowledgePromptLock(lock.flowPromptId);
        this.clearLocalReconciliation(lock.flowPromptId);
        return true;
      }
      const command = parseCommand(`/help ${query}`);
      if (!command || command.namespace !== 'help') {
        await transport?.sendText(actorAddress.deliveryChatId, subject.commandFailedText);
        await this.flowEngine.acknowledgePromptLock(lock.flowPromptId);
        this.clearLocalReconciliation(lock.flowPromptId);
        return true;
      }

      await this.execute({
        message: navigationMessage(lock.flowPromptId, subject, actorAddress, command.rawBody),
        actor,
        command,
        ...(subject.privateManagedTargetId
          ? { privateManagedTargetId: subject.privateManagedTargetId }
          : {})
      });
      await this.flowEngine.acknowledgePromptLock(lock.flowPromptId);
      this.clearLocalReconciliation(lock.flowPromptId);
      return true;
    } catch (error) {
      this.scheduleLocalReconciliation(lock.flowPromptId);
      throw error;
    }
  }

  private scheduleLocalReconciliation(flowPromptId: string): void {
    if (this.reconciliationTimers.has(flowPromptId)) {
      return;
    }
    const timers = new Set<ReturnType<typeof setTimeout>>();
    this.reconciliationTimers.set(flowPromptId, timers);
    for (const delayMs of FLOW_PROMPT_RECONCILE_DELAYS_MS) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (timers.size === 0) {
          this.reconciliationTimers.delete(flowPromptId);
        }
        void this.reconcileAndDispatch(flowPromptId).catch(() => undefined);
      }, delayMs);
      timer.unref?.();
      timers.add(timer);
    }
  }

  private clearLocalReconciliation(flowPromptId: string): void {
    const timers = this.reconciliationTimers.get(flowPromptId);
    if (!timers) {
      return;
    }
    for (const timer of timers) {
      clearTimeout(timer);
    }
    this.reconciliationTimers.delete(flowPromptId);
  }

  private async reconcileAndDispatch(flowPromptId: string): Promise<number> {
    const lockedPrompt = await this.flowEngine.getLockedPromptLock(flowPromptId);
    if (lockedPrompt) {
      return await this.flowEngine.dispatchPromptLock(lockedPrompt) ? 1 : 0;
    }
    const results = await this.flowEngine.reconcilePrompt(flowPromptId);
    await this.flowEngine.dispatchPromptObservationResults(results);
    return results.filter((result) => result.handled && result.locked).length;
  }
}

function encodeSubject(subject: HelpNavigationSubject): string {
  return Buffer.from(JSON.stringify(subject), 'utf8').toString('base64url');
}

function decodeSubject(value: string | undefined): HelpNavigationSubject | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
    const parsed = helpNavigationSubjectSchema.safeParse(decoded);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function selectedQuery(lock: FlowPromptLock): string | undefined {
  if (lock.selectedOptions.length !== 1) {
    return undefined;
  }
  return lock.selectedOptions[0]?.id.trim() || undefined;
}

function navigationMessage(
  flowPromptId: string,
  subject: HelpNavigationSubject,
  actorAddress: StableIdentityAddressResolution,
  body: string
): NormalizedMessage {
  return {
    id: `help-navigation:${flowPromptId}`,
    chatId: subject.chatId,
    authorWid: actorAddress.canonicalWid,
    senderWid: actorAddress.canonicalWid,
    fromMe: subject.actorFromMe,
    timestamp: new Date(),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: subject.context
  };
}

function navigationParentFlowPromptId(messageId: string): string | undefined {
  const match = /^help-navigation:([^:]+)$/.exec(messageId.trim());
  return match?.[1]?.trim() || undefined;
}
