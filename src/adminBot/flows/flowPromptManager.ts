import { paginateInlineMentionMessage } from '../../platform/templates/resolvedMessage';
import type { TemplateMessageMentions } from '../../../packages/plugin-sdk/src/templates';
import type { FlowPromptOptionInput, FlowPromptOption, FlowPromptFreeTextOptionInput, FlowPromptPromptInput, FlowPromptPromptResult, FlowPromptExpirationResult, FlowPromptLock, FlowPromptObservationResult } from '../../../packages/plugin-sdk/src/flow-prompts';
export type { FlowPromptOptionInput, FlowPromptOption, FlowPromptFreeTextOptionInput, FlowPromptPromptInput, FlowPromptPromptResult, FlowPromptExpirationResult, FlowPromptLock, FlowPromptObservationResult } from '../../../packages/plugin-sdk/src/flow-prompts';
import { formatDescribedFlowChoice } from './flowPromptText';
import { executeNativeOnce } from '../../platform/operatorConsole/nativeOperationReceipt';
import { parseSerializedWhatsAppMessageId, type WhatsAppMessageKeyParts } from '../../platform/transport/messageIds';
import { FLOW_COMPLETION_APPROVAL } from './flowCompletion';
import { nativeFlowPrompt, nativeFlowStanza, nativeRequestKey, nativeReplySelection, savedFlowReply, type HostFlowPromptInput } from './nativeFlowPrompt';
import { DEFAULT_NATIVE_CONTROL_POLICY, nativeControlType, type NativeControlPolicy } from '../../platform/whatsappControls/nativeControlPolicy';
import { randomUUID } from 'node:crypto';
import { CommandConversationService, commandConversationExecution } from '../router/commandConversation';
import { silentlyExpires } from './promptLifecyclePolicy';
import { workflowDigest } from '../../platform/workflows/contracts';
import { ASSISTANT_FLOW_OWNER, assistantFlowOwner, sameAssistantFlowOwner, type AssistantFlowInput, type AssistantFlowOwner } from './assistantFlow';
import {
  FlowPromptStatus,
  FlowSessionStatus,
  PollSelectionRule,
  Prisma,
  type FlowPrompt,
  type FlowPromptMessage,
  type PrismaClient
} from '@prisma/client';
import { prisma } from '../../platform/db/prisma';
import type { AuditLogger } from '../../platform/audit/auditLog';
import { PrismaAuditLogger } from '../../platform/audit/auditLog';
import type { NormalizedMessage, PollVoteUpdate, PrivateDeliveryFallback, PrivateDeliveryFallbackResult, SendTextOptions, TransportAdapter } from '../../platform/transport/transportTypes';
import type { FlowChoiceHelp, FlowChoiceHelpInput } from './flowChoiceHelp';
import {
  isDefinitelyNotSentTransportError,
  isPrivateAddressUnavailableTransportError,
  TransportDeliveryError
} from '../../platform/transport/transportErrors';
import { formatPrivateDeliveryFallbackText } from '../../platform/transport/privateDeliveryFallback';
import {
  validatePollContent,
  WHATSAPP_POLL_MAX_OPTIONS
} from '../../platform/transport/pollContract';
import { enqueueJob, type BotJobQueue } from '../../platform/jobs/queue';
import { UserLabelService } from '../../platform/identity/userLabel';
import { IdentityAddressService } from '../../platform/identity/identityAddressService';
import { CORE_EN_MESSAGES } from '../../platform/i18n/defaultCatalog';
import type { TranslateFn } from '../../platform/i18n/types';
import { requireCompletePollVotes } from '../../platform/transport/pollVoteReadback';
import { splitTransportText, transportIdempotencyKeyForPart } from '../../platform/transport/textChunking';
import { logger } from '../../platform/logging/logger';
import { coreFlowControlCommand } from '../../platform/commands/reservedCommands';
import { FLOW_NAVIGATION_OPTION_IDS, isSymbolOnlyFlowInput } from '../../../packages/plugin-sdk/src/flow-input';
import {
  resolveFlowPromptPresentation,
  type FlowPromptPresentationDecision
} from './flowPromptPresentation';
import {
  parseChoiceReply,
  renderChoiceReplyError,
  type ChoiceReplyError
} from './choiceParser';
import {
  parseRuntimeBoundPromptSubjectType,
  promptSubjectBelongsToRuntime,
  runtimeBoundPromptSubjectType
} from './runtimeBoundPrompt';
import {
  activeFlowPromptDeliveryParts,
  flowPromptDeliveryPlanJson,
  hasFlowPromptDeliveryFallback,
  parseFlowPromptDeliveryPlan,
  privateDeliveryFallbackResultForPlan,
  sendTextOptionsForDeliveryPart,
  type FlowPromptDeliveryPart,
  type FlowPromptDeliveryPlan,
  type FlowPromptDeliveryRoute,
  type FlowPromptTextDeliveryPart
} from './flowPromptDeliveryPlan';

export const FLOW_PROMPT_MAX_OPTIONS_PER_POLL = WHATSAPP_POLL_MAX_OPTIONS;
export const FLOW_PROMPT_BACK_OPTION_ID = 'core-flow-control-back';
const CONTINUATION_POLL_TITLE = '⬇️';
export const FLOW_PROMPT_RECONCILE_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 240_000];
const FLOW_PROMPT_MESSAGE_KIND_POLL = 'poll';
const FLOW_PROMPT_MESSAGE_KIND_TEXT = 'text';
const FLOW_PROMPT_MESSAGE_KIND_HELP_OFFER = 'flow-help-offer';
const FLOW_PROMPT_MESSAGE_KIND_NATIVE_FALLBACK = 'native-text-fallback';

export type FlowPromptTranslatorResolver = (
  flowSessionId: string
) => Promise<TranslateFn | undefined>;

type FlowPromptWithMessages = FlowPrompt & {
  messages: FlowPromptMessage[];
};

type FlowPromptMessageWithPoll = FlowPromptMessage & {
  flowPrompt: FlowPrompt;
};

interface NormalizedFlowPromptPromptInput {
  binding?: string | undefined;
  nativeSpec?: HostFlowPromptInput['nativeSpec'];
  resultPrompt: boolean;
  commandConversationId?: string | undefined;
  purpose: string;
  flowSessionId?: string | undefined;
  stepId?: string | undefined;
  subjectType?: string | undefined;
  subjectId?: string | undefined;
  question: string;
  prefaceText?: string | undefined;
  prefaceMentions?: TemplateMessageMentions | undefined;
  options: FlowPromptOption[];
  visibleOptions: FlowPromptOption[];
  recipientWids: string[];
  mentionedWids: string[];
  questionSendOptions?: SendTextOptions | undefined;
  privateDeliveryFallback?: PrivateDeliveryFallback | undefined;
  eligibleVoterIdentityIds: string[];
  selectionRule: PollSelectionRule;
  minSelections: number;
  maxSelections: number;
  maxOptionsPerPoll: number;
  presentation: 'auto' | 'text';
  /** WhatsApp refused this prompt's native control before sending it; plan the same prompt without one. */
  nativeRefused?: boolean | undefined;
  combineTextEntries: boolean;
  scheduleReconciliation: boolean;
  expiresAt?: Date | undefined;
  expirationNoticeText?: string | false | undefined;
  t: TranslateFn;
}

interface FlowPromptDeliveryDispatchResult {
  messageIds: string[];
  pollMessageIds: string[];
  route: FlowPromptDeliveryRoute;
  privateDeliveryFallback?: PrivateDeliveryFallbackResult | undefined;
  completedNow: boolean;
}

/** The NL assistant's task confirmation; mirrors ASSISTANT_TASK_APPROVAL_PURPOSE. */
const ASSISTANT_PROPOSAL_PURPOSE = 'official.nl-assistant.task.confirm.v1';

export class FlowPromptManager {
  private readonly userLabels: UserLabelService;
  private readonly promptTranslators = new Map<string, TranslateFn>();
  choiceHelp?: FlowChoiceHelp | undefined;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db),
    private readonly queue?: BotJobQueue | undefined,
    private readonly fallbackT: TranslateFn = defaultCoreT,
    private readonly runtimeBindingId?: string | undefined,
    private readonly identityAddresses: Pick<
      IdentityAddressService,
      'contactLookupAddresses' | 'findByWid' | 'resolve' | 'resolveStableIdentity' | 'resolveStableIdentityById'
    > = new IdentityAddressService(db),
    private readonly resolveFlowSessionTranslator?: FlowPromptTranslatorResolver | undefined,
    /** The language of a prompt owned by a subject (for example an assistant task), after a restart. */
    private readonly resolvePromptSubjectTranslator?: ((prompt: Pick<FlowPrompt, 'subjectType' | 'subjectId'>) => Promise<TranslateFn | undefined>) | undefined
  ) {
    this.userLabels = new UserLabelService(db, identityAddresses);
  }

  async promptForAssistant(input: FlowPromptPromptInput, owner: AssistantFlowOwner): Promise<FlowPromptPromptResult> {
    const conversation = commandConversationExecution.getStore();
    if (conversation) await new CommandConversationService(this.db).ensure(conversation);
    const normalized = normalizePromptInput({ ...input, announceLock: false, expirationNoticeText: false }, this.fallbackT, this.runtimeBindingId);
    if (owner.runtimeBindingId !== this.runtimeBindingId
      || normalized.eligibleVoterIdentityIds.length !== 1
      || normalized.eligibleVoterIdentityIds[0] !== owner.actorIdentityId) {
      throw new Error('Assistant prompts must belong exclusively to the workflow requester');
    }
    const deliveryKey = input.questionSendOptions?.idempotencyKey ?? `assistant-prompt-${workflowDigest([
      owner, input.purpose, input.subjectId ?? null, input.stepId ?? null, normalized.question, normalized.options
    ])}`;
    const prompt = await this.db.flowPrompt.upsert({
      where: { deliveryKey }, update: {}, create: {
        commandConversationId: input.commandConversationId ?? commandConversationExecution.getStore()?.id ?? null,
        purpose: normalized.purpose, question: normalized.question,
        flowSessionId: normalized.flowSessionId ?? null, stepId: normalized.stepId ?? null,
        subjectType: normalized.subjectType ?? null, subjectId: normalized.subjectId ?? null,
        optionsJson: normalized.options as unknown as Prisma.InputJsonValue,
        eligibleVoterIdentityIdsJson: [owner.actorIdentityId],
        selectionRule: normalized.selectionRule, minSelections: normalized.minSelections, maxSelections: normalized.maxSelections,
        status: FlowPromptStatus.OPEN, expiresAt: normalized.expiresAt ?? null,
        deliveryKey, deliveryRoute: 'assistant', deliveryCompletedAt: new Date(),
        deliveryPlanJson: { [ASSISTANT_FLOW_OWNER]: owner }
      }
    });
    if (!sameAssistantFlowOwner(assistantFlowOwner(prompt.deliveryPlanJson), owner)) throw new Error('Prompt ownership conflict');
    return { flowPromptId: prompt.id, messageIds: [], hasPollMessages: false, deliveryCompletedNow: true };
  }

  async assistantInputs(owner: AssistantFlowOwner): Promise<AssistantFlowInput[]> {
    const prompts = await this.db.flowPrompt.findMany({ where: {
      deliveryRoute: 'assistant', status: FlowPromptStatus.OPEN,
      deliveryPlanJson: { path: [ASSISTANT_FLOW_OWNER, 'runId'], equals: owner.runId },
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
    }, orderBy: { createdAt: 'asc' }, take: 100 });
    return prompts.filter((prompt) => sameAssistantFlowOwner(assistantFlowOwner(prompt.deliveryPlanJson), owner)).map(assistantPromptInput);
  }

  async answerForAssistant(input: {
    owner: AssistantFlowOwner; promptId: string; revision: string; actorWid: string; optionIds?: string[] | undefined; text?: string | undefined;
  }): Promise<FlowPromptObservationResult> {
    const prompt = await this.db.flowPrompt.findUnique({ where: { id: input.promptId } });
    if (!prompt || !sameAssistantFlowOwner(assistantFlowOwner(prompt.deliveryPlanJson), input.owner)) throw new Error('Prompt is outside this workflow');
    if (assistantPromptInput(prompt).revision !== input.revision) throw new Error('Prompt changed; inspect it again');
    const options = readOptions(prompt);
    let selected: FlowPromptOption[];
    if (input.text !== undefined) {
      if (input.optionIds?.length) throw new Error('Supply option IDs or text, not both');
      const freeText = options.find((option) => option.isFreeText);
      if (!freeText || !input.text.trim()) throw new Error('This prompt does not accept free text');
      selected = [{ ...freeText, label: input.text.trim() }];
    } else {
      const ids = input.optionIds ?? [];
      if (new Set(ids).size !== ids.length) throw new Error('Duplicate option IDs');
      selected = ids.map((id) => {
        const option = options.find((candidate) => candidate.id === id && !candidate.isFreeText);
        if (!option) throw new Error('Unknown option ID');
        return option;
      });
    }
    return this.consumeSelection({ flowPrompt: prompt, voterIdentityId: input.owner.actorIdentityId,
      voterWid: input.actorWid, selectedOptions: selected,
      rawSelection: { ids: selected.map((option) => option.id), names: selected.map((option) => option.label), numbers: selected.map((option) => option.number) },
      source: 'assistant_workflow'
    });
  }

  async prompt(input: HostFlowPromptInput, transport: TransportAdapter): Promise<FlowPromptPromptResult> {
    const normalized = normalizePromptInput(input, this.fallbackT, this.runtimeBindingId);
    const expirationNoticeText = resolvedExpirationNoticeText(normalized, this.fallbackT);
    const deliveryKey = normalized.questionSendOptions?.idempotencyKey?.trim() || `flow-prompt:${randomUUID()}`;
    const conversations = new CommandConversationService(this.db);
    const inherited = commandConversationExecution.getStore();
    const conversation = input.commandConversationId
      ? inherited?.id === input.commandConversationId ? inherited : await conversations.load(input.commandConversationId, this.runtimeBindingId)
      : inherited;
    if (input.commandConversationId && !conversation) throw new Error('Prompt command conversation is unavailable.');
    if (input.interactionRole === 'result') normalized.commandConversationId = undefined;
    if (conversation && input.interactionRole !== 'result') {
      if (normalized.eligibleVoterIdentityIds.some(id => id !== conversation.actorIdentityId)) {
        throw new Error('A command clarification must belong to its requester; declare shared participation as a result.');
      }
      normalized.commandConversationId = conversation.id;
      normalized.recipientWids = [await conversations.question(conversation, deliveryKey)];
      normalized.privateDeliveryFallback = undefined;
      if (normalized.questionSendOptions) {
        // Drop the option rather than blank it: a key left behind made every native control in a command
        // conversation ineligible, and a form or tap confirmation, which has no other presentation, failed to send.
        const { privateDeliveryFallback: _private, ...questionSendOptions } = normalized.questionSendOptions;
        normalized.questionSendOptions = questionSendOptions;
      }
    }
    let flowPrompt: FlowPromptWithMessages;
    if (normalized.flowSessionId) {
      const previous = await this.db.flowPrompt.findUnique({ where: { deliveryKey }, select: { id: true } });
      const backControlSubject = normalized.visibleOptions.some((option) => option.control)
        ? parseRuntimeBoundPromptSubjectType(normalized.subjectType)
        : undefined;
      const deliveryPlan = previous ? undefined
        : await buildFlowPromptDeliveryPlan(normalized, deliveryKey, transport, this.identityAddresses, await this.readNativeControlPolicy());
      flowPrompt = await this.db.$transaction(async (tx) => {
        const sessions = await tx.$queryRaw<Array<{
          id: string;
          status: FlowSessionStatus;
          runtimeBindingId: string;
        }>>(Prisma.sql`
          SELECT "id", "status", "runtimeBindingId"
          FROM "FlowSession"
          WHERE "id" = ${normalized.flowSessionId}
          FOR UPDATE
        `);
        const session = sessions[0];
        if (
          sessions.length !== 1
          || !session
          || session.id !== normalized.flowSessionId
          || session.status !== FlowSessionStatus.ACTIVE
          || (this.runtimeBindingId !== undefined && session.runtimeBindingId !== this.runtimeBindingId)
          || (backControlSubject !== undefined && session.runtimeBindingId !== backControlSubject.runtimeBindingId)
        ) {
          throw new Error(`FlowSession ${normalized.flowSessionId} is not active for prompt creation.`);
        }
        const existing = await tx.flowPrompt.findUnique({
          where: { deliveryKey },
          include: { messages: true }
        });
        if (existing) {
          return existing;
        }
        if (!deliveryPlan) throw new Error('The saved flow prompt delivery plan disappeared.');
        return tx.flowPrompt.create({
          data: pendingFlowPromptData(normalized, deliveryKey, deliveryPlan, expirationNoticeText),
          include: { messages: true }
        });
      });
    } else {
      const existing = await this.db.flowPrompt.findUnique({
        where: { deliveryKey },
        include: { messages: true }
      });
      if (existing) {
        flowPrompt = existing;
      } else {
        const deliveryPlan = await buildFlowPromptDeliveryPlan(
          normalized,
          deliveryKey,
          transport,
          this.identityAddresses,
          await this.readNativeControlPolicy()
        );
        try {
          flowPrompt = await this.db.flowPrompt.create({
            data: pendingFlowPromptData(normalized, deliveryKey, deliveryPlan, expirationNoticeText),
            include: { messages: true }
          });
        } catch (error) {
          const raced = await this.db.flowPrompt.findUnique({
            where: { deliveryKey },
            include: { messages: true }
          });
          if (!raced) {
            throw error;
          }
          flowPrompt = raced;
        }
      }
    }
    assertMatchingFlowPromptDelivery(flowPrompt, normalized, deliveryKey, expirationNoticeText);
    if (!flowPrompt.flowSessionId && flowPrompt.expiresAt) {
      await scheduleFlowPromptExpirationJob(this.queue, flowPrompt.id, flowPrompt.expiresAt);
    }
    let plan = parseFlowPromptDeliveryPlan(flowPrompt.deliveryPlanJson);
    if (!plan) {
      throw new Error(`FlowPrompt ${flowPrompt.id} is missing a valid durable delivery plan.`);
    }
    // Remember only a language the caller chose; the default must not outrank the voter's.
    if (input.t) this.promptTranslators.set(flowPrompt.id, input.t);
    let delivery: FlowPromptDeliveryDispatchResult;
    try {
      delivery = await this.dispatchDeliveryPlan(flowPrompt, plan, transport);
    } catch (error) {
      // A refused form or tap confirmation changes the step's own mode, which only the flow engine owns.
      if (!isNativePresentationRefusedError(error) || (normalized.nativeSpec && normalized.nativeSpec.kind !== 'carousel')) throw error;
      ({ flowPrompt, plan } = await this.replaceRefusedNativePlan(flowPrompt, normalized, deliveryKey, transport, error));
      delivery = await this.dispatchDeliveryPlan(flowPrompt, plan, transport);
    }
    if (delivery.completedNow) {
      await this.recordCompletedPromptDelivery(flowPrompt, plan, delivery).catch((error) => {
        logger.warn({ error, flowPromptId: flowPrompt.id }, 'FlowPrompt delivery completed but post-delivery bookkeeping failed');
      });
    }

    return {
      flowPromptId: flowPrompt.id,
      messageIds: delivery.messageIds,
      hasPollMessages: delivery.pollMessageIds.length > 0,
      deliveryCompletedNow: delivery.completedNow,
      ...(delivery.privateDeliveryFallback ? { privateDeliveryFallback: delivery.privateDeliveryFallback } : {})
    };
  }

  private async dispatchDeliveryPlan(
    flowPrompt: FlowPrompt,
    plan: FlowPromptDeliveryPlan,
    transport: TransportAdapter,
    allowRouteSwitch = true
  ): Promise<FlowPromptDeliveryDispatchResult> {
    if (flowPrompt.status === FlowPromptStatus.CANCELLED || flowPrompt.status === FlowPromptStatus.EXPIRED) {
      throw new Error(`FlowPrompt ${flowPrompt.id} is no longer deliverable.`);
    }
    const route = flowPromptDeliveryRoute(flowPrompt.deliveryRoute);
    const parts = activeFlowPromptDeliveryParts(plan, route);
    if (parts.length === 0) {
      throw new Error(`FlowPrompt ${flowPrompt.id} has no ${route} delivery parts.`);
    }

    let messages = await this.db.flowPromptMessage.findMany({
      where: { flowPromptId: flowPrompt.id }
    });
    const messagesByPart = new Map(messages.flatMap((message) =>
      message.deliveryPartKey ? [[message.deliveryPartKey, message] as const] : []
    ));
    try {
      for (const part of parts) {
        if (messagesByPart.has(part.key)) {
          continue;
        }
        if (flowPrompt.commandConversationId) {
          const conversations = new CommandConversationService(this.db);
          const conversation = await conversations.load(flowPrompt.commandConversationId, this.runtimeBindingId);
          if (!conversation) throw new Error('Prompt command conversation is unavailable.');
          await conversations.beforePrivateDelivery(conversation, part.chatId, transport,
            this.promptTranslators.get(flowPrompt.id) ?? this.fallbackT);
        }
        const sent = part.messageKind === 'native' ? await this.sendNativePart(flowPrompt, part, transport) : await sendFlowPromptDeliveryPart(transport, part);
        if (!sent.messageId) {
          throw new TransportDeliveryError(
            `FlowPrompt delivery part ${part.key} did not return a WhatsApp message id.`,
            'unknown',
            'delivery_unknown'
          );
        }
        if (part.messageKind === 'native' && parseSerializedWhatsAppMessageId(sent.messageId)?.stanzaId !== flowPrompt.nativeStanzaId)
          throw new TransportDeliveryError('Native prompt receipt does not match the reserved parent.', 'unknown', 'delivery_unknown');
        const persisted = await this.persistDeliveryReceipt(flowPrompt.id, part, {
          messageId: sent.messageId,
          deliveryChatId: sent.deliveryChatId ?? part.chatId
        });
        messagesByPart.set(part.key, persisted);
      }
    } catch (error) {
      await this.recordPromptDeliveryFailure(flowPrompt.id, error).catch(() => undefined);
      const primaryReceiptExists = plan.primaryParts.some((part) => messagesByPart.has(part.key));
      if (
        allowRouteSwitch && !flowPrompt.commandConversationId &&
        route === 'primary' &&
        !primaryReceiptExists &&
        hasFlowPromptDeliveryFallback(plan) &&
        isDefinitelyNotSentTransportError(error) &&
        isPrivateAddressUnavailableTransportError(error)
      ) {
        const switched = await this.db.flowPrompt.updateMany({
          where: {
            id: flowPrompt.id,
            status: FlowPromptStatus.PENDING_DELIVERY,
            deliveryRoute: 'primary',
            deliveryCompletedAt: null,
            messages: {
              none: { deliveryPartKey: { in: plan.primaryParts.map((part) => part.key) } }
            }
          },
          data: {
            deliveryRoute: 'fallback',
            deliveryLastOutcome: 'not_sent',
            deliveryLastError: errorMessage(error)
          }
        });
        if (switched.count === 1) {
          return this.dispatchDeliveryPlan({
            ...flowPrompt,
            deliveryRoute: 'fallback',
            deliveryLastError: errorMessage(error)
          }, plan, transport, false);
        }
        const current = await this.db.flowPrompt.findUnique({
          where: { id: flowPrompt.id },
          include: { messages: true }
        });
        if (current?.deliveryRoute === 'fallback') {
          return this.dispatchDeliveryPlan(current, plan, transport, false);
        }
      }
      throw error;
    }

    messages = await this.db.flowPromptMessage.findMany({
      where: {
        flowPromptId: flowPrompt.id,
        deliveryPartKey: { in: parts.map((part) => part.key) }
      }
    });
    const persistedByPart = new Map(messages.flatMap((message) =>
      message.deliveryPartKey ? [[message.deliveryPartKey, message] as const] : []
    ));
    if (parts.some((part) => !persistedByPart.has(part.key))) {
      throw new TransportDeliveryError(
        `FlowPrompt ${flowPrompt.id} is missing a durable receipt for a delivered part.`,
        'unknown',
        'delivery_unknown'
      );
    }

    const completed = await this.db.flowPrompt.updateMany({
      where: {
        id: flowPrompt.id,
        status: FlowPromptStatus.PENDING_DELIVERY,
        deliveryRoute: route,
        deliveryCompletedAt: null,
        ...(flowPrompt.flowSessionId ? {
          flowSession: {
            is: {
              status: FlowSessionStatus.ACTIVE,
              ...(this.runtimeBindingId !== undefined
                ? { runtimeBindingId: this.runtimeBindingId }
                : {})
            }
          }
        } : {})
      },
      data: {
        status: FlowPromptStatus.OPEN,
        deliveryCompletedAt: new Date(),
        deliveryLastOutcome: 'accepted',
        deliveryLastError: null,
        deliveryFailedAt: null
      }
    });
    if (completed.count && flowPrompt.nativeBindingId && this.onNativeLock)
      await this.finishNativeReply(flowPrompt.id, transport).then(result => {
        if (result.handled && result.locked) this.onNativeLock?.(result.lock);
      });
    const orderedMessages = parts.map((part) => persistedByPart.get(part.key)).filter(isDefined);
    const messageIds = orderedMessages.map((message) => message.pollWaMsgId);
    const pollMessageIds = orderedMessages
      .filter((message) => message.messageKind === FLOW_PROMPT_MESSAGE_KIND_POLL)
      .map((message) => message.pollWaMsgId);
    return {
      messageIds,
      pollMessageIds,
      route,
      privateDeliveryFallback: privateDeliveryFallbackResultForPlan(
        plan,
        route,
        route === 'fallback' ? flowPrompt.deliveryLastError ?? undefined : undefined
      ),
      completedNow: completed.count === 1
    };
  }

  private async persistDeliveryReceipt(
    flowPromptId: string,
    part: FlowPromptDeliveryPart,
    sent: { messageId: string; deliveryChatId: string }
  ): Promise<FlowPromptMessage> {
    const existing = await this.db.flowPromptMessage.findUnique({
      where: { deliveryPartKey: part.key }
    });
    if (existing) {
      assertMatchingDeliveryReceipt(existing, flowPromptId, part, sent.messageId);
      return existing;
    }
    try {
      return await this.db.flowPromptMessage.create({
        data: {
          flowPromptId,
          chatId: sent.deliveryChatId,
          pollWaMsgId: sent.messageId,
          messageKind: part.messageKind,
          deliveryPartKey: part.key
        }
      });
    } catch (error) {
      const raced = await this.db.flowPromptMessage.findUnique({
        where: { deliveryPartKey: part.key }
      });
      if (!raced) {
        throw error;
      }
      assertMatchingDeliveryReceipt(raced, flowPromptId, part, sent.messageId);
      return raced;
    }
  }

  private recordPromptDeliveryFailure(flowPromptId: string, error: unknown): Promise<unknown> {
    return this.db.flowPrompt.update({
      where: { id: flowPromptId },
      data: {
        deliveryLastOutcome: error instanceof TransportDeliveryError ? error.certainty : isNativePresentationRefusedError(error) ? 'not_sent' : 'unknown',
        deliveryLastError: errorMessage(error),
        deliveryFailedAt: new Date()
      }
    });
  }

  private async recordCompletedPromptDelivery(
    flowPrompt: FlowPrompt,
    plan: FlowPromptDeliveryPlan,
    delivery: FlowPromptDeliveryDispatchResult
  ): Promise<void> {
    if (delivery.pollMessageIds.length > 0 && plan.scheduleReconciliation) {
      await scheduleFlowPromptReconciliationJobs(this.queue, flowPrompt.id, flowPrompt.expiresAt ?? undefined);
    }
    await this.audit.record({
      action: 'flow_prompt.created',
      targetJson: {
        flowPromptId: flowPrompt.id,
        purpose: flowPrompt.purpose,
        subjectId: flowPrompt.subjectId ?? undefined
      },
      metadataJson: {
        selectionRule: flowPrompt.selectionRule,
        minSelections: flowPrompt.minSelections,
        maxSelections: flowPrompt.maxSelections,
        maxOptionsPerPoll: plan.maxOptionsPerPoll,
        presentationDecisions: plan.presentationDecisions,
        deliveryRoute: delivery.route,
        messageIds: delivery.messageIds
      }
    });
  }

  /** Replans a never-sent native prompt as the poll or text it would have been without native controls. */
  private async replaceRefusedNativePlan(
    flowPrompt: FlowPromptWithMessages,
    normalized: NormalizedFlowPromptPromptInput,
    deliveryKey: string,
    transport: TransportAdapter,
    refusal: NativePresentationRefusedError
  ): Promise<{ flowPrompt: FlowPromptWithMessages; plan: FlowPromptDeliveryPlan }> {
    const replacement = await buildFlowPromptDeliveryPlan({ ...normalized, nativeRefused: true }, deliveryKey, transport, this.identityAddresses);
    await this.db.flowPrompt.updateMany({
      where: {
        id: flowPrompt.id,
        status: FlowPromptStatus.PENDING_DELIVERY,
        deliveryCompletedAt: null,
        deliveryPlanJson: { equals: flowPrompt.deliveryPlanJson as unknown as Prisma.InputJsonValue }
      },
      data: {
        deliveryPlanJson: flowPromptDeliveryPlanJson(replacement),
        nativeBindingId: null,
        nativeRecipientIdentityId: null,
        nativeStanzaId: null
      }
    });
    const current = await this.db.flowPrompt.findUniqueOrThrow({ where: { id: flowPrompt.id }, include: { messages: true } });
    const plan = parseFlowPromptDeliveryPlan(current.deliveryPlanJson);
    if (!plan || plan.primaryParts.some((part) => part.messageKind === 'native')) throw refusal;
    logger.warn({ flowPromptId: flowPrompt.id, error: refusal.cause }, 'WhatsApp refused a native flow control; sending the prompt without it');
    return { flowPrompt: current, plan };
  }

  private async sendNativePart(prompt: FlowPrompt, part: Extract<FlowPromptDeliveryPart, {messageKind: 'native'}>, transport: TransportAdapter): Promise<import('../../platform/transport/transportTypes').OutboundSendResult> {
    const binding = prompt.nativeBindingId!;
    const parentMatches = async (id?: string) => {
      const parent = id && parseSerializedWhatsAppMessageId(id);
      if (!parent || !parent.fromMe || parent.stanzaId !== prompt.nativeStanzaId) return false;
      if (parent.remoteChatId === part.chatId) return true;
      if (part.chatId.endsWith('@g.us') || parent.remoteChatId.endsWith('@g.us')) return false;
      return (await this.identityAddresses.resolveStableIdentity(parent.remoteChatId)).identityId === prompt.nativeRecipientIdentityId;
    };
    const saved = await executeNativeOnce(this.db, binding, part.idempotencyKey, part.content, async () => {
      const result = await sendFlowPromptDeliveryPart(transport, part);
      if (!result.messageId || !await parentMatches(result.messageId))
        throw new TransportDeliveryError('Native parent receipt requires reconciliation.', 'unknown', 'delivery_unknown');
      return { messageId: result.messageId };
    }, result => ({ messageId: (result as {messageId: string}).messageId })).catch((error: unknown) => {
      // Nothing was sent (the intent stays retryable), but this control would be refused again.
      throw nativeControlRefused(error) ? new NativePresentationRefusedError(prompt.id, error) : error;
    }) as { result?: {messageId: string} };
    if (saved.result) return saved.result;
    // A validated recipient reply or the exact outbound message establishes a lost receipt.
    const current = await this.db.flowPrompt.findUniqueOrThrow({ where: { id: prompt.id } });
    if (current.nativeReplyPending) return { messageId: 'true_' + part.chatId + '_' + prompt.nativeStanzaId };
    const recent = await transport.getChatMessages(part.chatId, { fromMe: true, limit: 50 }).catch(() => []);
    const original = recent.find(message => message.fromMe && parseSerializedWhatsAppMessageId(message.id)?.stanzaId === prompt.nativeStanzaId);
    if (original && await parentMatches(original.id)) return { messageId: original.id };
    throw new TransportDeliveryError('Native prompt is awaiting evidence of delivery.', 'unknown', 'delivery_unknown');
  }

  onNativeLock?: (lock: FlowPromptLock) => void;
  /**
   * The person typed instead of answering a native control. The engine continues the rest of the session as
   * text, and resends a native form or tap confirmation as typed replies; true when it resent the step.
   */
  onNativeUnseen?: (prompt: FlowPrompt) => Promise<boolean>;
  /** The account's native control setting; every type is on when none is wired. */
  nativeControlPolicy?: () => Promise<NativeControlPolicy>;

  async readNativeControlPolicy(): Promise<NativeControlPolicy> {
    // The setting changes only how a question looks, so an unreadable setting keeps the defaults.
    return this.nativeControlPolicy ? this.nativeControlPolicy().catch(() => DEFAULT_NATIVE_CONTROL_POLICY) : DEFAULT_NATIVE_CONTROL_POLICY;
  }

  async recoverNativeReplies(transport: TransportAdapter): Promise<void> {
    if (!this.runtimeBindingId || !this.db.flowPrompt?.findMany) return;
    let after: string | undefined;
    for (;;) {
      const rows = await this.db.flowPrompt.findMany({ where: {
        ...(after ? { id: { gt: after } } : {}), nativeBindingId: this.runtimeBindingId, nativeReplyPending: true, status: FlowPromptStatus.OPEN
      }, select: { id: true }, orderBy: { id: 'asc' }, take: 50 });
      for (const row of rows) {
        // One unreadable saved reply must not keep every later reply from being applied.
        const result = await this.finishNativeReply(row.id, transport).catch((error: unknown) => {
          logger.warn({ error, flowPromptId: row.id }, 'Could not apply a saved native flow reply');
          return undefined;
        });
        if (result?.handled && result.locked) this.onNativeLock?.(result.lock);
      }
      if (rows.length < 50) return;
      after = rows[rows.length - 1]!.id;
    }
  }

  /**
   * WhatsApp Web answers an inline form without quoting it. The answer belongs to the sender's open form in this
   * private chat that has every field it answers; with none, or more than one, it is left to the typed-reply path.
   */
  private async unquotedFormParent(incoming: NormalizedMessage): Promise<WhatsAppMessageKeyParts | undefined> {
    const content = incoming.nativeContent;
    const binding = this.runtimeBindingId;
    if (!binding || content?.kind !== 'form-response' || content.form !== 'form_message' || content.parentId || incoming.context !== 'private') return undefined;
    const keys = Object.keys(content.answers);
    if (!keys.length) return undefined;
    const voter = await this.identityAddresses.resolveStableIdentity(incoming.senderWid);
    const open = await this.db.flowPrompt.findMany({ where: {
      nativeBindingId: binding, nativeRecipientIdentityId: voter.identityId, nativeStanzaId: { not: null },
      status: { in: ['PENDING_DELIVERY', 'OPEN'] }, nativeReplyJson: { equals: Prisma.DbNull }
    }, select: { nativeStanzaId: true, deliveryPlanJson: true }, orderBy: { createdAt: 'desc' }, take: 10 });
    const matches = open.flatMap((prompt) => {
      const part = parseFlowPromptDeliveryPlan(prompt.deliveryPlanJson)?.primaryParts.find((p) => p.messageKind === 'native');
      const fields = part?.messageKind === 'native' ? part.content.fields : undefined;
      return part && fields && prompt.nativeStanzaId && keys.every((key) => fields.some((field) => field.id === key))
        ? [{ fromMe: true, remoteChatId: part.chatId, stanzaId: prompt.nativeStanzaId }] : [];
    });
    return matches.length === 1 ? matches[0] : undefined;
  }

  async observeNativeReply(incoming: NormalizedMessage, transport: TransportAdapter): Promise<FlowPromptObservationResult> {
    const invalid = { handled: true, locked: false, reason: 'invalid_selection' } as const;
    if (!this.runtimeBindingId || incoming.isHistoryMessage || incoming.isEditedAfterReceivedAsHistory || incoming.isForwarded || incoming.fromMe ||
        incoming.archive?.observationKind === 'update') return invalid;
    const replyTo = parseSerializedWhatsAppMessageId(incoming.replyTo?.messageId);
    const quoted = replyTo?.fromMe ? replyTo : await this.unquotedFormParent(incoming);
    if (!quoted?.fromMe) return { handled: false };
    const voter = await this.identityAddresses.resolveStableIdentity(incoming.senderWid);
    const parent = await this.db.flowPrompt.findUnique({ where: {
      nativeBindingId_nativeRecipientIdentityId_nativeStanzaId: {
        nativeBindingId: this.runtimeBindingId, nativeRecipientIdentityId: voter.identityId, nativeStanzaId: quoted.stanzaId
      }
    }, include: { flowSession: true } });
    if (!parent) return { handled: false };
    if (parent.deliveryRoute !== 'primary' || !isEligibleVoterIdentity(parent, voter.identityId) ||
      (parent.expiresAt && parent.expiresAt <= new Date())) return invalid;
    const session = parent.flowSession;
    if (session) {
      const state = session.stateJson as { currentStepId?: string; promptDelivery?: { deliveryKey?: string } };
      if (session.status !== 'ACTIVE' || session.runtimeBindingId !== this.runtimeBindingId || session.identityId !== voter.identityId ||
          state.currentStepId !== parent.stepId || state.promptDelivery?.deliveryKey !== parent.deliveryKey) return invalid;
    }
    const plan = parseFlowPromptDeliveryPlan(parent.deliveryPlanJson);
    const part = plan?.primaryParts.find(p => p.messageKind === 'native');
    if (!part || part.messageKind !== 'native' ||
      (incoming.nativeContent?.kind === 'form-response' && (incoming.nativeContent.parentId ?? quoted.stanzaId) !== quoted.stanzaId)) return invalid;
    if (incoming.context === 'group') {
      if (part.content.prompt.kind !== 'carousel' || incoming.chatId !== part.chatId || quoted.remoteChatId !== part.chatId) return invalid;
    } else {
      if (incoming.context !== 'private' || part.chatId.endsWith('@g.us')) return invalid;
      const chat = await this.identityAddresses.resolveStableIdentity(incoming.chatId);
      if (chat.identityId !== voter.identityId ||
        (await this.identityAddresses.resolveStableIdentity(quoted.remoteChatId)).identityId !== chat.identityId) return invalid;
    }
    const selection = nativeReplySelection(part.content, incoming);
    if (!selection) return invalid;
    const saved = await this.db.flowPrompt.updateMany({ where: {
      id: parent.id, status: { in: ['PENDING_DELIVERY','OPEN'] }, nativeReplyJson: { equals: Prisma.DbNull }
    }, data: { nativeReplyPending: true, nativeReplyJson: { ...selection, voterWid: voter.canonicalWid, voterIdentityId: voter.identityId } } });
    if (!saved.count) {
      logger.debug({ flowPromptId: parent.id }, 'Suppressed duplicate native flow reply');
      return { handled: true, locked: false, reason: 'already_closed' };
    }
    if (parent.status === 'PENDING_DELIVERY' && parent.deliveryFailedAt && plan)
      await this.dispatchDeliveryPlan(parent, plan, transport);
    return this.finishNativeReply(parent.id, transport);
  }

  private async finishNativeReply(id: string, transport: TransportAdapter): Promise<FlowPromptObservationResult> {
    const prompt = await this.db.flowPrompt.findUnique({ where: { id } });
    if (!prompt?.nativeReplyPending || prompt.status !== 'OPEN') return { handled: true, locked: false, reason: 'already_closed' };
    const saved = savedFlowReply.parse(prompt.nativeReplyJson);
    const option = readOptions(prompt).find(o => o.id === saved.optionId);
    if (!option) throw new Error('Saved native reply has no matching prompt option.');
    return this.consumeSelection({ flowPrompt: prompt, voterIdentityId: saved.voterIdentityId, voterWid: saved.voterWid,
      selectedOptions: [option], rawSelection: { ids: [option.id], names: [option.label], numbers: [option.number] },
      source: 'native', transport });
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
    if (message.flowPrompt.selectionRule === PollSelectionRule.MULTIPLE) {
      return { handled: true, locked: false, reason: 'unsupported_multiple_poll' };
    }
    const voter = await this.identityAddresses.resolveStableIdentity(vote.voterWid);
    return this.consumeSelection({
      flowPrompt: message.flowPrompt,
      message,
      voterIdentityId: voter.identityId,
      voterWid: voter.canonicalWid,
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
    const voter = await this.identityAddresses.resolveStableIdentity(input.voterWid);
    return this.consumeSelection({
      flowPrompt,
      message,
      voterIdentityId: voter.identityId,
      voterWid: voter.canonicalWid,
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
          ? { in: [FlowPromptStatus.PENDING_DELIVERY, FlowPromptStatus.OPEN, FlowPromptStatus.LOCKED] }
          : { in: [FlowPromptStatus.PENDING_DELIVERY, FlowPromptStatus.OPEN] }
      },
      data: { status: FlowPromptStatus.CANCELLED }
    });
    return result.count;
  }

  /** Snapshot IDs before retiring navigation, so a late cancellation cannot close its replacement. */
  async listActiveStandalonePrompts(input: { purpose: string; subjectType: string; identityId: string }): Promise<Array<{ id: string; subjectId: string | null }>> {
    if (!promptSubjectBelongsToRuntime(input.subjectType, this.runtimeBindingId)) return [];
    return this.db.flowPrompt.findMany({
      where: {
        purpose: input.purpose,
        subjectType: input.subjectType,
        flowSessionId: null,
        eligibleVoterIdentityIdsJson: { array_contains: [input.identityId] },
        status: { in: [FlowPromptStatus.PENDING_DELIVERY, FlowPromptStatus.OPEN, FlowPromptStatus.LOCKED] }
      },
      select: { id: true, subjectId: true }
    });
  }

  async cancelStandalonePromptIds(input: { purpose: string; subjectType: string; ids: string[] }): Promise<number> {
    if (!input.ids.length || !promptSubjectBelongsToRuntime(input.subjectType, this.runtimeBindingId)) return 0;
    const result = await this.db.flowPrompt.updateMany({
      where: {
        id: { in: input.ids }, purpose: input.purpose, subjectType: input.subjectType,
        flowSessionId: null,
        status: { in: [FlowPromptStatus.PENDING_DELIVERY, FlowPromptStatus.OPEN, FlowPromptStatus.LOCKED] }
      },
      data: { status: FlowPromptStatus.CANCELLED }
    });
    return result.count;
  }

  /**
   * Cancels the open menus that are not part of a flow (help navigation,
   * confirmations) addressed to this actor in this chat, so `/cancel` frees the
   * chat even when no flow session is active.
   */
  async cancelOpenStandalonePrompts(input: {
    chatId: string;
    voterWid: string;
    fromMe?: boolean | undefined;
  }): Promise<number> {
    const flowPromptMessage = (this.db as unknown as {
      flowPromptMessage?: Pick<PrismaClient['flowPromptMessage'], 'findMany'> | undefined;
    }).flowPromptMessage;
    if (!flowPromptMessage) return 0;
    const chatIds = await this.resolvePlainReplyChatIds(input);
    const messages = await flowPromptMessage.findMany({
      where: {
        chatId: { in: chatIds },
        flowPrompt: {
          status: FlowPromptStatus.OPEN,
          flowSessionId: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
        }
      },
      include: { flowPrompt: true },
      orderBy: { createdAt: 'desc' },
      take: 20
    }) as FlowPromptMessageWithPoll[];
    const voter = await this.identityAddresses.resolveStableIdentity(input.voterWid);
    let cancelled = 0;
    const seen = new Set<string>();
    for (const message of messages) {
      const prompt = message.flowPrompt;
      if (seen.has(prompt.id) || prompt.flowSessionId || prompt.status !== FlowPromptStatus.OPEN) continue;
      seen.add(prompt.id);
      if (!promptSubjectBelongsToRuntime(prompt.subjectType, this.runtimeBindingId)) continue;
      if (!isEligibleVoterIdentity(prompt, voter.identityId)) continue;
      const result = await this.db.flowPrompt.updateMany({
        where: { id: prompt.id, status: FlowPromptStatus.OPEN },
        data: { status: FlowPromptStatus.CANCELLED }
      });
      cancelled += result.count;
    }
    return cancelled;
  }

  async cancelByFlowSessionId(flowSessionId: string): Promise<number> {
    const result = await this.db.flowPrompt.updateMany({
      where: {
        flowSessionId,
        status: { in: [FlowPromptStatus.PENDING_DELIVERY, FlowPromptStatus.OPEN, FlowPromptStatus.LOCKED] }
      },
      data: { status: FlowPromptStatus.CANCELLED }
    });
    return result.count;
  }

  async expireIfDue(
    flowPromptId: string,
    transport: TransportAdapter,
    now = new Date()
  ): Promise<FlowPromptExpirationResult> {
    let flowPrompt = await this.db.flowPrompt.findUnique({
      where: { id: flowPromptId }
    });
    if (!flowPrompt) {
      return { status: 'missing', flowPromptId };
    }
    if (!promptSubjectBelongsToRuntime(flowPrompt.subjectType, this.runtimeBindingId)) {
      return { status: 'inactive', flowPromptId };
    }
    if (flowPrompt.flowSessionId) {
      return { status: 'session-owned', flowPromptId };
    }
    if (!flowPrompt.expiresAt) {
      return { status: 'inactive', flowPromptId };
    }
    if (flowPrompt.expiresAt > now) {
      await scheduleFlowPromptExpirationJob(this.queue, flowPrompt.id, flowPrompt.expiresAt);
      return { status: 'deferred', flowPromptId, expiresAt: flowPrompt.expiresAt };
    }
    if (
      flowPrompt.status === FlowPromptStatus.PENDING_DELIVERY
      || flowPrompt.status === FlowPromptStatus.OPEN
    ) {
      const expired = await this.db.flowPrompt.updateMany({
        where: {
          id: flowPrompt.id,
          status: { in: [FlowPromptStatus.PENDING_DELIVERY, FlowPromptStatus.OPEN] },
          expiresAt: { lte: now }
        },
        data: { status: FlowPromptStatus.EXPIRED }
      });
      if (expired.count === 1) {
        flowPrompt = { ...flowPrompt, status: FlowPromptStatus.EXPIRED };
      } else {
        const raced = await this.db.flowPrompt.findUnique({ where: { id: flowPrompt.id } });
        if (!raced) {
          return { status: 'missing', flowPromptId };
        }
        flowPrompt = raced;
      }
    }
    if (flowPrompt.status !== FlowPromptStatus.EXPIRED) {
      return { status: 'inactive', flowPromptId };
    }
    // Apply the policy at dispatch time too: old menus and queued jobs may still
    // contain the former generic workflow-expired text after an upgrade.
    if (silentlyExpires(flowPrompt.purpose) || flowPrompt.expirationNoticeSentAt || !flowPrompt.expirationNoticeText) {
      return {
        status: 'expired',
        flowPromptId,
        noticeSent: Boolean(flowPrompt.expirationNoticeSentAt)
      };
    }
    if (!flowPrompt.deliveryCompletedAt) {
      await this.db.flowPrompt.updateMany({
        where: {
          id: flowPrompt.id,
          status: FlowPromptStatus.EXPIRED,
          expirationNoticeSentAt: null
        },
        data: {
          expirationNoticeSentAt: now,
          expirationNoticeLastError: null
        }
      });
      return { status: 'expired', flowPromptId, noticeSent: false };
    }

    try {
      const plan = parseFlowPromptDeliveryPlan(flowPrompt.deliveryPlanJson);
      if (!plan) {
        throw new Error(`FlowPrompt ${flowPrompt.id} is missing a valid durable delivery plan.`);
      }
      const route = flowPromptDeliveryRoute(flowPrompt.deliveryRoute);
      const chatIds = unique(activeFlowPromptDeliveryParts(plan, route).map((part) => part.chatId));
      if (chatIds.length === 0) {
        throw new Error(`FlowPrompt ${flowPrompt.id} has no active expiry-notice destination.`);
      }
      for (const [index, chatId] of chatIds.entries()) {
        await transport.sendText(chatId, flowPrompt.expirationNoticeText, {
          idempotencyKey: `flow-prompt:${flowPrompt.id}:expired:${index}`,
          requiredRemoteChatId: chatId
        });
      }
      await this.db.flowPrompt.updateMany({
        where: {
          id: flowPrompt.id,
          status: FlowPromptStatus.EXPIRED,
          expirationNoticeSentAt: null
        },
        data: {
          expirationNoticeSentAt: now,
          expirationNoticeLastError: null
        }
      });
      return { status: 'expired', flowPromptId, noticeSent: true };
    } catch (error) {
      await this.db.flowPrompt.updateMany({
        where: {
          id: flowPrompt.id,
          status: FlowPromptStatus.EXPIRED,
          expirationNoticeSentAt: null
        },
        data: { expirationNoticeLastError: errorMessage(error) }
      });
      throw error;
    }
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
    incoming?: NormalizedMessage | undefined;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
    t?: TranslateFn | undefined;
    /** Resolved only when the reply reaches a prompt, for feedback in the voter's language. */
    resolveT?: (() => Promise<TranslateFn | undefined>) | undefined;
  }): Promise<FlowPromptObservationResult> {
    if (coreFlowControlCommand(input.body)) {
      return { handled: false };
    }
    const message = await this.db.flowPromptMessage.findUnique({
      where: { pollWaMsgId: input.quotedMessageId },
      include: { flowPrompt: true }
    }) as FlowPromptMessageWithPoll | null;
    if (!message || !promptSubjectBelongsToRuntime(message.flowPrompt.subjectType, this.runtimeBindingId)) {
      return { handled: false };
    }
    const voter = await this.identityAddresses.resolveStableIdentity(input.voterWid);
    if (message.messageKind === FLOW_PROMPT_MESSAGE_KIND_HELP_OFFER) {
      const help = this.flowChoiceHelpInput(message, voter.identityId, input);
      if (help) await this.choiceHelp?.accept(help).catch(() => false);
      return { handled: true, locked: false, reason: 'help_handled' };
    }
    const options = readOptions(message.flowPrompt);
    if (isSlashPrefixedReply(input.body) && hasFreeTextOption(options)) {
      return { handled: false };
    }
    const parsed = parseFlowPromptReply(input.body, options, message.flowPrompt);
    if (parsed.ok && parsed.selectedOptions.some(option => option.isFreeText)
      && await this.handleExplicitChoiceHelp(message, voter.identityId, input)) {
      return { handled: true, locked: false, reason: 'help_handled' };
    }
    if (!parsed.ok) {
      if (message.flowPrompt.purpose === ASSISTANT_PROPOSAL_PURPOSE
        && message.flowPrompt.status === FlowPromptStatus.OPEN
        && isEligibleVoterIdentity(message.flowPrompt, voter.identityId)) {
        // A quoted free-form reply from the requester revises the proposal.
        return { handled: false };
      }
      return this.rejectInvalidReply({
        flowPrompt: message.flowPrompt,
        message,
        voterIdentityId: voter.identityId,
        error: parsed.error,
        incoming: input.incoming,
        transport: input.transport,
        t: input.t,
          resolveT: input.resolveT
      });
    }
    return this.consumeSelection({
      flowPrompt: message.flowPrompt,
      message,
      voterIdentityId: voter.identityId,
      voterWid: voter.canonicalWid,
      selectedOptions: parsed.selectedOptions,
      rawSelection: {
        ids: parsed.selectedOptions.map((option) => option.id),
        names: parsed.selectedOptions.map((option) => option.label),
        numbers: parsed.selectedOptions.map((option) => option.number)
      },
      source: 'quoted_reply',
      transport: input.transport,
      t: input.t,
          resolveT: input.resolveT
    });
  }

  async observePlainReply(input: {
    chatId: string;
    voterWid: string;
    body: string;
    incoming?: NormalizedMessage | undefined;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
    t?: TranslateFn | undefined;
    /** Resolved only when the reply reaches a prompt, for feedback in the voter's language. */
    resolveT?: (() => Promise<TranslateFn | undefined>) | undefined;
    /** When the platform received the reply: prompts created after it (by handling this very message) are not matched. */
    promptsCreatedBefore?: Date | undefined;
    /** Only the engine may route named navigation to its exact active session. */
    navigationSessionId?: string | undefined;
    /** Prompt purposes whose menus let typed commands through to the command router. */
    commandPassthroughPurposes?: readonly string[] | undefined;
  }): Promise<FlowPromptObservationResult> {
    if (coreFlowControlCommand(input.body) && !input.navigationSessionId) {
      return { handled: false };
    }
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
          ...(input.navigationSessionId ? { flowSessionId: input.navigationSessionId } : {}),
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
    // WhatsApp echoes some native controls back to the bot's own devices. A prompt's own message is never an answer,
    // not even in the owner's self-chat, where the bot's messages are otherwise the owner's.
    const incomingStanzaId = messageStanzaId(input.incoming?.id);
    if (incomingStanzaId && messages.some((message) => messageStanzaId(message.pollWaMsgId) === incomingStanzaId)) {
      return { handled: true, locked: false, reason: 'ineligible_voter' };
    }
    const seenFlowPromptIds = new Set<string>();
    for (const message of messages) {
      if (message.messageKind === FLOW_PROMPT_MESSAGE_KIND_HELP_OFFER) continue;
      if (input.navigationSessionId && message.flowPrompt.flowSessionId !== input.navigationSessionId) continue;
      if (!promptSubjectBelongsToRuntime(message.flowPrompt.subjectType, this.runtimeBindingId)) {
        continue;
      }
      if (seenFlowPromptIds.has(message.flowPrompt.id)) {
        continue;
      }
      seenFlowPromptIds.add(message.flowPrompt.id);
      // The message that started what then asked this prompt (an assistant request, say) is matched again after the
      // plugins ran: a prompt created while it was being handled cannot be what it answers.
      if (createdAfter(message.flowPrompt, input.promptsCreatedBefore)) {
        continue;
      }
      const options = readOptions(message.flowPrompt);
      // A typed command is not an answer to a free-text prompt, nor to a menu that
      // opted in (help navigation): the command router gets it and the menu stays
      // open. Strict decisions such as confirmations keep owning their replies.
      if (isSlashPrefixedReply(input.body) && !isControlReply(input.body, options)
        && (hasFreeTextOption(options) || (input.commandPassthroughPurposes ?? []).includes(message.flowPrompt.purpose))) {
        return { handled: false };
      }
      const parsed = parseFlowPromptReply(input.body, options, message.flowPrompt);
      const voter = await this.identityAddresses.resolveStableIdentity(input.voterWid);
      if (parsed.ok && parsed.selectedOptions.some(option => option.isFreeText)
        && await this.handleExplicitChoiceHelp(message, voter.identityId, input)) {
        return { handled: true, locked: false, reason: 'help_handled' };
      }
      if (!parsed.ok) {
        return this.rejectInvalidReply({
          flowPrompt: message.flowPrompt,
          message,
          voterIdentityId: voter.identityId,
          error: parsed.error,
          incoming: input.incoming,
          transport: input.transport,
          t: input.t,
          resolveT: input.resolveT
        });
      }
      return this.consumeSelection({
        flowPrompt: message.flowPrompt,
        message,
        voterIdentityId: voter.identityId,
        voterWid: voter.canonicalWid,
        selectedOptions: parsed.selectedOptions,
        rawSelection: {
          ids: parsed.selectedOptions.map((option) => option.id),
          names: parsed.selectedOptions.map((option) => option.label),
          numbers: parsed.selectedOptions.map((option) => option.number)
        },
        source: 'plain_reply',
        transport: input.transport,
        t: input.t,
          resolveT: input.resolveT
      });
    }

    return { handled: false };
  }

  /** A recoverable human decision owns its private replies until its handler acknowledges it. */
  async observePendingPlainReply(input: {
    chatId: string;
    voterWid: string;
    body: string;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
  }, recoverablePurposes: readonly string[]): Promise<FlowPromptObservationResult> {
    if (!recoverablePurposes.length || isSlashPrefixedReply(input.body) || coreFlowControlCommand(input.body)) {
      return { handled: false };
    }
    const chatIds = await this.resolvePlainReplyChatIds(input);
    const messages = await this.db.flowPromptMessage.findMany({
      where: {
        chatId: { in: chatIds },
        flowPrompt: {
          status: FlowPromptStatus.LOCKED,
          purpose: { in: [...recoverablePurposes] },
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
        }
      },
      include: { flowPrompt: true }, orderBy: { createdAt: 'desc' }, take: 20
    });
    const voter = await this.identityAddresses.resolveStableIdentity(input.voterWid);
    return messages.some(message => promptSubjectBelongsToRuntime(message.flowPrompt.subjectType, this.runtimeBindingId)
      && isEligibleVoterIdentity(message.flowPrompt, voter.identityId))
      ? { handled: true, locked: false, reason: 'already_closed' }
      : { handled: false };
  }

  private async resolvePlainReplyChatIds(input: {
    chatId: string;
    voterWid: string;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
  }): Promise<string[]> {
    const voter = await this.identityAddresses.resolveStableIdentity(input.voterWid);
    return unique([input.chatId, voter.deliveryChatId]);
  }

  /**
   * Feedback for a reply uses, in order: the caller's translator, the prompt's
   * flow session, the language the prompt was sent in (in memory, or from its
   * subject after a restart), the voter's own locale, then the default.
   */
  private async replyFeedbackTranslator(
    flowPrompt: Pick<FlowPrompt, 'id' | 'flowSessionId' | 'subjectType' | 'subjectId'>,
    input: { t?: TranslateFn | undefined; resolveT?: (() => Promise<TranslateFn | undefined>) | undefined }
  ): Promise<TranslateFn> {
    if (input.t) return input.t;
    const sessionT = flowPrompt.flowSessionId ? await this.translatorForFlowSession(flowPrompt.flowSessionId) : undefined;
    if (sessionT) return sessionT;
    const promptT = this.promptTranslators.get(flowPrompt.id)
      ?? await this.resolvePromptSubjectTranslator?.(flowPrompt).catch(() => undefined);
    if (promptT) return promptT;
    return (input.resolveT ? await input.resolveT().catch(() => undefined) : undefined) ?? this.fallbackT;
  }

  private async rejectInvalidReply(input: {
    flowPrompt: FlowPrompt;
    message: FlowPromptMessage;
    voterIdentityId: string;
    error: ChoiceReplyError;
    incoming?: NormalizedMessage | undefined;
    transport?: TransportAdapter | undefined;
    t?: TranslateFn | undefined;
    resolveT?: (() => Promise<TranslateFn | undefined>) | undefined;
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
    if (!isEligibleVoterIdentity(input.flowPrompt, input.voterIdentityId)) {
      return { handled: true, locked: false, reason: 'ineligible_voter' };
    }
    if (input.transport && await this.resendUnseenNativeAsText({ ...input, transport: input.transport })) {
      return { handled: true, locked: false, reason: 'invalid_selection' };
    }
    if (input.transport) {
      const t = await this.replyFeedbackTranslator(input.flowPrompt, input);
      const help = this.flowChoiceHelpInput({ ...input.message, flowPrompt: input.flowPrompt }, input.voterIdentityId, { ...input, t });
      const recovery = help ? await this.choiceHelp?.invalid(help, input.error).catch(() => undefined) : undefined;
      if (recovery === 'answered') return { handled: true, locked: false, reason: 'help_handled' };
      const feedback = [
        renderChoiceReplyError(input.error, t),
        renderFlowPromptChoiceInstruction(input.flowPrompt, input.message, t),
        recovery === 'offer' ? t('core.flow.choice.helpOffer') : ''
      ].filter(Boolean).join('\n\n');
      const sent = await input.transport.sendText(input.message.chatId, feedback, {
        quotedMessageId: input.message.pollWaMsgId,
        requiredRemoteChatId: input.message.chatId
      });
      if (sent.messageId) {
        await this.db.flowPromptMessage.create({
          data: {
            flowPromptId: input.flowPrompt.id,
            chatId: input.message.chatId,
            pollWaMsgId: sent.messageId,
            messageKind: recovery === 'offer' ? FLOW_PROMPT_MESSAGE_KIND_HELP_OFFER : FLOW_PROMPT_MESSAGE_KIND_TEXT
          }
        }).catch((error) => {
          logger.warn({ error, flowPromptId: input.flowPrompt.id }, 'Unable to persist FlowPrompt retry reply anchor');
        });
        if (help && recovery === 'offer') await this.choiceHelp?.offered(help, sent.messageId).catch(() => undefined);
      }
    }
    return { handled: true, locked: false, reason: 'invalid_selection' };
  }

  /**
   * A typed reply that answers nothing an open native control offers most likely means the control did not
   * display (WhatsApp Web cannot show native lists). Once per prompt, the step is sent again as text: numbered
   * options for a choice, whose native control stays valid for a late tap, or typed questions or a typed
   * confirmation for a form or tap confirmation, which the engine sends.
   */
  private async resendUnseenNativeAsText(input: {
    flowPrompt: FlowPrompt;
    message: FlowPromptMessage;
    error: ChoiceReplyError;
    transport: TransportAdapter;
    t?: TranslateFn | undefined;
    resolveT?: (() => Promise<TranslateFn | undefined>) | undefined;
  }): Promise<boolean> {
    const { flowPrompt, message } = input;
    const part = parseFlowPromptDeliveryPlan(flowPrompt.deliveryPlanJson)?.primaryParts.find(p => p.messageKind === 'native');
    if (part?.messageKind !== 'native' || part.chatId.endsWith('@g.us') || message.chatId.endsWith('@g.us')) return false;
    const earlier = await this.db.flowPromptMessage.findFirst({
      where: { flowPromptId: flowPrompt.id, messageKind: FLOW_PROMPT_MESSAGE_KIND_NATIVE_FALLBACK },
      select: { id: true }
    });
    if (earlier) return false;
    const unseen = async () => (await this.onNativeUnseen?.(flowPrompt).catch((error: unknown) => {
      logger.warn({ error, flowPromptId: flowPrompt.id }, 'Could not continue an unseen native flow control as text');
      return false;
    })) ?? false;
    if (part.content.fields || part.content.confirmation) return unseen();
    const t = await this.replyFeedbackTranslator(flowPrompt, input);
    const options = readOptions(flowPrompt).filter(option => !option.isFreeText);
    const instruction = renderFlowPromptChoiceInstruction(flowPrompt, { chatId: message.chatId, messageKind: FLOW_PROMPT_MESSAGE_KIND_TEXT }, t);
    const text = [renderChoiceReplyError(input.error, t), renderCombinedTextPrompt(flowPrompt.question, options, instruction)]
      .filter(Boolean).join('\n\n');
    const sent = await input.transport.sendText(message.chatId, text, {
      idempotencyKey: `${flowPrompt.id}:native-text-fallback`,
      requiredRemoteChatId: message.chatId
    });
    if (!sent.messageId) return false;
    await this.db.flowPromptMessage.create({
      data: { flowPromptId: flowPrompt.id, chatId: message.chatId, pollWaMsgId: sent.messageId, messageKind: FLOW_PROMPT_MESSAGE_KIND_NATIVE_FALLBACK }
    }).catch((error: unknown) => {
      logger.warn({ error, flowPromptId: flowPrompt.id }, 'Unable to persist the text fallback of a native flow prompt');
    });
    await unseen();
    return true;
  }

  private flowChoiceHelpInput(
    message: FlowPromptMessageWithPoll,
    actorIdentityId: string,
    input: { incoming?: NormalizedMessage | undefined; t?: TranslateFn | undefined }
  ): FlowChoiceHelpInput | undefined {
    const prompt = message.flowPrompt;
    if (!this.choiceHelp || !input.incoming || prompt.purpose === ASSISTANT_PROPOSAL_PURPOSE
      || input.incoming.chatId !== message.chatId || prompt.status !== FlowPromptStatus.OPEN
      || (prompt.expiresAt && prompt.expiresAt <= new Date()) || !isEligibleVoterIdentity(prompt, actorIdentityId)) return undefined;
    const options = readOptions(prompt).filter(option => !option.isFreeText);
    if (!options.length) return undefined;
    return {
      promptId: prompt.id,
      sessionId: prompt.flowSessionId ?? undefined,
      stepId: prompt.stepId ?? undefined,
      actorIdentityId,
      chatId: message.chatId,
      message: input.incoming,
      question: prompt.question,
      options: options.map(({ number, label, description }) => ({ number, label, description })),
      minSelections: prompt.minSelections,
      maxSelections: prompt.maxSelections ?? options.length,
      t: input.t ?? this.fallbackT,
      isCurrent: async () => {
        const current = await this.db.flowPrompt.findUnique({ where: { id: prompt.id }, select: { status: true, expiresAt: true } });
        return Boolean(current?.status === FlowPromptStatus.OPEN && (!current.expiresAt || current.expiresAt > new Date()));
      }
    };
  }

  private async handleExplicitChoiceHelp(
    message: FlowPromptMessageWithPoll,
    actorIdentityId: string,
    input: { incoming?: NormalizedMessage | undefined; t?: TranslateFn | undefined }
  ): Promise<boolean> {
    if (!input.incoming?.mentions.length) return false;
    const help = this.flowChoiceHelpInput(message, actorIdentityId, input);
    return help ? await this.choiceHelp!.explicit(help).catch(() => false) : false;
  }

  private async consumeSelection(input: {
    flowPrompt: FlowPrompt;
    message?: FlowPromptMessage | undefined;
    voterIdentityId: string;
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
    resolveT?: (() => Promise<TranslateFn | undefined>) | undefined;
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
    if (!isEligibleVoterIdentity(input.flowPrompt, input.voterIdentityId)) {
      return { handled: true, locked: false, reason: 'ineligible_voter' };
    }

    const selectedOptions = input.selectedOptions;
    if (!isSelectionValid(input.flowPrompt, selectedOptions)) {
      return { handled: true, locked: false, reason: 'invalid_selection' };
    }
    await this.recordVote(input);

    const selectedOptionIds = selectedOptions.map((option) => option.id);
    const selectedOptionLabels = selectedOptions.map((option) => option.label);
    const locked = await this.db.flowPrompt.updateMany({
      where: { id: input.flowPrompt.id, status: FlowPromptStatus.OPEN,
        ...(input.flowPrompt.nativeBindingId ? { nativeReplyPending: input.source === 'native' } : {}) },
      data: {
        ...(input.source === 'native' ? { nativeReplyPending: false } : {}),
        status: FlowPromptStatus.LOCKED,
        lockedByIdentityId: input.voterIdentityId,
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
    const flowPrompt = persisted ?? { ...input.flowPrompt, messages: input.message ? [input.message] : [] };
    const lock = buildLock(flowPrompt, input.voterIdentityId, input.voterWid, selectedOptions);
    const multipleVoters = readStringArray(flowPrompt.eligibleVoterIdentityIdsJson).length > 1;
    const audience = questionMessageByChat(flowPrompt, flowPrompt.messages)
      .filter((message) => multipleVoters || message.chatId.endsWith('@g.us'));
    if (input.transport && audience.length && lock.selectedOptions.some((option) => !option.suppressLockNotice)) {
      const t = await this.replyFeedbackTranslator(flowPrompt, input);
      const text = await renderLockNotice(lock, input.transport, this.userLabels, t);
      for (const message of audience) {
        await input.transport.sendText(message.chatId, text, { quotedMessageId: message.pollWaMsgId });
      }
    }
    this.promptTranslators.delete(lock.flowPromptId);
    await this.audit.record({
      action: 'flow_prompt.locked',
      targetJson: {
        flowPromptId: lock.flowPromptId,
        purpose: lock.purpose,
        subjectId: lock.subjectId
      },
      metadataJson: {
        voterIdentityId: lock.voterIdentityId,
        ...(flowPrompt.nativeBindingId ? { presentation: 'native', selectedCount: selectedOptionIds.length } : { voterWid: lock.voterWid, selectedOptionIds, selectedOptionLabels }),
        selectionRule: lock.selectionRule
      }
    });
    return { handled: true, locked: true, lock };
  }

  private async translatorForFlowSession(flowSessionId: string): Promise<TranslateFn | undefined> {
    try {
      return await this.resolveFlowSessionTranslator?.(flowSessionId);
    } catch (error) {
      logger.warn({ error, flowSessionId }, 'Unable to resolve the persisted flow-session translator');
      return undefined;
    }
  }

  private async recordVote(input: {
    flowPrompt: FlowPrompt;
    message?: FlowPromptMessage | undefined;
    voterIdentityId: string;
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
      voterIdentityId: input.voterIdentityId,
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
        flowPromptMessageId_voterIdentityId: {
          flowPromptMessageId: input.message.id,
          voterIdentityId: input.voterIdentityId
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
}

function assistantPromptInput(prompt: FlowPrompt): AssistantFlowInput {
  const metadata = {
    id: prompt.id, type: 'prompt' as const, purpose: prompt.purpose,
    ...(prompt.stepId ? { stepId: prompt.stepId } : {}), kind: 'choice', question: prompt.question,
    options: readOptions(prompt).map((option) => ({ id: option.id, label: option.label, ...(option.isFreeText ? { freeText: true } : {}) })),
    minSelections: prompt.minSelections, maxSelections: prompt.maxSelections ?? 1
  };
  return { ...metadata, revision: workflowDigest([metadata, prompt.status]) };
}

function normalizePromptInput(
  input: HostFlowPromptInput,
  fallbackT: TranslateFn,
  runtimeBindingId?: string | undefined
): NormalizedFlowPromptPromptInput {
  const purpose = input.purpose.trim();
  const question = input.question.trim();
  const prefaceText = nonBlankExactText(input.prefaceText);
  const recipientWids = unique(input.recipientWids);
  const eligibleVoterIdentityIds = unique(input.eligibleVoterIdentityIds);
  if (!purpose) {
    throw new Error('FlowPrompt purpose is required.');
  }
  if (!question) {
    throw new Error('FlowPrompt question is required.');
  }
  if (recipientWids.length === 0) {
    throw new Error('FlowPrompt requires at least one recipient.');
  }
  if (eligibleVoterIdentityIds.length === 0) {
    throw new Error('FlowPrompt requires at least one eligible voter identity.');
  }

  const suppressLockNotice = input.announceLock === false;
  const visibleOptions = normalizeOptions(input.options, { allowEmpty: Boolean(input.freeTextOption) })
    .map((option) => suppressLockNotice ? { ...option, suppressLockNotice: true as const } : option);
  validateBackControlOwnership(input, visibleOptions, runtimeBindingId);
  const rawFreeTextOption = normalizeFreeTextOption(input.freeTextOption, visibleOptions);
  const freeTextOption = rawFreeTextOption && suppressLockNotice
    ? { ...rawFreeTextOption, suppressLockNotice: true as const }
    : rawFreeTextOption;
  const options = freeTextOption ? [...visibleOptions, freeTextOption] : visibleOptions;
  const selectionRule = input.selectionRule ?? PollSelectionRule.SINGLE;
  const businessOptionCount = visibleOptions.filter((option) => option.exclusive !== true).length;
  const { minSelections, maxSelections } = normalizeSelectionConstraints({
    selectionRule,
    optionCount: businessOptionCount,
    minSelections: input.minSelections,
    maxSelections: input.maxSelections
  });
  const maxOptionsPerPoll = normalizeMaxOptionsPerPoll(input.maxOptionsPerPoll, visibleOptions.length);

  return {
    purpose,
    binding: runtimeBindingId,
    nativeSpec: input.nativeSpec,
    resultPrompt: input.interactionRole === 'result',
    ...(input.commandConversationId ? { commandConversationId: input.commandConversationId } : {}),
    question,
    ...(prefaceText ? { prefaceText, prefaceMentions: input.prefaceMentions } : {}),
    options,
    visibleOptions,
    recipientWids,
    mentionedWids: unique(input.mentionedWids ?? []),
    ...(input.questionSendOptions ? { questionSendOptions: input.questionSendOptions } : {}),
    ...(input.privateDeliveryFallback ? { privateDeliveryFallback: input.privateDeliveryFallback } : {}),
    eligibleVoterIdentityIds,
    selectionRule,
    minSelections,
    maxSelections,
    maxOptionsPerPoll,
    presentation: input.presentation ?? 'auto',
    combineTextEntries: input.combineTextEntries === true,
    scheduleReconciliation: input.scheduleReconciliation !== false,
    t: input.t ?? fallbackT,
    ...(input.flowSessionId ? { flowSessionId: input.flowSessionId } : {}),
    ...(input.stepId ? { stepId: input.stepId } : {}),
    ...(input.subjectType ? { subjectType: input.subjectType } : {}),
    ...(input.subjectId ? { subjectId: input.subjectId } : {}),
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    ...(input.expirationNoticeText !== undefined
      ? { expirationNoticeText: input.expirationNoticeText }
      : {})
  };
}

function resolvedExpirationNoticeText(
  input: NormalizedFlowPromptPromptInput,
  fallbackT: TranslateFn
): string | undefined {
  if (!input.expiresAt || input.flowSessionId || input.expirationNoticeText === false || silentlyExpires(input.purpose)) {
    return undefined;
  }
  return nonBlankExactText(
    typeof input.expirationNoticeText === 'string'
      ? input.expirationNoticeText
      : (input.t ?? fallbackT)('core.flow.expired')
  );
}

function pendingFlowPromptData(
  input: NormalizedFlowPromptPromptInput,
  deliveryKey: string,
  deliveryPlan: FlowPromptDeliveryPlan,
  expirationNoticeText: string | undefined
): Prisma.FlowPromptUncheckedCreateInput {
  const part = deliveryPlan.primaryParts.find(p => p.messageKind === 'native');
  return {
    ...(part ? { nativeBindingId: input.binding!, nativeRecipientIdentityId: input.eligibleVoterIdentityIds[0]!,
      nativeStanzaId: nativeFlowStanza(part.idempotencyKey) } : {}),
    purpose: input.purpose,
    ...(input.commandConversationId ? { commandConversationId: input.commandConversationId } : {}),
    ...(input.flowSessionId ? { flowSessionId: input.flowSessionId } : {}),
    ...(input.stepId ? { stepId: input.stepId } : {}),
    question: input.question,
    optionsJson: input.options as unknown as Prisma.InputJsonValue,
    eligibleVoterIdentityIdsJson: input.eligibleVoterIdentityIds as unknown as Prisma.InputJsonValue,
    selectionRule: input.selectionRule,
    minSelections: input.minSelections,
    maxSelections: input.maxSelections,
    status: FlowPromptStatus.PENDING_DELIVERY,
    deliveryKey,
    deliveryPlanJson: flowPromptDeliveryPlanJson(deliveryPlan),
    deliveryRoute: 'primary',
    ...(input.subjectType ? { subjectType: input.subjectType } : {}),
    ...(input.subjectId ? { subjectId: input.subjectId } : {}),
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    ...(expirationNoticeText ? { expirationNoticeText } : {})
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
    const description = typeof option === 'string' ? undefined : option.description?.trim();
    if (!id || !label) {
      throw new Error('FlowPrompt options require non-empty ids and labels.');
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate FlowPrompt option id: ${id}`);
    }
    const control = typeof option === 'string' ? undefined : option.control;
    const exclusive = typeof option === 'string' ? undefined : option.exclusive;
    const suppressLockNotice = typeof option === 'string' ? undefined : option.suppressLockNotice;
    const replyAliases = typeof option === 'string' ? [] : (option.replyAliases ?? []).map((alias) => alias.trim()).filter(Boolean);
    const reservedControl = Object.entries(FLOW_NAVIGATION_OPTION_IDS).find(([, reserved]) => reserved === id)?.[0];
    if (reservedControl && control !== reservedControl) {
      throw new Error(`FlowPrompt option id ${id} is reserved for the ${reservedControl === 'back' ? 'Back' : reservedControl} control.`);
    }
    if (control && control !== 'back' && (id !== FLOW_NAVIGATION_OPTION_IDS[control] || exclusive !== true || suppressLockNotice !== true)) {
      throw new Error('FlowPrompt navigation controls require their reserved id, exclusive selection and suppressed lock notice.');
    }
    if (control === 'back') {
      if (id !== FLOW_PROMPT_BACK_OPTION_ID) {
        throw new Error(`FlowPrompt Back controls must use option id ${FLOW_PROMPT_BACK_OPTION_ID}.`);
      }
      if (index !== 0 && index !== options.length - 1) {
        throw new Error('FlowPrompt Back controls must be the first or last option.');
      }
      if (exclusive !== true || suppressLockNotice !== true) {
        throw new Error('FlowPrompt Back controls must be exclusive and suppress lock notices.');
      }
    }
    seen.add(id);
    return {
      id,
      label,
      number: index + 1,
      ...(typeof option === 'object' && option.flowValue !== undefined ? { flowValue: option.flowValue } : {}),
      ...(description ? { description } : {}),
      ...(replyAliases.length ? { replyAliases } : {}),
      ...(control ? { control } : {}),
      ...(exclusive === true ? { exclusive: true as const } : {}),
      ...(suppressLockNotice === true
        ? { suppressLockNotice: true as const }
        : {})
    };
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
  if (Object.values(FLOW_NAVIGATION_OPTION_IDS).some(reserved => reserved === id)) {
    throw new Error(`FlowPrompt option id ${id} is reserved for ${id === FLOW_PROMPT_BACK_OPTION_ID ? 'the Back control' : 'navigation'}.`);
  }
  if (existingOptions.some((option) => option.id === id)) {
    throw new Error(`Duplicate FlowPrompt option id: ${id}`);
  }
  return {
    id,
    label: input.label?.trim() || id,
    number: 0,
    isFreeText: true,
    ...(input.suppressLockNotice === true ? { suppressLockNotice: true as const } : {})
  };
}

function validateBackControlOwnership(
  input: Pick<FlowPromptPromptInput, 'flowSessionId' | 'stepId' | 'subjectType' | 'subjectId'>,
  options: FlowPromptOption[],
  runtimeBindingId: string | undefined
): void {
  if (!options.some((option) => option.control)) {
    return;
  }
  const flowSessionId = input.flowSessionId?.trim();
  const stepId = input.stepId?.trim();
  if (
    !flowSessionId
    || input.flowSessionId !== flowSessionId
    || !stepId
    || input.stepId !== stepId
    || input.subjectId !== flowSessionId
  ) {
    throw new Error('FlowPrompt Back controls require an exact session-owned prompt identity.');
  }
  const subject = parseRuntimeBoundPromptSubjectType(input.subjectType);
  const expectedSubjectType = runtimeBindingId
    ? runtimeBoundPromptSubjectType({ runtimeBindingId, subjectType: 'FlowSession' })
    : undefined;
  if (
    !subject
    || subject.subjectType !== 'FlowSession'
    || subject.reconciliation !== 'generic'
    || (expectedSubjectType !== undefined && input.subjectType !== expectedSubjectType)
  ) {
    throw new Error('FlowPrompt Back controls require the runtime-bound FlowSession subject.');
  }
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
  if (optionCount >= 2 && requested < 2) {
    throw new Error('FlowPrompt native polls require at least two options per poll.');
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

function isSelectionValid(flowPrompt: FlowPrompt, selectedOptions: FlowPromptOption[]): boolean {
  if (selectedOptions.some((option) => option.exclusive === true)) {
    return selectedOptions.length === 1;
  }
  const selectionCount = selectedOptions.length;
  if (flowPrompt.selectionRule === PollSelectionRule.SINGLE) {
    return selectionCount === 1;
  }
  return selectionCount >= flowPrompt.minSelections && selectionCount <= (flowPrompt.maxSelections ?? selectionCount);
}

function isEligibleVoterIdentity(flowPrompt: FlowPrompt, voterIdentityId: string): boolean {
  const eligible = flowPrompt.eligibleVoterIdentityIdsJson;
  return Array.isArray(eligible) && eligible.some((identityId) => identityId === voterIdentityId);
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
      description?: unknown;
      number?: unknown;
      flowValue?: unknown;
      replyAliases?: unknown;
      isFreeText?: unknown;
      control?: unknown;
      exclusive?: unknown;
      suppressLockNotice?: unknown;
    };
    if (typeof row.id !== 'string' || typeof row.label !== 'string') {
      return [];
    }
    const number = typeof row.number === 'number' ? row.number : index + 1;
    const replyAliases = Array.isArray(row.replyAliases)
      ? row.replyAliases.filter((alias): alias is string => typeof alias === 'string' && alias.trim().length > 0)
      : [];
    return [{
      id: row.id,
      label: row.label,
      number,
      ...(row.flowValue !== undefined ? { flowValue: row.flowValue } : {}),
      ...(typeof row.description === 'string' && row.description ? { description: row.description } : {}),
      ...(replyAliases.length ? { replyAliases } : {}),
      ...(row.isFreeText === true ? { isFreeText: true } : {}),
      ...(row.control === 'back' || row.control === 'skip' || row.control === 'keep' ? { control: row.control } : {}),
      ...(row.exclusive === true ? { exclusive: true } : {}),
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
    const submittedName = optionName.trim().toLowerCase();
    const exactRenderedOption = options.find((option) => (
      renderPollOption(option).toLowerCase() === submittedName
    ));
    if (exactRenderedOption) {
      selected.set(exactRenderedOption.id, exactRenderedOption);
      continue;
    }
    const normalizedLabel = stripPollOptionNumber(optionName).toLowerCase();
    const labelMatches = options.filter((option) =>
      option.label.toLowerCase() === normalizedLabel || pollOptionLabel(option).toLowerCase() === normalizedLabel
    );
    if (labelMatches.length === 1) {
      const option = labelMatches[0]!;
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

/** A message's WhatsApp stanza ID, however its ID was serialized. */
function messageStanzaId(id: string | null | undefined): string | undefined {
  const trimmed = id?.trim();
  return trimmed ? parseSerializedWhatsAppMessageId(trimmed)?.stanzaId ?? trimmed : undefined;
}

/**
 * Whether a prompt was created after the given time (the platform's own receipt of the reply, never the sender's clock).
 */
function createdAfter(flowPrompt: { createdAt?: Date | null | undefined }, time: Date | undefined): boolean {
  return time instanceof Date && flowPrompt.createdAt instanceof Date && flowPrompt.createdAt.getTime() > time.getTime();
}

function parseFlowPromptReply(
  body: string,
  options: FlowPromptOption[],
  flowPrompt: Pick<FlowPrompt, 'minSelections' | 'maxSelections' | 'deliveryPlanJson' | 'purpose'>
): ({ ok: true; selectedOptions: FlowPromptOption[] } | { ok: false; error: ChoiceReplyError }) {
  if (flowPrompt.purpose === FLOW_COMPLETION_APPROVAL) {
    const match = options.find(option => option.id.startsWith('confirm:') ? body.trim() === 'CONFIRM' : body.trim() === option.label);
    return match ? { ok: true, selectedOptions: [match] } : { ok: false, error: { code: 'unrecognized' } };
  }
  const native = parseFlowPromptDeliveryPlan(flowPrompt.deliveryPlanJson)?.primaryParts.find(part => part.messageKind === 'native');
  if (native?.messageKind === 'native') {
    if (native.content.fields) {
      // A typed reply never submits a form. Where the prompt also takes free text (an assistant question says "Or type
      // your own answer"), the reply is that text; otherwise it is not recognized and the typed fallback takes over.
      const freeText = options.find((option) => option.isFreeText);
      const typed = body.trim();
      return freeText && typed && !isSlashPrefixedReply(typed)
        ? { ok: true, selectedOptions: [{ ...freeText, label: typed }] }
        : { ok: false, error: { code: 'unrecognized' } };
    }
    if (native.content.confirmation) {
      const confirm = options.find(option => option.id === 'confirm');
      return body.trim() === 'CONFIRM' && confirm
        ? { ok: true, selectedOptions: [confirm] } : { ok: false, error: { code: 'unrecognized' } };
    }
  }
  const freeTextOption = options.find((option) => option.isFreeText);
  const visibleOptions = options.filter((option) => !option.isFreeText);
  const label = body.trim();
  const requestedControl = label === '=' || label.toLowerCase() === '/keep' ? 'keep'
    : label.toLowerCase() === '/skip' ? 'skip' : undefined;
  const controlOption = requestedControl && visibleOptions.find(option => option.control === requestedControl);
  if (controlOption) return { ok: true, selectedOptions: [controlOption] };
  const parsed = parseChoiceReply(body, {
    options: visibleOptions,
    minSelections: flowPrompt.minSelections,
    maxSelections: flowPrompt.maxSelections ?? undefined
  });
  if (parsed.ok) {
    return {
      ok: true,
      selectedOptions: parsed.selections.flatMap((number) => {
        const option = visibleOptions.find((candidate) => candidate.number === number);
        return option ? [option] : [];
      })
    };
  }
  if (parsed.error.code === 'unrecognized' && label !== '=' && isSymbolOnlyFlowInput(label)) {
    const skip = visibleOptions.find(option => option.control === 'skip');
    if (skip) return { ok: true, selectedOptions: [skip] };
  }
  // A prompt that only takes free text treats every non-empty reply as that text, numbers included:
  // its question may list numbered choices of its own (an assistant question does).
  if (freeTextOption && label && (parsed.error.code === 'unrecognized' || !visibleOptions.length)) {
    return { ok: true, selectedOptions: [{ ...freeTextOption, label }] };
  }
  return parsed;
}

function isSlashPrefixedReply(body: string): boolean {
  return body.trim().startsWith('/');
}

/** `/keep` and `/skip` answer a prompt that offers those controls; they are not commands. */
function isControlReply(body: string, options: FlowPromptOption[]): boolean {
  const label = body.trim().toLowerCase();
  const control = label === '=' || label === '/keep' ? 'keep' : label === '/skip' ? 'skip' : undefined;
  return Boolean(control && options.some((option) => option.control === control));
}

function hasFreeTextOption(options: FlowPromptOption[]): boolean {
  return options.some((option) => option.isFreeText);
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((row) => (typeof row === 'string' ? [row] : [])) : [];
}

function readNumberArray(value: unknown): number[] {
  return Array.isArray(value) ? value.flatMap((row) => (typeof row === 'number' ? [row] : [])) : [];
}

function buildLock(
  flowPrompt: Pick<FlowPrompt, 'id' | 'purpose' | 'flowSessionId' | 'stepId' | 'subjectType' | 'subjectId' | 'selectionRule'> & { deliveryPlanJson?: unknown; deliveryKey?: string | null; nativeReplyJson?: unknown; commandConversationId?: string | null },
  voterIdentityId: string,
  voterWid: string,
  selectedOptions: FlowPromptOption[]
): FlowPromptLock {
  return {
    flowPromptId: flowPrompt.id,
    ...(flowPrompt.commandConversationId ? { commandConversationId: flowPrompt.commandConversationId } : {}),
    ...(assistantFlowOwner(flowPrompt.deliveryPlanJson) ? { assistantWorkflow: assistantFlowOwner(flowPrompt.deliveryPlanJson) } : {}),
    ...(flowPrompt.deliveryKey && flowPrompt.flowSessionId ? { deliveryKey: flowPrompt.deliveryKey } : {}),
    ...(savedFlowReply.safeParse(flowPrompt.nativeReplyJson).data?.answers ? { formAnswers: savedFlowReply.parse(flowPrompt.nativeReplyJson).answers } : {}),
    purpose: flowPrompt.purpose,
    voterIdentityId,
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
  const voterIdentityId = flowPrompt.lockedByIdentityId?.trim();
  const voterWid = flowPrompt.lockedByWid?.trim();
  if (!voterIdentityId || !voterWid) {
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
  return buildLock(flowPrompt, voterIdentityId, voterWid, selectedOptions);
}

async function buildFlowPromptDeliveryPlan(
  input: NormalizedFlowPromptPromptInput,
  deliveryKey: string,
  transport: TransportAdapter,
  identityAddresses: Pick<IdentityAddressService, 'resolve'>,
  nativeControls: NativeControlPolicy = DEFAULT_NATIVE_CONTROL_POLICY
): Promise<FlowPromptDeliveryPlan> {
  if (input.privateDeliveryFallback && input.recipientWids.length !== 1) {
    throw new Error('FlowPrompt private delivery fallback requires exactly one recipient.');
  }
  const renderedOptions = input.visibleOptions.map(renderPollOption);
  const pollContent = input.presentation === 'text'
    ? { titleFits: false, optionsFit: false }
    : validatePollContent(input.question, renderedOptions);
  const optionChunks = chunkOptions(input.visibleOptions, input.maxOptionsPerPoll);
  const hasFreeText = input.options.some((option) => option.isFreeText);
  const primaryParts: FlowPromptDeliveryPart[] = [];
  const presentationDecisions: FlowPromptPresentationDecision[] = [];

  for (const [recipientIndex, recipientWid] of input.recipientWids.entries()) {
    const targetChatId = (await identityAddresses.resolve(recipientWid)).deliveryChatId;
    const requestedDecision: FlowPromptPresentationDecision = input.presentation === 'text'
      ? { recipientWid, mode: 'text', reason: 'requested_text' }
      : resolveFlowPromptPresentation({
          recipientWid: targetChatId,
          optionCount: input.visibleOptions.length,
          titleFits: pollContent.titleFits,
          optionsFit: pollContent.optionsFit,
          requiresSubmission: input.selectionRule === PollSelectionRule.MULTIPLE
        });
    const decision: FlowPromptPresentationDecision = {
      ...requestedDecision,
      recipientWid,
      ...(input.combineTextEntries && requestedDecision.mode !== 'poll' ? { mode: 'text' as const } : {})
    };
    presentationDecisions.push(decision);
    const instruction = decision.mode === 'text'
      ? renderChoiceInstruction({
          purpose: input.purpose,
          chatId: targetChatId,
          messageKind: 'text',
          splitPoll: false,
          visibleOptions: input.visibleOptions,
          hasFreeText,
          selectionRule: input.selectionRule,
          minSelections: input.minSelections,
          maxSelections: input.maxSelections
        }, input.t)
      : pollCompanionText(input, targetChatId, hasFreeText, optionChunks.length > 1);
    const partPrefix = input.recipientWids.length === 1 ? '' : `recipient:${recipientIndex}:`;
    const primaryTextOptions = persistedTextSendOptions(input.questionSendOptions, {
      targetChatId,
      mentionedWids: input.mentionedWids
    });

    if (input.prefaceText) {
      primaryParts.push(...plannedTextParts({
        deliveryKey,
        route: 'primary',
        recipientIndex,
        targetChatId,
        part: `${partPrefix}preface`,
        text: input.prefaceText,
        inlineMentions: Boolean(input.prefaceMentions),
        options: { ...input.prefaceMentions, requiredRemoteChatId: targetChatId },
        questionAnchor: false
      }));
    }

    const carousel = input.nativeSpec?.kind === 'carousel';
    const supportedTarget = /@(?:c\.us|lid|s\.whatsapp\.net)$/.test(targetChatId) || (carousel && targetChatId.endsWith('@g.us'));
    const nativeEligible = !input.nativeRefused && (carousel ? transport.sendNativeWebMessage : transport.sendNativePrompt) && input.presentation === 'auto' &&
      supportedTarget && input.recipientWids.length === 1 && input.eligibleVoterIdentityIds.length === 1 &&
      // An open choice goes native only as buttons, which every WhatsApp client shows. A list WhatsApp Web cannot
      // show would hide the question, and the person's typed reply would be taken as their own answer.
      (!hasFreeText || input.visibleOptions.length <= 3) && !input.resultPrompt && input.selectionRule === PollSelectionRule.SINGLE &&
      !input.mentionedWids.length && Object.entries(input.questionSendOptions ?? {})
        .every(([key, value]) => value === undefined || ['idempotencyKey', 'requiredRemoteChatId'].includes(key));
    const built = nativeEligible ? nativeFlowPrompt({
      binding: input.binding, spec: input.nativeSpec, options: input.visibleOptions, t: input.t,
      question: hasFreeText ? [input.question, input.t('core.flow.native.typeOwn')].join('\n\n') : input.question
    }) : undefined;
    // An operator can turn a control type off for the account: the question is then planned as if it were not native.
    // The engine has already applied the setting to the forms and confirmations it passes in.
    const builtType = built && (!input.nativeSpec || carousel) ? nativeControlType(built) : undefined;
    const turnedOff = builtType !== undefined && !nativeControls[builtType];
    const content = turnedOff ? undefined : built;
    const renderable = content && (content.prompt.kind !== 'carousel' ||
      await transport.canRenderNativeCarousel?.(targetChatId, content.prompt.cards.map(card => card.imageId)).catch(() => false));
    if (content && renderable) {
      const mode = content.prompt.kind;
      if (mode === 'published-form') throw new Error('Unsupported flow presentation.');
      presentationDecisions[presentationDecisions.length - 1] = { recipientWid, mode, reason: 'qualified_native' };
      primaryParts.push({ key: deliveryPartKey(deliveryKey, 'primary', recipientIndex, 'native'),
        idempotencyKey: nativeRequestKey(input.binding!, targetChatId, deliveryKey), chatId: targetChatId,
        messageKind: 'native', content, questionAnchor: true });
      continue;
    }
    if (carousel || input.nativeRefused || (nativeEligible && !turnedOff && input.visibleOptions.length <= 10)) {
      // Native controls are always on; 'native_unqualified' now only records a prompt without a runtime binding.
      const reason = carousel ? 'carousel_unavailable' : input.binding ? 'native_content_limits' : 'native_unqualified';
      presentationDecisions[presentationDecisions.length - 1] = { ...decision, reason };
    }
    if (input.nativeSpec && !carousel) throw new Error('The saved native flow presentation is unavailable.');
    if (input.combineTextEntries && decision.mode === 'text') {
      primaryParts.push(...plannedTextParts({
        deliveryKey,
        route: 'primary',
        recipientIndex,
        targetChatId,
        part: `${partPrefix}combined`,
        text: renderCombinedTextPrompt(input.question, input.visibleOptions, instruction),
        options: primaryTextOptions,
        preserveBaseKey: input.recipientWids.length === 1 && !input.prefaceText,
        questionAnchor: true
      }));
      continue;
    }

    const promptRequiresText = decision.mode !== 'poll';
    const useTextEntries = decision.mode === 'text';
    if (promptRequiresText) {
      primaryParts.push(...plannedTextParts({
        deliveryKey,
        route: 'primary',
        recipientIndex,
        targetChatId,
        part: `${partPrefix}question`,
        text: useTextEntries && input.visibleOptions.length === 0
          ? [input.question, instruction].join('\n\n')
          : input.question,
        options: primaryTextOptions,
        preserveBaseKey: input.recipientWids.length === 1 && !input.prefaceText,
        questionAnchor: true
      }));
    }
    if (useTextEntries) {
      if (input.visibleOptions.length > 0) {
        primaryParts.push(...plannedTextParts({
          deliveryKey,
          route: 'primary',
          recipientIndex,
          targetChatId,
          part: `${partPrefix}entries`,
          text: renderTextEntriesWithInstruction(input.visibleOptions, instruction),
          options: { requiredRemoteChatId: targetChatId },
          questionAnchor: false
        }));
      }
      continue;
    }
    for (const [index, options] of optionChunks.entries()) {
      const idempotencyPart = `${partPrefix}poll:${index}`;
      primaryParts.push({
        key: deliveryPartKey(deliveryKey, 'primary', recipientIndex, `poll:${index}`),
        chatId: targetChatId,
        idempotencyKey: requirePartIdempotencyKey(deliveryKey, idempotencyPart),
        messageKind: 'poll',
        question: index === 0 && !promptRequiresText ? input.question : CONTINUATION_POLL_TITLE,
        options: options.map(renderPollOption),
        allowMultipleAnswers: false,
        questionAnchor: index === 0 && !promptRequiresText
      });
    }
    if (instruction) {
      primaryParts.push(...plannedTextParts({
        deliveryKey,
        route: 'primary',
        recipientIndex,
        targetChatId,
        part: `${partPrefix}instruction`,
        text: instruction,
        options: { requiredRemoteChatId: targetChatId },
        questionAnchor: false
      }));
    }
  }

  if (
    input.selectionRule === PollSelectionRule.MULTIPLE &&
    primaryParts.some((part) => part.messageKind === 'poll')
  ) {
    throw new Error('Multiple-choice FlowPrompt prompts require submitted text delivery.');
  }

  const fallback = input.privateDeliveryFallback;
  const fallbackParts = fallback
    ? [
        ...(input.prefaceText ? plannedTextParts({
          deliveryKey,
          route: 'fallback',
          recipientIndex: 0,
          targetChatId: fallback.chatId,
          part: 'preface',
          text: formatPrivateDeliveryFallbackText(input.prefaceText, fallback.mentionedWids),
          inlineMentions: Boolean(input.prefaceMentions),
          options: {
            ...input.prefaceMentions,
            mentionedWids: unique([...(input.prefaceMentions?.mentionedWids ?? []), ...fallback.mentionedWids]),
            ...(fallback.quotePolicy ? { quotePolicy: fallback.quotePolicy } : {}),
            ...(fallback.quotedMessageId ? { quotedMessageId: fallback.quotedMessageId } : {}),
            requiredRemoteChatId: fallback.chatId,
            waitForServerAck: true
          },
          questionAnchor: false
        }) : []),
        ...plannedTextParts({
          deliveryKey,
          route: 'fallback',
          recipientIndex: 0,
          targetChatId: fallback.chatId,
          part: 'combined',
          text: formatPrivateDeliveryFallbackText(
            renderCombinedTextPrompt(
              input.question,
              input.visibleOptions,
              renderChoiceInstruction({
                purpose: input.purpose,
                chatId: fallback.chatId,
                messageKind: 'text',
                splitPoll: false,
                visibleOptions: input.visibleOptions,
                hasFreeText,
                selectionRule: input.selectionRule,
                minSelections: input.minSelections,
                maxSelections: input.maxSelections
              }, input.t)
            ),
            fallback.mentionedWids
          ),
          options: {
            mentionedWids: fallback.mentionedWids,
            ...(fallback.quotePolicy ? { quotePolicy: fallback.quotePolicy } : {}),
            ...(fallback.quotedMessageId ? { quotedMessageId: fallback.quotedMessageId } : {}),
            requiredRemoteChatId: fallback.chatId,
            waitForServerAck: true
          },
          questionAnchor: true
        })
      ]
    : undefined;
  return {
    version: primaryParts.some(p => p.messageKind === 'native') ? 2 : 1,
    presentationDecisions,
    maxOptionsPerPoll: input.maxOptionsPerPoll,
    scheduleReconciliation: input.scheduleReconciliation,
    primaryParts,
    ...(fallback ? { fallback, fallbackParts } : {})
  };
}

function plannedTextParts(input: {
  deliveryKey: string;
  route: FlowPromptDeliveryRoute;
  recipientIndex: number;
  targetChatId: string;
  part: string;
  text: string;
  inlineMentions?: boolean | undefined;
  options?: FlowPromptTextDeliveryPart['options'] | undefined;
  preserveBaseKey?: boolean | undefined;
  questionAnchor: boolean;
}): FlowPromptTextDeliveryPart[] {
  const pages = input.inlineMentions ? paginateInlineMentionMessage({ text: input.text, ...input.options }) : undefined;
  const chunks = pages?.map(page => page.text) ?? splitTransportText(input.text);
  return chunks.map((text, chunkIndex) => {
    const { mentionedWids: _people, mentionAll: _all, groupMentions: _groups, ...otherOptions } = input.options ?? {};
    const { text: _text, ...pageMentions } = pages?.[chunkIndex] ?? { text };
    const options = pages ? { ...otherOptions, ...pageMentions } : input.options;
    const part = chunks.length === 1 ? input.part : `${input.part}:chunk:${chunkIndex}`;
    const idempotencyKey = input.preserveBaseKey && chunks.length === 1
      ? input.deliveryKey
      : requirePartIdempotencyKey(input.deliveryKey, `${input.route}:${part}`);
    return {
      key: deliveryPartKey(input.deliveryKey, input.route, input.recipientIndex, part),
      chatId: input.targetChatId,
      idempotencyKey,
      messageKind: 'text',
      text,
      questionAnchor: input.questionAnchor && chunkIndex === 0,
      ...(options ? { options } : {})
    };
  });
}

function persistedTextSendOptions(
  options: SendTextOptions | undefined,
  input: { targetChatId: string; mentionedWids: string[] }
): FlowPromptTextDeliveryPart['options'] {
  return {
    ...((input.mentionedWids.length || options?.mentionedWids?.length) ? { mentionedWids: unique([...input.mentionedWids, ...(options?.mentionedWids ?? [])]) } : {}),
    ...(options?.urlPreview ? { urlPreview: options.urlPreview } : {}),
    ...(options?.inlineMentions ? { inlineMentions: true } : {}),
    ...(options?.mentionAll ? { mentionAll: true } : {}),
    ...(options?.groupMentions?.length ? { groupMentions: options.groupMentions } : {}),
    ...(options?.quotePolicy ? { quotePolicy: options.quotePolicy } : {}),
    ...(options?.quotedMessageId ? { quotedMessageId: options.quotedMessageId } : {}),
    requiredRemoteChatId: input.targetChatId,
    ...(options?.waitForServerAck !== undefined ? { waitForServerAck: options.waitForServerAck } : {}),
    ...(options?.deliveryAckTimeoutMs ? { deliveryAckTimeoutMs: options.deliveryAckTimeoutMs } : {})
  };
}

async function sendFlowPromptDeliveryPart(
  transport: TransportAdapter,
  part: FlowPromptDeliveryPart
) {
  if (part.messageKind === 'text') {
    return transport.sendText(part.chatId, part.text, sendTextOptionsForDeliveryPart(part));
  }
  if (part.messageKind === 'native') {
    if (part.content.prompt.kind === 'carousel') {
      if (!transport.sendNativeWebMessage) throw new TransportDeliveryError('The carousel transport is unavailable.', 'not_sent', 'delivery_rejected');
      return transport.sendNativeWebMessage(part.chatId, part.content.prompt, nativeFlowStanza(part.idempotencyKey));
    }
    if (!transport.sendNativePrompt) throw new TransportDeliveryError('The native flow transport is unavailable.', 'not_sent', 'delivery_rejected');
    return transport.sendNativePrompt(part.chatId, part.content.prompt, part.idempotencyKey);
  }
  return transport.sendPoll(part.chatId, part.question, part.options, {
    idempotencyKey: part.idempotencyKey,
    allowMultipleAnswers: part.allowMultipleAnswers,
    requiredRemoteChatId: part.chatId
  });
}

/** WhatsApp or the router refused a native control before sending it. Nothing was sent; the same control would be refused again. */
export class NativePresentationRefusedError extends Error {
  readonly cause: unknown;

  constructor(readonly flowPromptId: string, cause: unknown) {
    super(`FlowPrompt ${flowPromptId} native control was refused before sending: ${errorMessage(cause)}`);
    this.name = 'NativePresentationRefusedError';
    this.cause = cause;
  }
}

export function isNativePresentationRefusedError(error: unknown): error is NativePresentationRefusedError {
  return error instanceof NativePresentationRefusedError;
}

const REFUSED_NATIVE_CONTROL_CODES: ReadonlySet<string> = new Set(['http_client_rejected', 'poll_content_invalid', 'file_too_large', 'delivery_rejected']);

/** A refusal of the control itself, unlike a pace hold, an unready provider or an unreachable address, which pass with time or by another route. */
function nativeControlRefused(error: unknown): boolean {
  return (isDefinitelyNotSentTransportError(error) && REFUSED_NATIVE_CONTROL_CODES.has(error.code))
    || (error instanceof Error && error.name === 'TransportCapabilityError');
}

function assertMatchingFlowPromptDelivery(
  flowPrompt: FlowPrompt,
  input: NormalizedFlowPromptPromptInput,
  deliveryKey: string,
  expirationNoticeText: string | undefined
): void {
  if (
    flowPrompt.deliveryKey !== deliveryKey ||
    flowPrompt.purpose !== input.purpose ||
    (flowPrompt.flowSessionId ?? undefined) !== input.flowSessionId ||
    (flowPrompt.stepId ?? undefined) !== input.stepId ||
    (flowPrompt.subjectType ?? undefined) !== input.subjectType ||
    (flowPrompt.subjectId ?? undefined) !== input.subjectId ||
    (flowPrompt.expiresAt?.getTime() ?? undefined) !== input.expiresAt?.getTime() ||
    (flowPrompt.expirationNoticeText ?? undefined) !== expirationNoticeText
  ) {
    throw new Error(`FlowPrompt delivery key ${deliveryKey} is already bound to a different prompt.`);
  }
}

function assertMatchingDeliveryReceipt(
  message: FlowPromptMessage,
  flowPromptId: string,
  part: FlowPromptDeliveryPart,
  messageId: string
): void {
  if (
    message.flowPromptId !== flowPromptId ||
    message.deliveryPartKey !== part.key ||
    message.pollWaMsgId !== messageId ||
    message.chatId !== part.chatId ||
    message.messageKind !== part.messageKind
  ) {
    throw new Error(`FlowPrompt delivery receipt ${part.key} conflicts with its immutable delivery plan.`);
  }
}

function flowPromptDeliveryRoute(value: string | null | undefined): FlowPromptDeliveryRoute {
  if (value === 'primary' || value === 'fallback') {
    return value;
  }
  throw new Error(`Unsupported FlowPrompt delivery route: ${String(value)}`);
}

function deliveryPartKey(
  deliveryKey: string,
  route: FlowPromptDeliveryRoute,
  recipientIndex: number,
  part: string
): string {
  return `${deliveryKey}|${route}|${recipientIndex}|${part}`;
}

function requirePartIdempotencyKey(deliveryKey: string, part: string): string {
  const key = transportIdempotencyKeyForPart(deliveryKey, part);
  if (!key) {
    throw new Error('FlowPrompt delivery key is required.');
  }
  return key;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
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

function pollOptionLabel(option: FlowPromptOption): string {
  return option.description ? `${option.label} — ${option.description}` : option.label;
}

function renderPollOption(option: FlowPromptOption): string {
  return `${option.number}) ${pollOptionLabel(option)}`;
}

function renderNumberedEntries(options: FlowPromptOption[]): string {
  if (options.some(option => option.description)) {
    return options.map(option => formatDescribedFlowChoice(option.number, option)).join('\n\n');
  }
  return options.map((option) => `*${option.number}*) ${option.label}`).join('\n');
}

function renderCombinedTextPrompt(
  question: string,
  options: FlowPromptOption[],
  instruction: string
): string {
  return [question, renderNumberedEntries(options), instruction].filter(Boolean).join('\n\n');
}

function renderTextEntriesWithInstruction(
  options: FlowPromptOption[],
  instruction: string
): string {
  return [renderNumberedEntries(options), instruction].filter(Boolean).join('\n\n');
}

function pollCompanionText(
  input: NormalizedFlowPromptPromptInput,
  chatId: string,
  hasFreeText: boolean,
  splitPoll: boolean
): string {
  const inGroup = chatId.endsWith('@g.us');
  if (input.purpose === ASSISTANT_PROPOSAL_PURPOSE && hasFreeText) {
    const audience = inGroup ? 'group' : 'private';
    return input.t(`core.flow.choice.instruction.assistantProposal.poll.${audience}`);
  }
  const hints: string[] = [];
  if (hasFreeText) hints.push(input.t('core.flow.poll.hint.freeText'));
  if (splitPoll) hints.push(input.t('core.flow.poll.hint.split'));
  if (inGroup && input.eligibleVoterIdentityIds.length > 1) hints.push(input.t('core.flow.poll.hint.firstVoteDecides'));
  return hints.join(' ');
}

function renderFlowPromptChoiceInstruction(
  flowPrompt: Pick<FlowPrompt, 'purpose' | 'deliveryPlanJson' | 'deliveryRoute' | 'selectionRule' | 'minSelections' | 'maxSelections' | 'optionsJson'>,
  message: Pick<FlowPromptMessage, 'chatId' | 'messageKind'>,
  t: TranslateFn
): string {
  const options = readOptions(flowPrompt);
  return renderChoiceInstruction({
    purpose: flowPrompt.purpose,
    chatId: message.chatId,
    messageKind: message.messageKind === FLOW_PROMPT_MESSAGE_KIND_POLL ? 'poll' : 'text',
    splitPoll: hasSplitPollDelivery(flowPrompt, message.chatId),
    visibleOptions: options.filter((option) => !option.isFreeText),
    hasFreeText: options.some((option) => option.isFreeText),
    selectionRule: flowPrompt.selectionRule,
    minSelections: flowPrompt.minSelections,
    maxSelections: flowPrompt.maxSelections ?? options.length
  }, t);
}

function renderChoiceInstruction(input: {
  purpose?: string | undefined;
  chatId: string;
  messageKind: 'poll' | 'text';
  splitPoll: boolean;
  visibleOptions: FlowPromptOption[];
  hasFreeText: boolean;
  selectionRule: PollSelectionRule;
  minSelections: number;
  maxSelections: number;
}, t: TranslateFn): string {
  const instruction = renderBaseChoiceInstruction(input, t);
  const backControl = input.visibleOptions.find((option) => option.control === 'back');
  if (!backControl) {
    return instruction;
  }
  const backInstructionKey = input.selectionRule === PollSelectionRule.MULTIPLE
    ? 'core.flow.choice.instruction.backAlone'
    : 'core.flow.choice.instruction.back';
  return [instruction, t(backInstructionKey, { choice: backControl.label })].join('\n\n');
}

function renderBaseChoiceInstruction(input: {
  purpose?: string | undefined;
  chatId: string;
  messageKind: 'poll' | 'text';
  splitPoll: boolean;
  visibleOptions: FlowPromptOption[];
  hasFreeText: boolean;
  selectionRule: PollSelectionRule;
  minSelections: number;
  maxSelections: number;
}, t: TranslateFn): string {
  if (input.purpose === ASSISTANT_PROPOSAL_PURPOSE && input.hasFreeText) {
    // A proposal is confirmed, cancelled or corrected; it is not a ballot.
    const context = input.chatId.endsWith('@g.us') ? 'group' : 'private';
    return t(`core.flow.choice.instruction.assistantProposal.${input.messageKind}.${context}`);
  }
  if (input.messageKind === 'poll') {
    if (input.hasFreeText) {
      return t(input.splitPoll
        ? 'core.flow.choice.instruction.splitPollFreeText'
        : 'core.flow.choice.instruction.pollFreeText');
    }
    return t(input.splitPoll
      ? 'core.flow.choice.instruction.splitPoll'
      : 'core.flow.choice.instruction.poll');
  }

  const context = input.chatId.endsWith('@g.us') ? 'group' : 'private';
  if (input.visibleOptions.length === 0 && input.hasFreeText) {
    return t(`core.flow.choice.instruction.freeTextOnly.${context}`);
  }
  if (input.hasFreeText) {
    return t(`core.flow.choice.instruction.freeText.${context}`);
  }
  if (input.selectionRule === PollSelectionRule.SINGLE) {
    return t(`core.flow.choice.instruction.single.${context}`, {
      example: String(Math.min(2, Math.max(1, input.visibleOptions.length)))
    });
  }

  const exampleCount = Math.min(input.maxSelections, Math.max(input.minSelections, 2));
  const businessOptions = input.visibleOptions.filter((option) => option.exclusive !== true);
  return t(`core.flow.choice.instruction.multiple.${context}`, {
    min: String(input.minSelections),
    max: String(input.maxSelections),
    example: businessOptions.slice(0, exampleCount).map((option) => String(option.number)).join(' ')
  });
}

function hasSplitPollDelivery(
  flowPrompt: Pick<FlowPrompt, 'deliveryPlanJson' | 'deliveryRoute'>,
  chatId: string
): boolean {
  const plan = parseFlowPromptDeliveryPlan(flowPrompt.deliveryPlanJson);
  if (!plan) {
    return false;
  }
  return activeFlowPromptDeliveryParts(plan, flowPromptDeliveryRoute(flowPrompt.deliveryRoute))
    .filter((part) => part.chatId === chatId && part.messageKind === FLOW_PROMPT_MESSAGE_KIND_POLL)
    .length > 1;
}

function stripPollOptionNumber(name: string): string {
  return name.trim().replace(/^\d+[).:-]\s+/, '');
}

function chunkOptions(options: FlowPromptOption[], maxOptionsPerPoll: number): FlowPromptOption[][] {
  const chunks: FlowPromptOption[][] = [];
  let index = 0;
  while (index < options.length) {
    const remaining = options.length - index;
    let chunkSize = Math.min(maxOptionsPerPoll, remaining);
    if (remaining - chunkSize === 1 && chunkSize > 2) {
      chunkSize -= 1;
    }
    chunks.push(options.slice(index, index + chunkSize));
    index += chunkSize;
  }
  return chunks;
}

function questionMessageByChat(
  flowPrompt: Pick<FlowPrompt, 'deliveryPlanJson' | 'deliveryRoute'>,
  messages: FlowPromptMessage[]
): FlowPromptMessage[] {
  const plan = parseFlowPromptDeliveryPlan(flowPrompt.deliveryPlanJson);
  if (plan) {
    const parts = activeFlowPromptDeliveryParts(
      plan,
      flowPromptDeliveryRoute(flowPrompt.deliveryRoute)
    );
    if (parts.some((part) => part.questionAnchor !== undefined)) {
      const anchorKeys = new Set(parts
        .filter((part) => part.questionAnchor)
        .map((part) => part.key));
      return messages
        .filter((message) => Boolean(
          message.deliveryPartKey && anchorKeys.has(message.deliveryPartKey)
        ))
        .sort(compareFlowPromptMessages);
    }
  }
  const byChat = new Map<string, FlowPromptMessage>();
  for (const message of [...messages].sort(compareFlowPromptMessages)) {
    if (!byChat.has(message.chatId)) {
      byChat.set(message.chatId, message);
    }
  }
  return [...byChat.values()];
}

function nonBlankExactText(value: string | undefined): string | undefined {
  return value && value.trim() ? value : undefined;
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

export async function scheduleFlowPromptExpirationJob(
  queue: BotJobQueue | undefined,
  flowPromptId: string,
  expiresAt: Date
): Promise<void> {
  if (!queue) {
    return;
  }
  await enqueueJob(queue, 'flowPrompt.expire', { flowPromptId }, {
    delay: Math.max(0, expiresAt.getTime() - Date.now()),
    jobId: `flowPrompt.expire:${flowPromptId}:${expiresAt.getTime()}`
  });
}

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function defaultCoreT(key: string, params?: Record<string, unknown>): string {
  const coreKey = key.startsWith('core.') ? key.slice('core.'.length) : key;
  const template = CORE_EN_MESSAGES[coreKey] ?? key;
  return template.replace(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g, (_match, name: string) => String(params?.[name] ?? ''));
}
