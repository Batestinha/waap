import {
  FlowPromptStatus,
  PollSelectionRule,
  Prisma,
  type FlowPrompt,
  type FlowPromptMessage,
  type PrismaClient
} from '@prisma/client';
import { prisma } from '../../platform/db/prisma';
import type { AuditLogger } from '../../platform/audit/auditLog';
import { PrismaAuditLogger } from '../../platform/audit/auditLog';
import type { PollVoteUpdate, PrivateDeliveryFallback, PrivateDeliveryFallbackResult, SendTextOptions, TransportAdapter } from '../../platform/transport/transportTypes';
import { enqueueJob, type BotJobQueue } from '../../platform/jobs/queue';
import { UserLabelService } from '../../platform/identity/userLabel';
import { resolveActorAliases } from '../../platform/identity/messageActor';
import { CORE_EN_MESSAGES } from '../../platform/i18n/defaultCatalog';
import type { TranslateFn } from '../../platform/i18n/types';
import { requireCompletePollVotes } from '../../platform/transport/pollVoteReadback';
import { transportIdempotencyKeyForPart } from '../../platform/transport/textChunking';
import {
  resolveFlowPromptPresentation,
  type FlowPromptPresentationDecision
} from './flowPromptPresentation';
import { promptSubjectBelongsToRuntime } from './runtimeBoundPrompt';

export const FLOW_PROMPT_MAX_OPTIONS_PER_POLL = 12;
const CONTINUATION_POLL_TITLE = '⬇️';
export const FLOW_PROMPT_RECONCILE_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 240_000];
const FLOW_PROMPT_MESSAGE_KIND_POLL = 'poll';
const FLOW_PROMPT_MESSAGE_KIND_TEXT = 'text';

export type FlowPromptOptionInput = string | {
  id: string;
  label: string;
};

export interface FlowPromptOption {
  id: string;
  label: string;
  number: number;
  isFreeText?: boolean | undefined;
  suppressLockNotice?: true | undefined;
}

export interface FlowPromptFreeTextOptionInput {
  id: string;
  label?: string | undefined;
}

export interface FlowPromptPromptInput {
  purpose: string;
  flowSessionId?: string | undefined;
  stepId?: string | undefined;
  subjectType?: string | undefined;
  subjectId?: string | undefined;
  question: string;
  options: FlowPromptOptionInput[];
  freeTextOption?: FlowPromptFreeTextOptionInput | undefined;
  recipientWids: string[];
  mentionedWids?: string[] | undefined;
  questionSendOptions?: SendTextOptions | undefined;
  privateDeliveryFallback?: PrivateDeliveryFallback | undefined;
  eligibleVoterWids?: string[] | undefined;
  selectionRule?: PollSelectionRule | undefined;
  minSelections?: number | undefined;
  maxSelections?: number | undefined;
  maxOptionsPerPoll?: number | undefined;
  presentation?: 'auto' | 'text' | undefined;
  combineTextEntries?: boolean | undefined;
  announceLock?: boolean | undefined;
  scheduleReconciliation?: boolean | undefined;
  expiresAt?: Date | undefined;
  t?: TranslateFn | undefined;
}

export interface FlowPromptPromptResult {
  flowPromptId: string;
  messageIds: string[];
  hasPollMessages: boolean;
  privateDeliveryFallback?: PrivateDeliveryFallbackResult | undefined;
}

export interface FlowPromptLock {
  flowPromptId: string;
  purpose: string;
  flowSessionId?: string | undefined;
  stepId?: string | undefined;
  subjectType?: string | undefined;
  subjectId?: string | undefined;
  voterWid: string;
  selectedOptions: FlowPromptOption[];
  selectionRule: PollSelectionRule;
}

export type FlowPromptObservationResult =
  | { handled: false }
  | { handled: true; locked: false; reason: 'already_closed' | 'expired' | 'ineligible_voter' | 'invalid_selection' | 'lost_race' }
  | { handled: true; locked: true; lock: FlowPromptLock };

type FlowPromptWithMessages = FlowPrompt & {
  messages: FlowPromptMessage[];
};

type FlowPromptMessageWithPoll = FlowPromptMessage & {
  flowPrompt: FlowPrompt;
};

interface NormalizedFlowPromptPromptInput {
  purpose: string;
  flowSessionId?: string | undefined;
  stepId?: string | undefined;
  subjectType?: string | undefined;
  subjectId?: string | undefined;
  question: string;
  options: FlowPromptOption[];
  visibleOptions: FlowPromptOption[];
  recipientWids: string[];
  mentionedWids: string[];
  questionSendOptions?: SendTextOptions | undefined;
  privateDeliveryFallback?: PrivateDeliveryFallback | undefined;
  eligibleVoterWids: string[];
  selectionRule: PollSelectionRule;
  minSelections: number;
  maxSelections: number;
  maxOptionsPerPoll: number;
  presentation: 'auto' | 'text';
  combineTextEntries: boolean;
  scheduleReconciliation: boolean;
  expiresAt?: Date | undefined;
  t?: TranslateFn | undefined;
}

export class FlowPromptManager {
  private readonly userLabels: UserLabelService;
  private readonly promptTranslators = new Map<string, TranslateFn>();

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db),
    private readonly queue?: BotJobQueue | undefined,
    private readonly fallbackT: TranslateFn = defaultCoreT,
    private readonly runtimeBindingId?: string | undefined
  ) {
    this.userLabels = new UserLabelService(db);
  }

  async prompt(input: FlowPromptPromptInput, transport: TransportAdapter): Promise<FlowPromptPromptResult> {
    const normalized = normalizePromptInput(input);
    const flowPrompt = await this.db.flowPrompt.create({
      data: {
        purpose: normalized.purpose,
        ...(normalized.flowSessionId ? { flowSessionId: normalized.flowSessionId } : {}),
        ...(normalized.stepId ? { stepId: normalized.stepId } : {}),
        question: normalized.question,
        optionsJson: normalized.options as unknown as Prisma.InputJsonValue,
        eligibleVoterWidsJson: normalized.eligibleVoterWids as unknown as Prisma.InputJsonValue,
        selectionRule: normalized.selectionRule,
        minSelections: normalized.minSelections,
        maxSelections: normalized.maxSelections,
        ...(normalized.subjectType ? { subjectType: normalized.subjectType } : {}),
        ...(normalized.subjectId ? { subjectId: normalized.subjectId } : {}),
        ...(normalized.expiresAt ? { expiresAt: normalized.expiresAt } : {})
      }
    });
    if (normalized.t) {
      this.promptTranslators.set(flowPrompt.id, normalized.t);
    }

    const messageIds: string[] = [];
    const pollMessageIds: string[] = [];
    let privateDeliveryFallback: PrivateDeliveryFallbackResult | undefined;
    const presentationDecisions: FlowPromptPresentationDecision[] = [];
    try {
      const optionChunks = chunkOptions(normalized.visibleOptions, normalized.maxOptionsPerPoll);
      const pollContent = normalized.presentation === 'text'
        ? { titleFits: false, optionsFit: false }
        : await transport.validatePollContent(normalized.question, normalized.visibleOptions.map(renderPollOption));
      for (const recipientWid of normalized.recipientWids) {
        const decision: FlowPromptPresentationDecision = normalized.presentation === 'text'
          ? { recipientWid, mode: 'text', reason: 'requested_text' }
          : resolveFlowPromptPresentation({
              recipientWid,
              optionCount: normalized.visibleOptions.length,
              titleFits: pollContent.titleFits,
              optionsFit: pollContent.optionsFit
            });
        const effectiveDecision = normalized.combineTextEntries && decision.mode !== 'poll'
          ? { ...decision, mode: 'text' as const }
          : decision;
        presentationDecisions.push(effectiveDecision);
        if (normalized.combineTextEntries && effectiveDecision.mode === 'text') {
          const sent = await transport.sendText(
            recipientWid,
            renderCombinedTextPrompt(normalized.question, normalized.visibleOptions),
            {
              ...(normalized.questionSendOptions ? normalized.questionSendOptions : {}),
              ...(normalized.mentionedWids.length ? { mentionedWids: normalized.mentionedWids } : {}),
              ...(normalized.privateDeliveryFallback ? { privateDeliveryFallback: normalized.privateDeliveryFallback } : {})
            }
          );
          privateDeliveryFallback ??= sent.privateDeliveryFallback;
          if (sent.messageId) {
            messageIds.push(sent.messageId);
            await this.db.flowPromptMessage.create({
              data: {
                flowPromptId: flowPrompt.id,
                chatId: sent.deliveryChatId ?? sent.privateDeliveryFallback?.chatId ?? recipientWid,
                pollWaMsgId: sent.messageId,
                messageKind: FLOW_PROMPT_MESSAGE_KIND_TEXT
              }
            });
          }
          continue;
        }
        const promptRequiresText = effectiveDecision.mode !== 'poll';
        const useTextEntries = effectiveDecision.mode === 'text';
        if (promptRequiresText || useTextEntries) {
          const sent = await transport.sendText(recipientWid, normalized.question, {
            ...(normalized.questionSendOptions ? normalized.questionSendOptions : {}),
            ...(normalized.mentionedWids.length ? { mentionedWids: normalized.mentionedWids } : {}),
            ...(normalized.privateDeliveryFallback ? { privateDeliveryFallback: normalized.privateDeliveryFallback } : {})
          });
          privateDeliveryFallback ??= sent.privateDeliveryFallback;
          if (sent.messageId) {
            messageIds.push(sent.messageId);
            await this.db.flowPromptMessage.create({
              data: {
                flowPromptId: flowPrompt.id,
                chatId: sent.deliveryChatId ?? sent.privateDeliveryFallback?.chatId ?? recipientWid,
                pollWaMsgId: sent.messageId,
                messageKind: FLOW_PROMPT_MESSAGE_KIND_TEXT
              }
            });
          }
        }
        if (useTextEntries && normalized.visibleOptions.length > 0) {
          const entriesDeliveryKey = transportIdempotencyKeyForPart(
            normalized.questionSendOptions?.idempotencyKey,
            'entries'
          );
          const sent = await transport.sendText(recipientWid, renderNumberedEntries(normalized.visibleOptions), {
            ...(entriesDeliveryKey ? { idempotencyKey: entriesDeliveryKey } : {}),
            ...(normalized.privateDeliveryFallback ? { privateDeliveryFallback: normalized.privateDeliveryFallback } : {})
          });
          privateDeliveryFallback ??= sent.privateDeliveryFallback;
          if (sent.messageId) {
            messageIds.push(sent.messageId);
            await this.db.flowPromptMessage.create({
              data: {
                flowPromptId: flowPrompt.id,
                chatId: sent.deliveryChatId ?? sent.privateDeliveryFallback?.chatId ?? recipientWid,
                pollWaMsgId: sent.messageId,
                messageKind: FLOW_PROMPT_MESSAGE_KIND_TEXT
              }
            });
          }
          continue;
        }
        for (const [index, options] of optionChunks.entries()) {
          const pollDeliveryKey = transportIdempotencyKeyForPart(
            normalized.questionSendOptions?.idempotencyKey,
            `poll:${index}`
          );
          const sent = await transport.sendPoll(
            recipientWid,
            index === 0 && !promptRequiresText ? normalized.question : CONTINUATION_POLL_TITLE,
            options.map(renderPollOption),
            {
              ...(pollDeliveryKey ? { idempotencyKey: pollDeliveryKey } : {}),
              allowMultipleAnswers: normalized.selectionRule === PollSelectionRule.MULTIPLE
            }
          );
          if (!sent.messageId) {
            continue;
          }
          messageIds.push(sent.messageId);
          pollMessageIds.push(sent.messageId);
          await this.db.flowPromptMessage.create({
              data: {
                flowPromptId: flowPrompt.id,
                chatId: sent.deliveryChatId ?? recipientWid,
                pollWaMsgId: sent.messageId,
              messageKind: FLOW_PROMPT_MESSAGE_KIND_POLL
            }
          });
        }
      }
      if (messageIds.length === 0) {
        throw new Error('Flow prompt dispatch did not produce a WhatsApp message id.');
      }
      if (pollMessageIds.length > 0 && normalized.scheduleReconciliation) {
        await scheduleFlowPromptReconciliationJobs(this.queue, flowPrompt.id, normalized.expiresAt);
      }
    } catch (error) {
      try {
        await this.db.flowPrompt.updateMany({
          where: { id: flowPrompt.id, status: FlowPromptStatus.OPEN },
          data: { status: FlowPromptStatus.CANCELLED }
        });
      } catch {
        // Preserve the transport/persistence failure instead of masking it with cleanup failure.
      } finally {
        this.promptTranslators.delete(flowPrompt.id);
      }
      throw error;
    }

    await this.audit.record({
      action: 'flow_prompt.created',
      targetJson: {
        flowPromptId: flowPrompt.id,
        purpose: normalized.purpose,
        subjectId: normalized.subjectId
      },
      metadataJson: {
        selectionRule: normalized.selectionRule,
        minSelections: normalized.minSelections,
        maxSelections: normalized.maxSelections,
        maxOptionsPerPoll: normalized.maxOptionsPerPoll,
        presentationDecisions,
        messageIds
      }
    });

    return {
      flowPromptId: flowPrompt.id,
      messageIds,
      hasPollMessages: pollMessageIds.length > 0,
      ...(privateDeliveryFallback ? { privateDeliveryFallback } : {})
    };
  }

  async observeVote(
    vote: PollVoteUpdate,
    transport?: TransportAdapter,
    source = 'event'
  ): Promise<FlowPromptObservationResult> {
    const message = await this.db.flowPromptMessage.findUnique({
      where: { pollWaMsgId: vote.pollWaMsgId },
      include: { flowPrompt: true }
    }) as FlowPromptMessageWithPoll | null;
    if (!message || !promptSubjectBelongsToRuntime(message.flowPrompt.subjectType, this.runtimeBindingId)) {
      return { handled: false };
    }
    const context = message.chatId.endsWith('@g.us') ? 'group' : 'private';
    const voter = await resolveActorAliases({
      wid: vote.voterWid,
      chatId: message.chatId,
      context,
      fromMe: vote.fromMe,
      transport
    });
    return this.consumeSelectionForVoterAliases({
      flowPrompt: message.flowPrompt,
      message,
      voterWids: voter.aliases,
      selectedOptions: resolveSelectedOptions(message.flowPrompt, vote),
      rawSelection: {
        ids: vote.selectedOptionIds,
        names: vote.selectedOptionNames,
        numbers: vote.selectedOptionNumbers
      },
      source,
      transport
    });
  }

  async lockBySubject(input: {
    purpose: string;
    subjectId: string;
    voterWid: string;
    voterWids?: string[] | undefined;
    optionIds: string[];
    transport?: TransportAdapter | undefined;
    source?: string | undefined;
    t?: TranslateFn | undefined;
  }): Promise<FlowPromptObservationResult> {
    const flowPrompt = await this.db.flowPrompt.findFirst({
      where: {
        purpose: input.purpose,
        subjectId: input.subjectId,
        status: FlowPromptStatus.OPEN
      },
      orderBy: { createdAt: 'asc' },
      include: { messages: true }
    }) as FlowPromptWithMessages | null;
    if (!flowPrompt || !promptSubjectBelongsToRuntime(flowPrompt.subjectType, this.runtimeBindingId)) {
      return { handled: false };
    }

    const options = readOptions(flowPrompt);
    const selectedOptions = input.optionIds.flatMap((optionId) => {
      const option = options.find((row) => row.id === optionId);
      return option ? [option] : [];
    });
    const message = flowPrompt.messages[0];
    return this.consumeSelectionForVoterAliases({
      flowPrompt,
      message,
      voterWids: unique([input.voterWid, ...(input.voterWids ?? [])]),
      selectedOptions,
      rawSelection: {
        ids: selectedOptions.map((option) => option.id),
        names: selectedOptions.map((option) => option.label),
        numbers: selectedOptions.map((option) => option.number)
      },
      source: input.source ?? 'command',
      transport: input.transport,
      t: input.t
    });
  }

  async cancelBySubject(input: {
    purpose: string;
    subjectId: string;
    includeLocked?: boolean | undefined;
  }): Promise<number> {
    const result = await this.db.flowPrompt.updateMany({
      where: {
        purpose: input.purpose,
        subjectId: input.subjectId,
        status: input.includeLocked
          ? { in: [FlowPromptStatus.OPEN, FlowPromptStatus.LOCKED] }
          : FlowPromptStatus.OPEN
      },
      data: { status: FlowPromptStatus.CANCELLED }
    });
    return result.count;
  }

  async cancelByFlowSessionId(flowSessionId: string): Promise<number> {
    const result = await this.db.flowPrompt.updateMany({
      where: {
        flowSessionId,
        status: { in: [FlowPromptStatus.OPEN, FlowPromptStatus.LOCKED] }
      },
      data: { status: FlowPromptStatus.CANCELLED }
    });
    return result.count;
  }

  async reconcile(flowPromptId: string, transport: TransportAdapter): Promise<FlowPromptObservationResult[]> {
    const flowPrompt = await this.db.flowPrompt.findUnique({
      where: { id: flowPromptId },
      select: { subjectType: true }
    });
    if (!flowPrompt || !promptSubjectBelongsToRuntime(flowPrompt.subjectType, this.runtimeBindingId)) {
      return [];
    }
    const messages = await this.db.flowPromptMessage.findMany({
      where: {
        flowPromptId,
        messageKind: FLOW_PROMPT_MESSAGE_KIND_POLL
      },
      orderBy: { createdAt: 'asc' }
    });
    const results: FlowPromptObservationResult[] = [];
    for (const message of messages) {
      const votes = requireCompletePollVotes(await transport.getPollVotes(message.pollWaMsgId));
      for (const vote of votes) {
        results.push(await this.observeVote(vote, transport, 'reconcile'));
      }
    }
    return results;
  }

  async listOpenPromptIds(input: {
    purpose: string;
    subjectType?: string | undefined;
    messageKind?: string | undefined;
    limit?: number | undefined;
  }): Promise<string[]> {
    const prompts = await this.db.flowPrompt.findMany({
      where: {
        purpose: input.purpose,
        status: FlowPromptStatus.OPEN,
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: new Date() } }
        ],
        ...(input.subjectType ? { subjectType: input.subjectType } : {}),
        ...(input.messageKind ? {
          messages: { some: { messageKind: input.messageKind } }
        } : {})
      },
      select: {
        id: true,
        subjectType: true
      },
      orderBy: { createdAt: 'asc' },
      ...(input.limit ? { take: input.limit } : {})
    });
    return prompts
      .filter((prompt) => promptSubjectBelongsToRuntime(prompt.subjectType, this.runtimeBindingId))
      .map((prompt) => prompt.id);
  }

  async getLockedPromptLock(flowPromptId: string): Promise<FlowPromptLock | undefined> {
    const flowPrompt = await this.db.flowPrompt.findUnique({
      where: { id: flowPromptId }
    });
    if (
      !flowPrompt ||
      flowPrompt.status !== FlowPromptStatus.LOCKED ||
      !promptSubjectBelongsToRuntime(flowPrompt.subjectType, this.runtimeBindingId)
    ) {
      return undefined;
    }
    return lockFromPersistedPrompt(flowPrompt);
  }

  async listLockedPromptLocks(input: {
    purpose: string;
    subjectType?: string | undefined;
    limit?: number | undefined;
  }): Promise<FlowPromptLock[]> {
    const prompts = await this.db.flowPrompt.findMany({
      where: {
        purpose: input.purpose,
        status: FlowPromptStatus.LOCKED,
        ...(input.subjectType ? { subjectType: input.subjectType } : {})
      },
      orderBy: { lockedAt: 'asc' },
      ...(input.limit ? { take: input.limit } : {})
    });
    return prompts.flatMap((prompt) => {
      if (!promptSubjectBelongsToRuntime(prompt.subjectType, this.runtimeBindingId)) {
        return [];
      }
      const lock = lockFromPersistedPrompt(prompt);
      return lock ? [lock] : [];
    });
  }

  async acknowledgePromptLock(flowPromptId: string): Promise<boolean> {
    const result = await this.db.flowPrompt.updateMany({
      where: {
        id: flowPromptId,
        status: FlowPromptStatus.LOCKED
      },
      data: { status: FlowPromptStatus.CANCELLED }
    });
    return result.count === 1;
  }

  async observeQuotedReply(input: {
    quotedMessageId: string;
    voterWid: string;
    body: string;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
    t?: TranslateFn | undefined;
  }): Promise<FlowPromptObservationResult> {
    const message = await this.db.flowPromptMessage.findUnique({
      where: { pollWaMsgId: input.quotedMessageId },
      include: { flowPrompt: true }
    }) as FlowPromptMessageWithPoll | null;
    if (!message || !promptSubjectBelongsToRuntime(message.flowPrompt.subjectType, this.runtimeBindingId)) {
      return { handled: false };
    }
    const options = readOptions(message.flowPrompt);
    if (isCommandLikeFreeTextReply(input.body, options)) {
      await this.cancelOpenPrompt(message.flowPrompt.id);
      return { handled: false };
    }
    const parsed = parseFlowPromptReply(input.body, options);
    if (!parsed.handled) {
      return { handled: false };
    }
    return this.consumeSelectionForVoterAliases({
      flowPrompt: message.flowPrompt,
      message,
      voterWids: await this.resolveVoterWids(input),
      selectedOptions: parsed.selectedOptions,
      rawSelection: {
        ids: parsed.selectedOptions.map((option) => option.id),
        names: parsed.selectedOptions.map((option) => option.label),
        numbers: parsed.selectedOptions.map((option) => option.number)
      },
      source: 'quoted_reply',
      transport: input.transport,
      t: input.t
    });
  }

  async observePlainReply(input: {
    chatId: string;
    voterWid: string;
    body: string;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
    t?: TranslateFn | undefined;
  }): Promise<FlowPromptObservationResult> {
    const flowPromptMessage = (this.db as unknown as {
      flowPromptMessage?: Pick<PrismaClient['flowPromptMessage'], 'findMany'> | undefined;
    }).flowPromptMessage;
    if (!flowPromptMessage) {
      return { handled: false };
    }
    const chatIds = await this.resolvePlainReplyChatIds(input);
    const messages = await flowPromptMessage.findMany({
      where: {
        chatId: { in: chatIds },
        flowPrompt: {
          status: FlowPromptStatus.OPEN,
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: new Date() } }
          ]
        }
      },
      include: { flowPrompt: true },
      orderBy: { createdAt: 'desc' },
      take: 20
    }) as FlowPromptMessageWithPoll[];
    const seenFlowPromptIds = new Set<string>();
    for (const message of messages) {
      if (!promptSubjectBelongsToRuntime(message.flowPrompt.subjectType, this.runtimeBindingId)) {
        continue;
      }
      if (seenFlowPromptIds.has(message.flowPrompt.id)) {
        continue;
      }
      seenFlowPromptIds.add(message.flowPrompt.id);
      const options = readOptions(message.flowPrompt);
      if (isCommandLikeFreeTextReply(input.body, options)) {
        await this.cancelOpenPrompt(message.flowPrompt.id);
        continue;
      }
      const parsed = parseFlowPromptReply(input.body, options);
      if (!parsed.handled) {
        continue;
      }
      return this.consumeSelectionForVoterAliases({
        flowPrompt: message.flowPrompt,
        message,
        voterWids: await this.resolveVoterWids(input),
        selectedOptions: parsed.selectedOptions,
        rawSelection: {
          ids: parsed.selectedOptions.map((option) => option.id),
          names: parsed.selectedOptions.map((option) => option.label),
          numbers: parsed.selectedOptions.map((option) => option.number)
        },
        source: 'plain_reply',
        transport: input.transport,
        t: input.t
      });
    }

    return { handled: false };
  }

  private async cancelOpenPrompt(flowPromptId: string): Promise<void> {
    await this.db.flowPrompt.updateMany({
      where: {
        id: flowPromptId,
        status: FlowPromptStatus.OPEN
      },
      data: { status: FlowPromptStatus.CANCELLED }
    });
  }

  private async resolvePlainReplyChatIds(input: {
    chatId: string;
    voterWid: string;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
  }): Promise<string[]> {
    const actor = await resolveActorAliases({
      wid: input.voterWid,
      chatId: input.chatId,
      context: 'private',
      fromMe: input.fromMe,
      transport: input.transport
    });
    return unique([input.chatId, ...actor.aliases]);
  }

  private async resolveVoterWids(input: {
    voterWid: string;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
  }): Promise<string[]> {
    const actor = await resolveActorAliases({
      wid: input.voterWid,
      fromMe: input.fromMe,
      transport: input.transport
    });
    return actor.aliases;
  }

  private consumeSelectionForVoterAliases(input: {
    flowPrompt: FlowPrompt;
    message?: FlowPromptMessage | undefined;
    voterWids: string[];
    selectedOptions: FlowPromptOption[];
    rawSelection: {
      ids: string[];
      names: string[];
      numbers: number[];
    };
    source: string;
    transport?: TransportAdapter | undefined;
    t?: TranslateFn | undefined;
  }): Promise<FlowPromptObservationResult> {
    const voterWid = input.voterWids.find((wid) => isEligibleVoter(input.flowPrompt, wid)) ?? input.voterWids[0] ?? '';
    return this.consumeSelection({
      ...input,
      voterWid
    });
  }

  private async consumeSelection(input: {
    flowPrompt: FlowPrompt;
    message?: FlowPromptMessage | undefined;
    voterWid: string;
    selectedOptions: FlowPromptOption[];
    rawSelection: {
      ids: string[];
      names: string[];
      numbers: number[];
    };
    source: string;
    transport?: TransportAdapter | undefined;
    t?: TranslateFn | undefined;
  }): Promise<FlowPromptObservationResult> {
    if (input.flowPrompt.status !== FlowPromptStatus.OPEN) {
      return { handled: true, locked: false, reason: 'already_closed' };
    }
    if (input.flowPrompt.expiresAt && input.flowPrompt.expiresAt < new Date()) {
      await this.db.flowPrompt.updateMany({
        where: { id: input.flowPrompt.id, status: FlowPromptStatus.OPEN },
        data: { status: FlowPromptStatus.EXPIRED }
      });
      return { handled: true, locked: false, reason: 'expired' };
    }
    if (!isEligibleVoter(input.flowPrompt, input.voterWid)) {
      return { handled: true, locked: false, reason: 'ineligible_voter' };
    }

    await this.recordVote(input);
    const selectedOptions = await this.aggregateSelectedOptions(input.flowPrompt.id, input.voterWid, readOptions(input.flowPrompt));
    if (!isSelectionValid(input.flowPrompt, selectedOptions.length)) {
      return { handled: true, locked: false, reason: 'invalid_selection' };
    }

    const selectedOptionIds = selectedOptions.map((option) => option.id);
    const selectedOptionLabels = selectedOptions.map((option) => option.label);
    const locked = await this.db.flowPrompt.updateMany({
      where: { id: input.flowPrompt.id, status: FlowPromptStatus.OPEN },
      data: {
        status: FlowPromptStatus.LOCKED,
        lockedByWid: input.voterWid,
        lockedAt: new Date(),
        lockedOptionIdsJson: selectedOptionIds as unknown as Prisma.InputJsonValue,
        lockedOptionLabelsJson: selectedOptionLabels as unknown as Prisma.InputJsonValue
      }
    });
    if (locked.count !== 1) {
      return { handled: true, locked: false, reason: 'lost_race' };
    }

    const persisted = await this.db.flowPrompt.findUnique({
      where: { id: input.flowPrompt.id },
      include: { messages: true }
    }) as FlowPromptWithMessages | null;
    const lock = buildLock(persisted ?? { ...input.flowPrompt, messages: input.message ? [input.message] : [] }, input.voterWid, selectedOptions);
    await this.announceLock(
      persisted?.messages ?? (input.message ? [input.message] : []),
      lock,
      input.transport,
      input.t ?? this.promptTranslators.get(lock.flowPromptId)
    );
    this.promptTranslators.delete(lock.flowPromptId);
    await this.audit.record({
      action: 'flow_prompt.locked',
      targetJson: {
        flowPromptId: lock.flowPromptId,
        purpose: lock.purpose,
        subjectId: lock.subjectId
      },
      metadataJson: {
        voterWid: lock.voterWid,
        selectedOptionIds,
        selectedOptionLabels,
        selectionRule: lock.selectionRule
      }
    });
    return { handled: true, locked: true, lock };
  }

  private async recordVote(input: {
    flowPrompt: FlowPrompt;
    message?: FlowPromptMessage | undefined;
    voterWid: string;
    selectedOptions: FlowPromptOption[];
    rawSelection: {
      ids: string[];
      names: string[];
      numbers: number[];
    };
    source: string;
  }): Promise<void> {
    const data = {
      flowPromptId: input.flowPrompt.id,
      ...(input.message ? { flowPromptMessageId: input.message.id } : {}),
      voterWid: input.voterWid,
      selectedOptionIdsJson: input.selectedOptions.map((option) => option.id) as unknown as Prisma.InputJsonValue,
      selectedOptionNamesJson: input.selectedOptions.map((option) => option.label) as unknown as Prisma.InputJsonValue,
      selectedOptionNumbersJson: input.selectedOptions.map((option) => option.number) as unknown as Prisma.InputJsonValue,
      source: input.source
    };

    if (!input.message) {
      await this.db.flowPromptVote.create({ data });
      return;
    }

    await this.db.flowPromptVote.upsert({
      where: {
        flowPromptMessageId_voterWid: {
          flowPromptMessageId: input.message.id,
          voterWid: input.voterWid
        }
      },
      create: data,
      update: {
        selectedOptionIdsJson: data.selectedOptionIdsJson,
        selectedOptionNamesJson: data.selectedOptionNamesJson,
        selectedOptionNumbersJson: data.selectedOptionNumbersJson,
        source: input.source,
        observedAt: new Date()
      }
    });
  }

  private async aggregateSelectedOptions(
    flowPromptId: string,
    voterWid: string,
    options: FlowPromptOption[]
  ): Promise<FlowPromptOption[]> {
    const votes = await this.db.flowPromptVote.findMany({
      where: { flowPromptId, voterWid },
      orderBy: { observedAt: 'asc' }
    });
    const selected = new Map<string, FlowPromptOption>();
    for (const vote of votes) {
      const voteOptions = resolveSelectedOptionsFromRaw(options, {
        ids: readStringArray(vote.selectedOptionIdsJson),
        names: readStringArray(vote.selectedOptionNamesJson),
        numbers: readNumberArray(vote.selectedOptionNumbersJson)
      });
      for (const option of voteOptions) {
        selected.set(option.id, option);
      }
    }
    return [...selected.values()].sort((left, right) => left.number - right.number);
  }

  private async announceLock(
    messages: FlowPromptMessage[],
    lock: FlowPromptLock,
    transport?: TransportAdapter | undefined,
    t?: TranslateFn | undefined
  ): Promise<void> {
    if (!transport || (
      lock.selectedOptions.length > 0 &&
      lock.selectedOptions.every((option) => option.suppressLockNotice === true)
    )) {
      return;
    }
    const text = await renderLockNotice(lock, transport, this.userLabels, t ?? this.fallbackT);
    for (const message of questionMessageByChat(messages)) {
      await transport.sendText(message.chatId, text, { quotedMessageId: message.pollWaMsgId });
    }
  }
}

function normalizePromptInput(input: FlowPromptPromptInput): NormalizedFlowPromptPromptInput {
  const purpose = input.purpose.trim();
  const question = input.question.trim();
  const recipientWids = unique(input.recipientWids);
  if (!purpose) {
    throw new Error('FlowPrompt purpose is required.');
  }
  if (!question) {
    throw new Error('FlowPrompt question is required.');
  }
  if (recipientWids.length === 0) {
    throw new Error('FlowPrompt requires at least one recipient.');
  }

  const suppressLockNotice = input.announceLock === false;
  const visibleOptions = normalizeOptions(input.options, { allowEmpty: Boolean(input.freeTextOption) })
    .map((option) => suppressLockNotice ? { ...option, suppressLockNotice: true as const } : option);
  const rawFreeTextOption = normalizeFreeTextOption(input.freeTextOption, visibleOptions);
  const freeTextOption = rawFreeTextOption && suppressLockNotice
    ? { ...rawFreeTextOption, suppressLockNotice: true as const }
    : rawFreeTextOption;
  const options = freeTextOption ? [...visibleOptions, freeTextOption] : visibleOptions;
  const selectionRule = input.selectionRule ?? PollSelectionRule.SINGLE;
  const { minSelections, maxSelections } = normalizeSelectionConstraints({
    selectionRule,
    optionCount: visibleOptions.length,
    minSelections: input.minSelections,
    maxSelections: input.maxSelections
  });
  const maxOptionsPerPoll = normalizeMaxOptionsPerPoll(input.maxOptionsPerPoll, visibleOptions.length);

  return {
    purpose,
    question,
    options,
    visibleOptions,
    recipientWids,
    mentionedWids: unique(input.mentionedWids ?? []),
    ...(input.questionSendOptions ? { questionSendOptions: input.questionSendOptions } : {}),
    ...(input.privateDeliveryFallback ? { privateDeliveryFallback: input.privateDeliveryFallback } : {}),
    eligibleVoterWids: unique(input.eligibleVoterWids ?? recipientWids),
    selectionRule,
    minSelections,
    maxSelections,
    maxOptionsPerPoll,
    presentation: input.presentation ?? 'auto',
    combineTextEntries: input.combineTextEntries === true,
    scheduleReconciliation: input.scheduleReconciliation !== false,
    ...(input.t ? { t: input.t } : {}),
    ...(input.flowSessionId ? { flowSessionId: input.flowSessionId } : {}),
    ...(input.stepId ? { stepId: input.stepId } : {}),
    ...(input.subjectType ? { subjectType: input.subjectType } : {}),
    ...(input.subjectId ? { subjectId: input.subjectId } : {}),
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {})
  };
}

function normalizeOptions(
  options: FlowPromptOptionInput[],
  input: { allowEmpty?: boolean | undefined } = {}
): FlowPromptOption[] {
  if (options.length === 0) {
    if (input.allowEmpty) {
      return [];
    }
    throw new Error('FlowPrompt requires at least one option.');
  }
  const seen = new Set<string>();
  return options.map((option, index) => {
    const rawId = typeof option === 'string' ? `option-${index + 1}` : option.id;
    const rawLabel = typeof option === 'string' ? option : option.label;
    const id = rawId.trim();
    const label = rawLabel.trim();
    if (!id || !label) {
      throw new Error('FlowPrompt options require non-empty ids and labels.');
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate FlowPrompt option id: ${id}`);
    }
    seen.add(id);
    return { id, label, number: index + 1 };
  });
}

function normalizeFreeTextOption(
  input: FlowPromptFreeTextOptionInput | undefined,
  existingOptions: FlowPromptOption[]
): FlowPromptOption | undefined {
  if (!input) {
    return undefined;
  }
  const id = input.id.trim();
  if (!id) {
    throw new Error('FlowPrompt free text option id is required.');
  }
  if (existingOptions.some((option) => option.id === id)) {
    throw new Error(`Duplicate FlowPrompt option id: ${id}`);
  }
  return {
    id,
    label: input.label?.trim() || id,
    number: 0,
    isFreeText: true
  };
}

function normalizeSelectionConstraints(input: {
  selectionRule: PollSelectionRule;
  optionCount: number;
  minSelections?: number | undefined;
  maxSelections?: number | undefined;
}): { minSelections: number; maxSelections: number } {
  if (input.selectionRule === PollSelectionRule.SINGLE) {
    if (input.minSelections !== undefined && input.minSelections !== 1) {
      throw new Error('Single-choice FlowPrompt prompts require minSelections=1.');
    }
    if (input.maxSelections !== undefined && input.maxSelections !== 1) {
      throw new Error('Single-choice FlowPrompt prompts require maxSelections=1.');
    }
    return { minSelections: 1, maxSelections: 1 };
  }

  const minSelections = input.minSelections ?? 1;
  const maxSelections = input.maxSelections ?? input.optionCount;
  if (!Number.isSafeInteger(minSelections) || minSelections < 1) {
    throw new Error('FlowPrompt minSelections must be a positive integer.');
  }
  if (!Number.isSafeInteger(maxSelections) || maxSelections < minSelections || maxSelections > input.optionCount) {
    throw new Error('FlowPrompt maxSelections must be between minSelections and the number of options.');
  }
  return { minSelections, maxSelections };
}

function normalizeMaxOptionsPerPoll(value: number | undefined, optionCount: number): number {
  const requested = value ?? FLOW_PROMPT_MAX_OPTIONS_PER_POLL;
  if (!Number.isSafeInteger(requested) || requested < 1) {
    throw new Error('FlowPrompt maxOptionsPerPoll must be a positive integer.');
  }
  return Math.max(1, Math.min(requested, FLOW_PROMPT_MAX_OPTIONS_PER_POLL, Math.max(optionCount, 1)));
}

function resolveSelectedOptions(flowPrompt: FlowPrompt, vote: PollVoteUpdate): FlowPromptOption[] {
  const options = readOptions(flowPrompt);
  return resolveSelectedOptionsFromRaw(options, {
    ids: vote.selectedOptionIds,
    names: vote.selectedOptionNames,
    numbers: vote.selectedOptionNumbers
  });
}

function isSelectionValid(flowPrompt: FlowPrompt, selectionCount: number): boolean {
  if (flowPrompt.selectionRule === PollSelectionRule.SINGLE) {
    return selectionCount === 1;
  }
  return selectionCount >= flowPrompt.minSelections && selectionCount <= (flowPrompt.maxSelections ?? selectionCount);
}

function isEligibleVoter(flowPrompt: FlowPrompt, voterWid: string): boolean {
  const eligible = flowPrompt.eligibleVoterWidsJson;
  if (!Array.isArray(eligible) || eligible.length === 0) {
    return true;
  }
  return eligible
    .filter((wid): wid is string => typeof wid === 'string')
    .some((eligibleWid) => sameWhatsAppIdentityWid(eligibleWid, voterWid));
}

function sameWhatsAppIdentityWid(left: string, right: string): boolean {
  const normalizedLeft = canonicalDeviceScopedWid(left);
  const normalizedRight = canonicalDeviceScopedWid(right);
  return Boolean(normalizedLeft && normalizedRight && normalizedLeft === normalizedRight);
}

function canonicalDeviceScopedWid(value: string): string {
  return value.trim().replace(/^([^@:]+):\d+@(.+)$/, '$1@$2');
}

function readOptions(flowPrompt: Pick<FlowPrompt, 'optionsJson'>): FlowPromptOption[] {
  const raw = flowPrompt.optionsJson;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.flatMap((option, index) => {
    if (!option || typeof option !== 'object') {
      return [];
    }
    const row = option as {
      id?: unknown;
      label?: unknown;
      number?: unknown;
      isFreeText?: unknown;
      suppressLockNotice?: unknown;
    };
    if (typeof row.id !== 'string' || typeof row.label !== 'string') {
      return [];
    }
    const number = typeof row.number === 'number' ? row.number : index + 1;
    return [{
      id: row.id,
      label: row.label,
      number,
      ...(row.isFreeText === true ? { isFreeText: true } : {}),
      ...(row.suppressLockNotice === true ? { suppressLockNotice: true } : {})
    }];
  });
}

function resolveSelectedOptionsFromRaw(
  options: FlowPromptOption[],
  selection: {
    ids: string[];
    names: string[];
    numbers: number[];
  }
): FlowPromptOption[] {
  const selected = new Map<string, FlowPromptOption>();
  for (const optionNumber of selection.numbers) {
    const option = options[optionNumber - 1];
    if (option) {
      selected.set(option.id, option);
    }
  }
  for (const optionName of selection.names) {
    const normalized = stripPollOptionNumber(optionName).toLowerCase();
    const option = options.find((row) => row.label.toLowerCase() === normalized || renderPollOption(row).toLowerCase() === optionName.trim().toLowerCase());
    if (option) {
      selected.set(option.id, option);
    }
  }
  for (const optionId of selection.ids) {
    const option = options.find((row) => row.id === optionId);
    if (option) {
      selected.set(option.id, option.isFreeText ? {
        ...option,
        label: selection.names.find((name) => name.trim())?.trim() || option.label
      } : option);
    }
  }
  return [...selected.values()].sort((left, right) => left.number - right.number);
}

function parseFlowPromptReply(body: string, options: FlowPromptOption[]): {
  handled: boolean;
  selectedOptions: FlowPromptOption[];
} {
  const freeTextOption = options.find((option) => option.isFreeText);
  const hasVisibleOptions = options.some((option) => !option.isFreeText);
  const label = body.trim();
  if (!isFlowPromptReplyBody(body) || !hasVisibleOptions) {
    return freeTextOption && label
      ? {
          handled: true,
          selectedOptions: [{ ...freeTextOption, label }]
        }
      : { handled: false, selectedOptions: [] };
  }
  const numbers = body
    .match(/\d+/g)
    ?.map((value) => Number(value))
    .filter((value) => Number.isSafeInteger(value) && value > 0) ?? [];
  return {
    handled: true,
    selectedOptions: resolveSelectedOptionsFromRaw(options, {
      ids: [],
      names: [],
      numbers
    })
  };
}

function isCommandLikeFreeTextReply(body: string, options: FlowPromptOption[]): boolean {
  return body.trim().startsWith('/') && options.some((option) => option.isFreeText);
}

function isFlowPromptReplyBody(body: string): boolean {
  const token = String.raw`\d+[).]?`;
  const separator = String.raw`(?:\s*(?:[,;:/|\\+&]|\band\b|\be\b|\by\b)\s*|\s+)`;
  return new RegExp(String.raw`^\s*${token}(?:${separator}${token})*\s*$`, 'i').test(body);
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((row) => (typeof row === 'string' ? [row] : [])) : [];
}

function readNumberArray(value: unknown): number[] {
  return Array.isArray(value) ? value.flatMap((row) => (typeof row === 'number' ? [row] : [])) : [];
}

function buildLock(
  flowPrompt: Pick<FlowPrompt, 'id' | 'purpose' | 'flowSessionId' | 'stepId' | 'subjectType' | 'subjectId' | 'selectionRule'>,
  voterWid: string,
  selectedOptions: FlowPromptOption[]
): FlowPromptLock {
  return {
    flowPromptId: flowPrompt.id,
    purpose: flowPrompt.purpose,
    voterWid,
    selectedOptions,
    selectionRule: flowPrompt.selectionRule,
    ...(flowPrompt.flowSessionId ? { flowSessionId: flowPrompt.flowSessionId } : {}),
    ...(flowPrompt.stepId ? { stepId: flowPrompt.stepId } : {}),
    ...(flowPrompt.subjectType ? { subjectType: flowPrompt.subjectType } : {}),
    ...(flowPrompt.subjectId ? { subjectId: flowPrompt.subjectId } : {})
  };
}

function lockFromPersistedPrompt(flowPrompt: FlowPrompt): FlowPromptLock | undefined {
  const voterWid = flowPrompt.lockedByWid?.trim();
  if (!voterWid) {
    return undefined;
  }
  const options = readOptions(flowPrompt);
  const selectedOptionIds = readStringArray(flowPrompt.lockedOptionIdsJson);
  const selectedOptionLabels = readStringArray(flowPrompt.lockedOptionLabelsJson);
  const selectedOptions = selectedOptionIds.flatMap((id, index) => {
    const option = options.find((candidate) => candidate.id === id);
    if (!option) {
      return [];
    }
    const persistedLabel = selectedOptionLabels[index]?.trim();
    return [{
      ...option,
      ...(option.isFreeText && persistedLabel ? { label: persistedLabel } : {})
    }];
  });
  if (selectedOptions.length === 0) {
    return undefined;
  }
  return buildLock(flowPrompt, voterWid, selectedOptions);
}

async function renderLockNotice(
  lock: FlowPromptLock,
  transport: TransportAdapter,
  userLabels: UserLabelService,
  t: TranslateFn
): Promise<string> {
  const voter = userLabelWithoutReference(await userLabels.label({ wid: lock.voterWid, transport }), lock.voterWid);
  const labels = lock.selectedOptions.map((option) => option.label).join(', ');
  return t('core.flow.choiceLocked', { voter, choices: labels });
}

function userLabelWithoutReference(label: string, wid: string): string {
  const suffix = ` (${wid})`;
  return label.endsWith(suffix) ? label.slice(0, -suffix.length) : label;
}

function renderPollOption(option: FlowPromptOption): string {
  return `${option.number}) ${option.label}`;
}

function renderNumberedEntries(options: FlowPromptOption[]): string {
  return options.map(renderPollOption).join('\n');
}

function renderCombinedTextPrompt(question: string, options: FlowPromptOption[]): string {
  return [question, renderNumberedEntries(options)].filter(Boolean).join('\n');
}

function stripPollOptionNumber(name: string): string {
  return name.trim().replace(/^\d+[).:-]\s+/, '');
}

function chunkOptions(options: FlowPromptOption[], maxOptionsPerPoll: number): FlowPromptOption[][] {
  const chunks: FlowPromptOption[][] = [];
  for (let index = 0; index < options.length; index += maxOptionsPerPoll) {
    chunks.push(options.slice(index, index + maxOptionsPerPoll));
  }
  return chunks;
}

function questionMessageByChat(messages: FlowPromptMessage[]): FlowPromptMessage[] {
  const byChat = new Map<string, FlowPromptMessage>();
  for (const message of [...messages].sort(compareFlowPromptMessages)) {
    if (!byChat.has(message.chatId)) {
      byChat.set(message.chatId, message);
    }
  }
  return [...byChat.values()];
}

function compareFlowPromptMessages(left: FlowPromptMessage, right: FlowPromptMessage): number {
  return left.createdAt.getTime() - right.createdAt.getTime();
}

export async function scheduleFlowPromptReconciliationJobs(
  queue: BotJobQueue | undefined,
  flowPromptId: string,
  expiresAt?: Date | undefined
): Promise<void> {
  if (!queue) {
    return;
  }
  const now = Date.now();
  for (const [index, delay] of FLOW_PROMPT_RECONCILE_DELAYS_MS.entries()) {
    if (expiresAt && now + delay >= expiresAt.getTime()) {
      continue;
    }
    await enqueueJob(
      queue,
      'flowPrompt.reconcile',
      { flowPromptId },
      {
        delay,
        jobId: `flowPrompt.reconcile:${flowPromptId}:${index}`
      }
    );
  }
}

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function defaultCoreT(key: string, params?: Record<string, unknown>): string {
  const coreKey = key.startsWith('core.') ? key.slice('core.'.length) : key;
  const template = CORE_EN_MESSAGES[coreKey] ?? key;
  return template.replace(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g, (_match, name: string) => String(params?.[name] ?? ''));
}
