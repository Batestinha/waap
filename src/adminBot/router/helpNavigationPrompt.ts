import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import type { AcceptedCommand } from './commandRouter';
import { HELP_NAVIGATION_PROMPT_PURPOSE } from '../flows/promptLifecyclePolicy';
export { HELP_NAVIGATION_PROMPT_PURPOSE } from '../flows/promptLifecyclePolicy';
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
import { WHATSAPP_POLL_MAX_OPTIONS } from '../../platform/transport/pollContract';
import type { NormalizedMessage } from '../../platform/transport/transportTypes';
import type { ParsedCommand } from './commandParser';
import { parseCommand } from './commandParser';
import type { HelpNavigationPage } from './helpRenderer';

const HELP_NAVIGATION_SUBJECT_TYPE = 'HelpNavigation';
const HELP_NAVIGATION_TIMEOUT_MS = 10 * 60_000;

const helpNavigationSubjectSchema = z.object({
  version: z.literal(2),
  namespace: z.enum(['help', 'subscriptions']).optional(),
  navigationId: z.string().optional(),
  turnId: z.string().optional(),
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
  namespace?: 'help' | 'subscriptions';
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
  // Help is always delivered to the actor's private conversation. Scope, locale,
  // aliases and the original group are context, not separate navigation sessions.
  private readonly currentTurns = new Map<string, string>();
  private readonly messageTurns = new WeakMap<NormalizedMessage, string>();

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
    // Typed commands pass through; the router retires help only once a command is accepted.
    this.flowEngine.registerPromptHandler(HELP_NAVIGATION_PROMPT_PURPOSE, (lock, transport) =>
      this.handlePromptLock(lock, transport), { commandsPassThrough: true }
    );
  }

  async acceptCommand(input: Pick<AcceptedCommand, 'message' | 'actor'>): Promise<boolean> {
    const identityId = input.actor.identityAddress?.identityId;
    if (!identityId) return true;
    const parentId = navigationParentFlowPromptId(input.message.id);
    if (parentId) {
      // A late vote/retry must not revive a durably retired menu, including after restart.
      const previousTurn = this.currentTurns.get(identityId);
      const lock = await this.flowEngine.getLockedPromptLock(parentId);
      const subject = decodeSubject(lock?.subjectId);
      const turn = subject?.turnId ?? parentId; // Legacy menus remain resumable after an upgrade.
      if (!lock || lock.purpose !== HELP_NAVIGATION_PROMPT_PURPOSE || lock.subjectType !== this.subjectType
        || subject?.actorIdentityId !== identityId || this.currentTurns.get(identityId) !== previousTurn
        || (previousTurn && previousTurn !== turn)) return false;
      this.currentTurns.set(identityId, turn);
      this.messageTurns.set(input.message, turn);
      return true;
    }
    const turn = randomUUID();
    this.currentTurns.set(identityId, turn);
    this.messageTurns.set(input.message, turn);
    const prompts = await this.flowEngine.listActiveStandalonePrompts({
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE, subjectType: this.subjectType, identityId
    });
    if (this.currentTurns.get(identityId) === turn) {
      await this.cancelIds(prompts.map(prompt => prompt.id));
    }
    return true;
  }

  private async cancelIds(ids: string[]): Promise<void> {
    await this.flowEngine.cancelStandalonePromptIds({
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE, subjectType: this.subjectType, ids
    });
    for (const id of ids) {
      this.clearLocalReconciliation(id);
    }
  }

  async start(input: HelpNavigationPromptStartInput): Promise<void> {
    const actorAddress = requireStableIdentityAddress(input.actor);
    if (!this.messageTurns.has(input.message) && !await this.acceptCommand(input)) return;
    const turn = this.messageTurns.get(input.message);
    const isCurrent = () => this.currentTurns.get(actorAddress.identityId) === turn;
    if (!isCurrent()) return;
    const parentId = navigationParentFlowPromptId(input.message.id);
    if (parentId) {
      const active = await this.flowEngine.listActiveStandalonePrompts({
        purpose: HELP_NAVIGATION_PROMPT_PURPOSE, subjectType: this.subjectType, identityId: actorAddress.identityId
      });
      // A previous attempt may have delivered the next page before its parent
      // lock was acknowledged. Preserve that page and finish the parent retry.
      if (!isCurrent() || active.some(prompt => prompt.id !== parentId)) return;
    }
    const subject = helpNavigationSubjectSchema.parse({
      version: 2,
      namespace: input.namespace,
      navigationId: randomUUID(),
      turnId: turn,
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
    const recipientWid = actorAddress.deliveryChatId;
    const promptInput: FlowPromptPromptInput = {
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: this.subjectType,
      subjectId,
      question: input.page.question,
      options: input.page.choices.map((choice) => ({
        id: choice.query,
        label: choice.label,
        ...(choice.description ? { description: choice.description } : {})
      })),
      recipientWids: [recipientWid],
      eligibleVoterIdentityIds: [actorAddress.identityId],
      selectionRule: PollSelectionRule.SINGLE,
      ...(input.message.context === 'group' || input.page.choices.length > WHATSAPP_POLL_MAX_OPTIONS
        ? { presentation: 'text' as const } : {}),
      combineTextEntries: true,
      announceLock: false,
      scheduleReconciliation: false,
      expiresAt: new Date(Date.now() + HELP_NAVIGATION_TIMEOUT_MS),
      expirationNoticeText: false,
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
      if (!isCurrent()) return;
      prompt = await this.flowEngine.promptChoice({
        ...promptInput,
        presentation: 'text'
      });
    }
    // Delivery may have overlapped another accepted command. Cancel this exact
    // prompt, never the newer navigation or a confirmation created by that command.
    if (!isCurrent()) {
      await this.cancelIds([prompt.flowPromptId]);
      return;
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
    try {
      return await dispatch;
    } finally {
      if (this.lockDispatches.get(lock.flowPromptId) === dispatch) {
        this.lockDispatches.delete(lock.flowPromptId);
      }
    }
  }

  private async dispatchOwnedPromptLock(
    lock: FlowPromptLock,
    transport: Parameters<FlowEngine['dispatchPromptLock']>[1]
  ): Promise<boolean> {
    const subjectIdentityId = decodeSubject(lock.subjectId)?.actorIdentityId;
    const turn = subjectIdentityId ? this.currentTurns.get(subjectIdentityId) : undefined;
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
      const namespace = subject.namespace ?? 'help';
      const command = parseCommand(`/${namespace} ${query}`);
      if (!command || command.namespace !== namespace) {
        await transport?.sendText(actorAddress.deliveryChatId, subject.commandFailedText);
        await this.flowEngine.acknowledgePromptLock(lock.flowPromptId);
        this.clearLocalReconciliation(lock.flowPromptId);
        return true;
      }

      if (this.currentTurns.get(subject.actorIdentityId) !== turn
        || !await this.flowEngine.getLockedPromptLock(lock.flowPromptId)) {
        await this.flowEngine.acknowledgePromptLock(lock.flowPromptId);
        this.clearLocalReconciliation(lock.flowPromptId);
        return true;
      }
      const message = navigationMessage(lock.flowPromptId, subject, actorAddress, command.rawBody);
      if (!await this.acceptCommand({ message, actor })) {
        await this.flowEngine.acknowledgePromptLock(lock.flowPromptId);
        this.clearLocalReconciliation(lock.flowPromptId);
        return true;
      }
      await this.execute({
        message,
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
