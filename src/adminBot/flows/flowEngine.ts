import { ChatContext, FlowPromptStatus, FlowSessionStatus, PollSelectionRule, Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../../platform/db/prisma';
import type { AuditLogger } from '../../platform/audit/auditLog';
import { enqueueJob, type BotJobQueue } from '../../platform/jobs/queue';
import type {
  NormalizedMessage,
  OutboundSendResult,
  PollVoteUpdate,
  PrivateDeliveryFallback,
  PrivateDeliveryFallbackResult,
  SendTextOptions,
  TransportAdapter
} from '../../platform/transport/transportTypes';
import { normalizePrivateDeliveryFallback } from '../../platform/transport/privateDeliveryFallback';
import { CORE_EN_MESSAGES } from '../../platform/i18n/defaultCatalog';
import type { TranslateFn } from '../../platform/i18n';
import { actorIdentityWids, type MessageActor } from '../../platform/identity/messageActor';
import { parseNumberedChoices } from './choiceParser';
import {
  FlowPromptManager,
  type FlowPromptLock,
  type FlowPromptObservationResult,
  type FlowPromptPromptInput,
  type FlowPromptPromptResult
} from './flowPromptManager';
import { renderStepPrompt } from './menuRenderer';
import type { FlowDefinition, FlowInputResolution, FlowState, FlowStep } from './flowTypes';
import { resolveRuntimeBindingId } from '../../platform/tenancy/accountTenant';

export type { FlowPromptLock, FlowPromptObservationResult, FlowPromptPromptInput, FlowPromptPromptResult } from './flowPromptManager';

export type FlowPromptLockHandler = (
  lock: FlowPromptLock,
  transport: TransportAdapter
) => boolean | void | Promise<boolean | void>;

export interface FlowLookupContext {
  actor?: MessageActor | undefined;
  t?: TranslateFn | undefined;
}

export interface FlowSessionTranslatorInput {
  session: {
    id: string;
    flowType: string;
    chatId: string;
    identityId: string;
    scopeId?: string | undefined;
  };
  message?: NormalizedMessage | undefined;
  actor?: MessageActor | undefined;
  definition?: FlowDefinition | undefined;
}

export type FlowSessionTranslator = (input: FlowSessionTranslatorInput) => Promise<TranslateFn | undefined>;

export interface FlowSessionSnapshot {
  id: string;
  flowType: string;
  status: FlowSessionStatus;
  chatId: string;
  originChatId?: string | undefined;
  conversationChatId?: string | undefined;
  identityId: string;
  scopeId?: string | undefined;
  state: FlowState;
  expiresAt: Date;
}

export type FlowSessionExpirationResult =
  | { status: 'expired'; flowSessionId: string }
  | { status: 'deferred'; flowSessionId: string; expiresAt: Date }
  | { status: 'inactive'; flowSessionId: string }
  | { status: 'missing'; flowSessionId: string };

export interface FlowStartResult {
  flowSessionId: string;
  privateDeliveryFallback?: PrivateDeliveryFallbackResult | undefined;
}

interface FlowStartOptions {
  definition: FlowDefinition;
  scopeId?: string | undefined;
  initialData?: Record<string, unknown> | undefined;
  initialHistory?: string[] | undefined;
  privateDeliveryFallback?: PrivateDeliveryFallback | undefined;
}

export interface FlowStartInput extends FlowStartOptions {
  message: NormalizedMessage;
  conversationChatId?: string | undefined;
  conversationContext?: 'private' | 'group' | undefined;
}

export interface FlowPrivateContinuationStartInput extends FlowStartOptions {
  originMessage: NormalizedMessage;
  recipientWid: string;
}

interface FlowSessionStartInput extends FlowStartOptions {
  originMessage: NormalizedMessage;
  conversationChatId: string;
  conversationContext: 'private' | 'group';
  identityId: string;
}

export class FlowEngine {
  private readonly definitions = new Map<string, FlowDefinition>();
  private readonly promptHandlers = new Map<string, FlowPromptLockHandler[]>();
  private readonly prompts: FlowPromptManager;
  private readonly runtimeBindingId: string;

  constructor(
    private readonly transport: TransportAdapter,
    private readonly db: PrismaClient = prisma,
    audit?: AuditLogger | undefined,
    private readonly queue?: BotJobQueue | undefined,
    runtimeBindingId?: string | undefined,
    private readonly fallbackT: TranslateFn = defaultCoreT,
    private readonly resolveSessionTranslator?: FlowSessionTranslator | undefined
  ) {
    this.runtimeBindingId = resolveRuntimeBindingId(runtimeBindingId);
    this.prompts = new FlowPromptManager(db, audit, queue, fallbackT, this.runtimeBindingId);
  }

  register(definition: FlowDefinition): void {
    this.definitions.set(definition.flowType, definition);
  }

  registerPromptHandler(purpose: string, handler: FlowPromptLockHandler): void {
    const normalizedPurpose = purpose.trim();
    if (!normalizedPurpose) {
      throw new Error('FlowPrompt lock handler purpose is required.');
    }

    this.promptHandlers.set(normalizedPurpose, [
      ...(this.promptHandlers.get(normalizedPurpose) ?? []),
      handler
    ]);
  }

  promptChoice(input: FlowPromptPromptInput, transport: TransportAdapter = this.transport): Promise<FlowPromptPromptResult> {
    return this.prompts.prompt(input, transport);
  }

  lockPromptBySubject(input: {
    purpose: string;
    subjectId: string;
    voterWid: string;
    voterWids?: string[] | undefined;
    optionIds: string[];
    transport?: TransportAdapter | undefined;
    source?: string | undefined;
    t?: TranslateFn | undefined;
  }): Promise<FlowPromptObservationResult> {
    return this.prompts.lockBySubject(input);
  }

  cancelPromptBySubject(input: {
    purpose: string;
    subjectId: string;
    includeLocked?: boolean | undefined;
  }): Promise<number> {
    return this.prompts.cancelBySubject(input);
  }

  observeVote(
    vote: PollVoteUpdate,
    transport: TransportAdapter = this.transport,
    source = 'event'
  ): Promise<FlowPromptObservationResult> {
    return this.prompts.observeVote(vote, transport, source);
  }

  observeQuotedReply(input: {
    quotedMessageId: string;
    voterWid: string;
    body: string;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
    t?: TranslateFn | undefined;
  }): Promise<FlowPromptObservationResult> {
    return this.prompts.observeQuotedReply(input);
  }

  observePlainReply(input: {
    chatId: string;
    voterWid: string;
    body: string;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
    t?: TranslateFn | undefined;
  }): Promise<FlowPromptObservationResult> {
    return this.prompts.observePlainReply(input);
  }

  reconcilePrompt(flowPromptId: string, transport: TransportAdapter = this.transport): Promise<FlowPromptObservationResult[]> {
    return this.prompts.reconcile(flowPromptId, transport);
  }

  listOpenPromptIds(input: {
    purpose: string;
    subjectType?: string | undefined;
    messageKind?: string | undefined;
    limit?: number | undefined;
  }): Promise<string[]> {
    return this.prompts.listOpenPromptIds(input);
  }

  getLockedPromptLock(flowPromptId: string): Promise<FlowPromptLock | undefined> {
    return this.prompts.getLockedPromptLock(flowPromptId);
  }

  listLockedPromptLocks(input: {
    purpose: string;
    subjectType?: string | undefined;
    limit?: number | undefined;
  }): Promise<FlowPromptLock[]> {
    return this.prompts.listLockedPromptLocks(input);
  }

  acknowledgePromptLock(flowPromptId: string): Promise<boolean> {
    return this.prompts.acknowledgePromptLock(flowPromptId);
  }

  async dispatchPromptObservationResults(
    results: FlowPromptObservationResult[],
    transport: TransportAdapter = this.transport
  ): Promise<void> {
    for (const result of results) {
      if (result.handled && result.locked) {
        await this.dispatchPromptLock(result.lock, transport);
      }
    }
  }

  async dispatchPromptLock(lock: FlowPromptLock, transport: TransportAdapter = this.transport): Promise<boolean> {
    let handled = await this.advanceFlowFromPromptLock(lock, transport);
    const handlers = this.promptHandlers.get(lock.purpose) ?? [];

    for (const handler of handlers) {
      const result = await handler(lock, transport);
      if (result !== false) {
        handled = true;
      }
    }

    return handled;
  }

  async startFlow(input: FlowStartInput): Promise<FlowStartResult> {
    assertContext(input.definition, input.message.context);
    return this.startFlowSession({
      definition: input.definition,
      originMessage: input.message,
      conversationChatId: input.conversationChatId ?? input.message.chatId,
      conversationContext: input.conversationContext ?? input.message.context,
      identityId: input.message.senderWid,
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      ...(input.initialData ? { initialData: input.initialData } : {}),
      ...(input.initialHistory ? { initialHistory: input.initialHistory } : {}),
      ...(input.privateDeliveryFallback ? { privateDeliveryFallback: input.privateDeliveryFallback } : {})
    });
  }

  async startPrivateContinuation(input: FlowPrivateContinuationStartInput): Promise<FlowStartResult> {
    assertContext(input.definition, 'private');
    const recipientWid = normalizePrivateFlowRecipient(input.recipientWid);
    return this.startFlowSession({
      definition: input.definition,
      originMessage: input.originMessage,
      conversationChatId: recipientWid,
      conversationContext: 'private',
      identityId: recipientWid,
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      ...(input.initialData ? { initialData: input.initialData } : {}),
      ...(input.initialHistory ? { initialHistory: input.initialHistory } : {}),
      ...(input.privateDeliveryFallback ? { privateDeliveryFallback: input.privateDeliveryFallback } : {})
    });
  }

  private async startFlowSession(input: FlowSessionStartInput): Promise<FlowStartResult> {
    this.register(input.definition);
    const state: FlowState = {
      currentStepId: input.definition.initialStepId,
      history: input.initialHistory ?? [],
      data: flowInitialData(input.initialData, input.privateDeliveryFallback)
    };
    const rawStep = input.definition.steps[input.definition.initialStepId];
    if (!rawStep) {
      throw new Error(`Flow ${input.definition.flowType} has no initial step ${input.definition.initialStepId}`);
    }
    const step = flowStepForState(rawStep, state);

    const data: Prisma.FlowSessionUncheckedCreateInput = {
      runtimeBindingId: this.runtimeBindingId,
      flowType: input.definition.flowType,
      chatId: input.conversationChatId,
      originChatId: input.originMessage.chatId,
      originContext: input.originMessage.context === 'private' ? 'PRIVATE' : 'GROUP',
      conversationChatId: input.conversationChatId,
      conversationContext: input.conversationContext === 'private' ? 'PRIVATE' : 'GROUP',
      identityId: input.identityId,
      stateJson: state as unknown as Prisma.InputJsonValue,
      expiresAt: new Date(Date.now() + input.definition.timeoutMinutes * 60_000),
      ...(input.scopeId ? { scopeId: input.scopeId } : {})
    };
    const session = await this.db.flowSession.create({ data });

    try {
      await this.scheduleSessionExpiry(session.id, session.expiresAt);
      await this.replaceMenuOptions(session.id, step);
      const privateDeliveryFallback = await this.sendStep(session, input.definition, step, state);
      return {
        flowSessionId: session.id,
        ...(privateDeliveryFallback ? { privateDeliveryFallback } : {})
      };
    } catch (error) {
      await this.db.flowSession.update({
        where: { id: session.id },
        data: { status: FlowSessionStatus.CANCELLED }
      });
      throw error;
    }
  }

  async expireSessionIfDue(
    flowSessionId: string,
    input: { now?: Date | undefined; t?: TranslateFn | undefined } = {}
  ): Promise<FlowSessionExpirationResult> {
    const session = await this.db.flowSession.findUnique({
      where: { id: flowSessionId }
    });
    if (!session) {
      return { status: 'missing', flowSessionId };
    }
    if (session.status !== FlowSessionStatus.ACTIVE) {
      return { status: 'inactive', flowSessionId };
    }
    const sessionRuntimeBindingId = (session as { runtimeBindingId?: string | undefined }).runtimeBindingId;
    if (sessionRuntimeBindingId && sessionRuntimeBindingId !== this.runtimeBindingId) {
      return { status: 'inactive', flowSessionId };
    }
    if (session.expiresAt > (input.now ?? new Date())) {
      await this.scheduleSessionExpiry(session.id, session.expiresAt);
      return { status: 'deferred', flowSessionId, expiresAt: session.expiresAt };
    }
    const definition = this.definitions.get(session.flowType);
    const t = await this.tForSession(session, { definition, fallback: input.t });
    await this.expireSession(session, session.chatId, t);
    return { status: 'expired', flowSessionId };
  }

  async hasActiveFlow(message: NormalizedMessage, context?: FlowLookupContext | undefined): Promise<boolean> {
    const session = await this.findLatestActiveSession(message, context);
    return Boolean(session);
  }

  async cancelActiveFlow(message: NormalizedMessage, context?: FlowLookupContext | undefined): Promise<FlowSessionSnapshot | undefined> {
    const session = await this.findLatestActiveSession(message, context);
    if (!session) {
      return undefined;
    }
    const updated = await this.db.flowSession.updateMany({
      where: {
        id: session.id,
        status: FlowSessionStatus.ACTIVE
      },
      data: { status: FlowSessionStatus.CANCELLED }
    });
    if (updated.count !== 1) {
      return undefined;
    }
    await this.prompts.cancelByFlowSessionId(session.id);
    return {
      id: session.id,
      flowType: session.flowType,
      status: FlowSessionStatus.CANCELLED,
      chatId: session.chatId,
      ...(session.originChatId ? { originChatId: session.originChatId } : {}),
      ...(session.conversationChatId ? { conversationChatId: session.conversationChatId } : {}),
      identityId: session.identityId,
      ...(session.scopeId ? { scopeId: session.scopeId } : {}),
      state: parseFlowState(session.stateJson),
      expiresAt: session.expiresAt
    };
  }

  async getSessionSnapshot(sessionId: string): Promise<FlowSessionSnapshot | undefined> {
    const session = await this.db.flowSession.findUnique({
      where: { id: sessionId }
    });
    if (!session) {
      return undefined;
    }
    return {
      id: session.id,
      flowType: session.flowType,
      status: session.status,
      chatId: session.chatId,
      ...(session.originChatId ? { originChatId: session.originChatId } : {}),
      ...(session.conversationChatId ? { conversationChatId: session.conversationChatId } : {}),
      identityId: session.identityId,
      ...(session.scopeId ? { scopeId: session.scopeId } : {}),
      state: parseFlowState(session.stateJson),
      expiresAt: session.expiresAt
    };
  }

  async handleFlowInput(message: NormalizedMessage, input: string, context?: FlowLookupContext | undefined): Promise<void> {
    const session = await this.findLatestActiveSession(message, context);
    if (!session) {
      return;
    }

    const rawDefinition = this.definitions.get(session.flowType);
    if (session.expiresAt < new Date()) {
      await this.expireSession(session, message.chatId, await this.tForSession(session, {
        message,
        actor: context?.actor,
        definition: rawDefinition,
        fallback: context?.t
      }));
      return;
    }
    if (!rawDefinition) {
      const t = await this.tForSession(session, {
        message,
        actor: context?.actor,
        fallback: context?.t
      });
      const sent = await this.transport.sendText(
        message.chatId,
        t('core.flow.definitionMissing'),
        flowSendTextOptions(parseFlowState(session.stateJson))
      );
      await this.applyPrivateDeliveryFallbackResult(session.id, sent);
      return;
    }

    const definition = await this.definitionForSession(session, rawDefinition, {
      message,
      actor: context?.actor,
      fallback: context?.t
    });
    const state = parseFlowState(session.stateJson);
    const rawStep = definition.steps[state.currentStepId];
    const step = rawStep ? flowStepForState(rawStep, state) : undefined;
    if (step?.kind === 'choice') {
      const controlResolution = resolveChoiceControlInput(definition, state, input);
      if (controlResolution) {
        await this.applyFlowResolution(session, definition, controlResolution);
        return;
      }

      const result = await this.observePlainReply({
        chatId: message.chatId,
        voterWid: message.senderWid,
        body: input,
        fromMe: message.fromMe,
        transport: this.transport
      });
      if (result.handled) {
        if (result.locked) {
          await this.dispatchPromptLock(result.lock, this.transport);
        }
        return;
      }

      await this.refreshSessionExpiry(session, definition);
      const sent = await this.transport.sendText(message.chatId, renderStepPrompt({
        ...step,
        prompt: step.promptForState?.(state) ?? step.prompt
      }, definition.t), flowSendTextOptions(state));
      await this.applyPrivateDeliveryFallbackResult(session.id, sent);
      return;
    }

    const resolution = resolveFlowStepInput(definition, state, input, message);

    await this.applyFlowResolution(session, definition, resolution);
  }

  private async findLatestActiveSession(message: NormalizedMessage, context?: FlowLookupContext | undefined) {
    const lookup = flowSessionLookup(message, context?.actor);
    const sessions = await this.db.flowSession.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        status: FlowSessionStatus.ACTIVE,
        conversationContext: lookup.conversationContext,
        OR: [
          { chatId: { in: lookup.chatIds } },
          { identityId: { in: lookup.identityIds } }
        ]
      },
      orderBy: [
        { expiresAt: 'desc' },
        { updatedAt: 'desc' }
      ],
      take: 1
    });
    return sessions[0] ?? null;
  }

  private async advanceFlowFromPromptLock(
    lock: FlowPromptLock,
    _transport: TransportAdapter
  ): Promise<boolean> {
    if (!lock.flowSessionId || !lock.stepId) {
      return false;
    }

    const session = await this.db.flowSession.findUnique({
      where: { id: lock.flowSessionId }
    });
    if (!session || session.status !== FlowSessionStatus.ACTIVE) {
      return false;
    }
    const rawDefinition = this.definitions.get(session.flowType);
    if (session.expiresAt < new Date()) {
      await this.expireSession(session, session.chatId, await this.tForSession(session, {
        definition: rawDefinition
      }));
      return true;
    }

    if (!rawDefinition) {
      const t = await this.tForSession(session);
      const sent = await this.transport.sendText(session.chatId, t('core.flow.definitionMissing'), flowSendTextOptions(parseFlowState(session.stateJson)));
      await this.applyPrivateDeliveryFallbackResult(session.id, sent);
      return true;
    }
    const definition = await this.definitionForSession(session, rawDefinition);

    const state = parseFlowState(session.stateJson);
    if (state.currentStepId !== lock.stepId) {
      return false;
    }

    const rawStep = definition.steps[lock.stepId];
    if (!rawStep) {
      return false;
    }
    const step = flowStepForState(rawStep, state);
    if (step.kind !== 'choice') {
      return false;
    }

    const values = lock.selectedOptions.flatMap((option) => {
      const value = step.options?.[option.number - 1]?.value;
      return value === undefined ? [] : [value];
    });
    const resolution = recordStepAndAdvance(definition, state, step, values);
    await this.applyFlowResolution(session, definition, resolution);
    return true;
  }

  private async replaceMenuOptions(flowSessionId: string, step: FlowStep): Promise<void> {
    await this.db.menuOption.deleteMany({ where: { flowSessionId } });
    if (!step.options?.length) {
      return;
    }
    await this.db.menuOption.createMany({
      data: step.options.map((option, index) => ({
        flowSessionId,
        optionNumber: index + 1,
        label: option.label,
        valueJson: option.value as Prisma.InputJsonValue
      }))
    });
  }

  private async applyFlowResolution(
    session: { id: string; chatId: string; identityId: string; expiresAt: Date },
    definition: FlowDefinition,
    resolution: FlowInputResolution
  ): Promise<void> {
    if (resolution.status === 'continue') {
      const expiresAt = refreshedFlowExpiresAt(definition);
      await this.db.flowSession.update({
        where: { id: session.id },
        data: {
          stateJson: resolution.state as unknown as Prisma.InputJsonValue,
          expiresAt
        }
      });
      await this.scheduleSessionExpiry(session.id, expiresAt);
      await this.replaceMenuOptions(session.id, resolution.nextStep);
      await this.sendStep({ ...session, expiresAt }, definition, resolution.nextStep, resolution.state);
      return;
    }

    const remainsActive = resolution.status === 'error';
    const expiresAt = remainsActive ? refreshedFlowExpiresAt(definition) : undefined;
    await this.db.flowSession.update({
      where: { id: session.id },
      data: {
        status:
          resolution.status === 'cancelled'
            ? FlowSessionStatus.CANCELLED
            : resolution.status === 'complete'
              ? FlowSessionStatus.COMPLETED
              : FlowSessionStatus.ACTIVE,
        stateJson: resolution.state as unknown as Prisma.InputJsonValue,
        ...(expiresAt ? { expiresAt } : {})
      }
    });
    if (expiresAt) {
      await this.scheduleSessionExpiry(session.id, expiresAt);
    }
    if (resolution.reply) {
      const sent = await this.transport.sendText(session.chatId, resolution.reply, flowSendTextOptions(resolution.state));
      await this.applyPrivateDeliveryFallbackResult(session.id, sent);
    }
  }

  private async refreshSessionExpiry(
    session: { id: string },
    definition: FlowDefinition
  ): Promise<Date> {
    const expiresAt = refreshedFlowExpiresAt(definition);
    await this.db.flowSession.update({
      where: { id: session.id },
      data: { expiresAt }
    });
    await this.scheduleSessionExpiry(session.id, expiresAt);
    return expiresAt;
  }

  private scheduleSessionExpiry(flowSessionId: string, expiresAt: Date): Promise<void> {
    return scheduleFlowSessionExpirationJob(this.queue, flowSessionId, expiresAt);
  }

  private async definitionForSession(
    session: {
      id: string;
      flowType: string;
      chatId: string;
      identityId: string;
      scopeId?: string | null | undefined;
    },
    definition: FlowDefinition,
    input: {
      message?: NormalizedMessage | undefined;
      actor?: MessageActor | undefined;
      fallback?: TranslateFn | undefined;
    } = {}
  ): Promise<FlowDefinition> {
    const t = await this.tForSession(session, {
      ...input,
      definition
    });
    return t === definition.t ? definition : { ...definition, t };
  }

  private async tForSession(
    session: {
      id: string;
      flowType: string;
      chatId: string;
      identityId: string;
      scopeId?: string | null | undefined;
    },
    input: {
      message?: NormalizedMessage | undefined;
      actor?: MessageActor | undefined;
      definition?: FlowDefinition | undefined;
      fallback?: TranslateFn | undefined;
    } = {}
  ): Promise<TranslateFn> {
    const scoped = await this.resolveSessionTranslator?.({
      session: {
        id: session.id,
        flowType: session.flowType,
        chatId: session.chatId,
        identityId: session.identityId,
        ...(session.scopeId ? { scopeId: session.scopeId } : {})
      },
      ...(input.message ? { message: input.message } : {}),
      ...(input.actor ? { actor: input.actor } : {}),
      ...(input.definition ? { definition: input.definition } : {})
    });
    return scoped ?? input.definition?.t ?? input.fallback ?? this.fallbackT;
  }

  private async expireSession(
    session: { id: string; stateJson?: unknown },
    chatId: string,
    t: TranslateFn | undefined
  ): Promise<void> {
    await this.db.flowSession.update({
      where: { id: session.id },
      data: { status: FlowSessionStatus.EXPIRED }
    });
    await this.db.flowPrompt.updateMany({
      where: { flowSessionId: session.id, status: FlowPromptStatus.OPEN },
      data: { status: FlowPromptStatus.EXPIRED }
    });
    const sent = await this.transport.sendText(
      chatId,
      (t ?? this.fallbackT)('core.flow.expired'),
      session.stateJson === undefined ? undefined : flowSendTextOptions(parseFlowState(session.stateJson))
    );
    await this.applyPrivateDeliveryFallbackResult(session.id, sent);
  }

  private async sendStep(
    session: { id: string; chatId: string; identityId: string; expiresAt: Date },
    definition: FlowDefinition,
    step: FlowStep,
    state: FlowState
  ): Promise<PrivateDeliveryFallbackResult | undefined> {
    step = flowStepForState(step, state);
    const prompt = step.promptForState?.(state) ?? step.prompt;
    const mentionedWids = step.mentionedWidsForState?.(state) ?? [];
    const promptSendOptions = step.promptSendOptionsForState?.(state);
    if (step.kind === 'choice') {
      const promptResult = await this.promptChoice({
        purpose: flowStepPromptPurpose(definition.flowType, step.id),
        flowSessionId: session.id,
        stepId: step.id,
        subjectType: 'FlowSession',
        subjectId: session.id,
        question: prompt,
        options: (step.options ?? []).map((option, index) => ({
          id: `option-${index + 1}`,
          label: option.label
        })),
        recipientWids: [session.chatId],
        ...(promptSendOptions ? { questionSendOptions: promptSendOptions } : {}),
        ...(mentionedWids.length ? { mentionedWids } : {}),
        ...(flowPrivateDeliveryFallback(state) ? { privateDeliveryFallback: flowPrivateDeliveryFallback(state)! } : {}),
        eligibleVoterWids: [session.identityId],
        selectionRule: (step.maxSelections ?? 1) > 1 ? PollSelectionRule.MULTIPLE : PollSelectionRule.SINGLE,
        minSelections: step.minSelections,
        maxSelections: step.maxSelections,
        expiresAt: session.expiresAt,
        t: definition.t
      }, this.transport);
      return this.applyPrivateDeliveryFallbackResult(session.id, promptResult);
    }

    const sent = await this.transport.sendText(
      session.chatId,
      renderStepPrompt({ ...step, prompt }, definition.t),
      flowSendTextOptions(state, mentionedWids)
    );
    return this.applyPrivateDeliveryFallbackResult(session.id, sent);
  }

  private async applyPrivateDeliveryFallbackResult(
    sessionId: string,
    sent: Pick<OutboundSendResult, 'privateDeliveryFallback'> | undefined
  ): Promise<PrivateDeliveryFallbackResult | undefined> {
    const fallback = sent?.privateDeliveryFallback;
    if (!fallback) {
      return undefined;
    }
    await this.db.flowSession.update({
      where: { id: sessionId },
      data: {
        chatId: fallback.chatId,
        conversationChatId: fallback.chatId,
        conversationContext: ChatContext.GROUP
      }
    });
    return fallback;
  }
}

export function resolveFlowStepInput(
  definition: FlowDefinition,
  state: FlowState,
  input: string,
  message?: NormalizedMessage
): FlowInputResolution {
  const rawStep = definition.steps[state.currentStepId];
  if (!rawStep) {
    return { status: 'error', state, reply: definition.t('core.flow.unknownStep', { stepId: state.currentStepId }) };
  }
  const step = flowStepForState(rawStep, state);

  if (step.privateOnly && message?.context === 'group') {
    return { status: 'error', state, reply: definition.t('core.flow.privateOnly') };
  }
  if (step.groupOnly && message?.context === 'private') {
    return { status: 'error', state, reply: definition.t('core.flow.groupOnly') };
  }

  const normalized = input.trim();
  const lowered = normalized.toLowerCase();
  if (isFlowCancelCommand(lowered)) {
    return { status: 'cancelled', state, reply: definition.t('core.flow.cancelled') };
  }

  if (step.skipOnSymbolInput && isSymbolOnlyFlowInput(normalized)) {
    return recordStepAndAdvance(definition, state, step, step.kind === 'choice' ? [] : null);
  }

  if (step.kind === 'choice') {
    const options = step.options ?? [];
    const parsed = parseNumberedChoices(normalized, {
      optionCount: options.length,
      t: definition.t,
      minSelections: step.minSelections,
      maxSelections: step.maxSelections
    });
    if (!parsed.ok) {
      return { status: 'error', state, reply: parsed.errors.join('\n') };
    }
    if (parsed.kind === 'command') {
      if (parsed.command === 'cancel') {
        return { status: 'cancelled', state, reply: definition.t('core.flow.cancelled') };
      }
      const values = parsed.command === 'all' ? options.map((option) => option.value) : [];
      return recordStepAndAdvance(definition, state, step, values);
    }
    const values = parsed.selections.map((selection) => options[selection - 1]?.value);
    return recordStepAndAdvance(definition, state, step, values);
  }

  if (step.kind === 'confirmation') {
    if (normalized !== 'CONFIRM') {
      return { status: 'error', state, reply: definition.t('core.flow.confirmRequired') };
    }
    return recordStepAndAdvance(definition, state, step, true);
  }

  const stepResolution = step.resolveInput?.({ definition, state, step, input: normalized, message });
  if (stepResolution?.status === 'error') {
    return {
      status: 'error',
      state: stepResolution.state ?? state,
      reply: stepResolution.reply
    };
  }
  if (stepResolution?.status === 'use-value') {
    return recordStepAndAdvance(definition, state, step, stepResolution.value);
  }

  return recordStepAndAdvance(definition, state, step, normalized);
}

function isSymbolOnlyFlowInput(input: string): boolean {
  return input.length > 0 && !/[\p{L}\p{N}]/u.test(input);
}

function resolveChoiceControlInput(
  definition: FlowDefinition,
  state: FlowState,
  input: string
): FlowInputResolution | undefined {
  const normalized = input.trim().toLowerCase();
  if (isFlowCancelCommand(normalized)) {
    return { status: 'cancelled', state, reply: definition.t('core.flow.cancelled') };
  }
  return undefined;
}

function recordStepAndAdvance(
  definition: FlowDefinition,
  state: FlowState,
  step: FlowStep,
  value: unknown
): FlowInputResolution {
  const nextStepId = nextStepIdFor(step, value);
  const nextState: FlowState = {
    currentStepId: nextStepId ?? step.id,
    history: [...state.history, step.id],
    data: {
      ...state.data,
      [step.id]: value
    }
  };

  if (!nextStepId) {
    return {
      status: 'complete',
      state: nextState,
      reply: definition.completionReply === false ? '' : definition.completionReply ?? definition.t('core.flow.complete')
    };
  }

  return continueToStep(definition, nextState, nextStepId);
}

function nextStepIdFor(step: FlowStep, value: unknown): string | undefined {
  const valueMap = step.nextStepIdByValue;
  if (!valueMap) {
    return step.nextStepId;
  }
  const key = flowValueKey(value);
  return key !== undefined ? valueMap[key] ?? step.nextStepId : step.nextStepId;
}

function flowValueKey(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return value.length === 1 ? flowValueKey(value[0]) : undefined;
  }
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return undefined;
}

function continueToStep(definition: FlowDefinition, state: FlowState, stepId: string): FlowInputResolution {
  const rawNextStep = definition.steps[stepId];
  if (!rawNextStep) {
    return { status: 'error', state, reply: definition.t('core.flow.unknownNextStep', { stepId }) };
  }
  const nextStep = flowStepForState(rawNextStep, state);
  return {
    status: 'continue',
    state,
    reply: renderStepPrompt(nextStep, definition.t),
    nextStep
  };
}

function flowStepForState(step: FlowStep, state: FlowState): FlowStep {
  const options = step.optionsForState?.(state);
  return options ? { ...step, options } : step;
}

function isFlowCancelCommand(input: string): boolean {
  return input === '/cancel' || input === '/stop';
}

function parseFlowState(value: unknown): FlowState {
  const state = value as Partial<FlowState>;
  return {
    currentStepId: String(state.currentStepId ?? ''),
    history: Array.isArray(state.history) ? state.history.map(String) : [],
    data: typeof state.data === 'object' && state.data !== null ? (state.data as Record<string, unknown>) : {}
  };
}

function flowStepPromptPurpose(flowType: string, stepId: string): string {
  return `flow.${flowType}.${stepId}`;
}

function flowSessionLookup(message: NormalizedMessage, actor: MessageActor | undefined): {
  conversationContext: ChatContext;
  chatIds: string[];
  identityIds: string[];
} {
  const identityIds = uniqueFlowWids([
    message.senderWid,
    message.authorWid,
    ...actorIdentityWids(actor)
  ]);
  if (message.context === 'private') {
    const aliases = uniqueFlowWids([
      message.chatId,
      ...identityIds
    ]).filter((wid) => !wid.endsWith('@g.us'));
    return {
      conversationContext: ChatContext.PRIVATE,
      chatIds: aliases,
      identityIds: aliases
    };
  }

  return {
    conversationContext: ChatContext.GROUP,
    chatIds: [message.chatId],
    identityIds
  };
}

const FLOW_PRIVATE_DELIVERY_FALLBACK_KEY = '__privateDeliveryFallback';

function flowInitialData(
  initialData: Record<string, unknown> | undefined,
  privateDeliveryFallback: PrivateDeliveryFallback | undefined
): Record<string, unknown> {
  const fallback = normalizePrivateDeliveryFallback(privateDeliveryFallback);
  return {
    ...(initialData ?? {}),
    ...(fallback ? { [FLOW_PRIVATE_DELIVERY_FALLBACK_KEY]: fallback } : {})
  };
}

function flowPrivateDeliveryFallback(state: FlowState): PrivateDeliveryFallback | undefined {
  const raw = state.data[FLOW_PRIVATE_DELIVERY_FALLBACK_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  return normalizePrivateDeliveryFallback({
    chatId: String(record.chatId ?? ''),
    mentionedWids: Array.isArray(record.mentionedWids)
      ? record.mentionedWids.map((wid) => String(wid))
      : [],
    quotedMessageId: typeof record.quotedMessageId === 'string' ? record.quotedMessageId : undefined
  });
}

function flowSendTextOptions(state: FlowState, mentionedWids: string[] = []): SendTextOptions | undefined {
  const fallback = flowPrivateDeliveryFallback(state);
  const options: SendTextOptions = {
    ...(mentionedWids.length ? { mentionedWids } : {}),
    ...(fallback ? { privateDeliveryFallback: fallback } : {})
  };
  return Object.keys(options).length > 0 ? options : undefined;
}

function refreshedFlowExpiresAt(definition: FlowDefinition): Date {
  return new Date(Date.now() + definition.timeoutMinutes * 60_000);
}

export async function scheduleFlowSessionExpirationJob(
  queue: BotJobQueue | undefined,
  flowSessionId: string,
  expiresAt: Date
): Promise<void> {
  if (!queue) {
    return;
  }
  await enqueueJob(queue, 'flowSession.expire', { flowSessionId }, {
    delay: Math.max(0, expiresAt.getTime() - Date.now()),
    jobId: `flowSession.expire:${flowSessionId}:${expiresAt.getTime()}`
  });
}

function defaultCoreT(key: string, params?: Record<string, unknown>): string {
  const coreKey = key.startsWith('core.') ? key.slice('core.'.length) : key;
  const template = CORE_EN_MESSAGES[coreKey] ?? key;
  return template.replace(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g, (_match, name: string) => String(params?.[name] ?? ''));
}

function assertContext(definition: FlowDefinition, context: 'private' | 'group'): void {
  if (definition.context === 'private' && context !== 'private') {
    throw new Error('This flow must be started in a private chat.');
  }
  if (definition.context === 'group' && context !== 'group') {
    throw new Error('This flow must be started in a group chat.');
  }
}

function normalizePrivateFlowRecipient(recipientWid: string): string {
  const normalized = recipientWid.trim();
  if (!normalized || normalized.endsWith('@g.us')) {
    throw new Error('A private flow continuation requires a private recipient WID.');
  }
  return normalized;
}

function uniqueFlowWids(values: Array<string | undefined | null>): string[] {
  return [...new Set(values.map((value) => value?.trim() ?? '').filter(Boolean))];
}
