import { liveInput, type LiveInput } from '../../platform/whatsapp/editedInput';
import { z } from 'zod';
import type { TemplateMessageMentions } from '../../../packages/plugin-sdk/src/templates';
import type { FlowPromptOptionInput } from '../../../packages/plugin-sdk/src/flow-prompts';
import { enterFlowSteps, flowMenuPage, canNavigateBack, resolveFlowStepInput, resolveFlowStepInputForEngine, resolveFlowMenuStep, isSymbolOnlyFlowInput, resolveChoiceControlInput, recordStepAndAdvance, preserveInitialPromptDelivery, nextStepIdFor, flowValueKey, continueToStep, flowStepForState, isFlowCancelCommand, isFlowBackCommand } from '../../../packages/plugin-sdk/src/flow-input';
import type { FlowChoiceHelp } from './flowChoiceHelp';
export { resolveFlowStepInput } from '../../../packages/plugin-sdk/src/flow-input';
import { FLOW_NAVIGATION_OPTION_IDS, flowNavigationInput, flowSavedAnswer, initializeFlowNavigationData } from '../../../packages/plugin-sdk/src/flow-input';
import type { FlowPromptLockHandler, FlowPromptLockHandlerOptions, FlowSessionSnapshot, FlowDefinitionResolverRegistration, FlowStartResult, FlowStartOrigin, FlowStartOptions, FlowStartInput, FlowPrivateContinuationStartInput, FlowIdentityStartInput, FlowIdentityStartInspection } from '../../../packages/plugin-sdk/src/flow-engine';
export type { FlowPromptLockHandler, FlowPromptLockHandlerOptions, FlowSessionSnapshot, FlowDefinitionResolverRegistration, FlowStartResult, FlowStartOrigin, FlowStartOptions, FlowStartInput, FlowPrivateContinuationStartInput, FlowIdentityStartInput, FlowIdentityStartInspection } from '../../../packages/plugin-sdk/src/flow-engine';
import {
  ChatContext,
  FlowPromptStatus,
  FlowSessionStatus,
  PollSelectionRule,
  Prisma,
  type FlowSession,
  type PrismaClient
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { FLOW_PRIVATE_DELIVERY_FALLBACK_KEY, lockPrivateFlowRecipient } from '../../platform/governance/crews/privateFlowContinuations';
import { logger } from '../../platform/logging/logger';
import { FlowCompletionService, FLOW_COMPLETION_APPROVAL, completionPayload } from './flowCompletion';
import { pluginFlowOwner } from './pluginFlowOwner';
import { sendFlowOutput, type FlowMediaStores } from './flowMediaOutput';
import { DEFAULT_NATIVE_CONTROL_POLICY, type NativeControlPolicy } from '../../platform/whatsappControls/nativeControlPolicy';
import { FORM_BUNDLE_DATA_KEY, currentFormBundle, planFormBundle, recordedFormBundle, replayFormBundle, withoutFormBundle } from './formBundles';
import { EventAnnouncements } from './eventAnnouncements';
import type { EventAnnouncementInput, EventAnnouncementStatus } from '../../../packages/plugin-sdk/src/flow-engine';
import { flowOutputSchema } from '../../../packages/plugin-sdk/src/flow-output';
import { formFieldPrompt, flowFormDraftSchema, flowFormFieldsSchema, validateFlowForm, type FlowFormAnswers } from '../../../packages/plugin-sdk/src/flow-form';
import { resolveFlowFormSubmission } from '../../../packages/plugin-sdk/src/flow-input';
import { nativeFlowPrompt, type HostFlowPromptInput } from './nativeFlowPrompt';
import { isDeepStrictEqual } from 'node:util';
import { workflowDigest, type WorkflowActionResult, type WorkflowPrincipal } from '../../platform/workflows/contracts';
import { PrismaWorkflowRunStore } from '../../platform/workflows/store';
import type { WorkflowRunRecord } from '../../platform/workflows/store';
import { WorkflowActionCatalog, type WorkflowActionCatalogDeps } from '../../platform/workflows/actionCatalog';
import { WorkflowExecutor } from '../../platform/workflows/executor';
import type { AssistantToolContext } from '../../platform/nlAssistant/tools';
import { parseCommand } from '../router/commandParser';
import { ASSISTANT_FLOW_OWNER, assistantFlowExecution, assistantFlowOwner, assistantFlowOwnerSchema, sameAssistantFlowOwner, type AssistantFlowOwner, type AssistantFlowInput } from './assistantFlow';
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
import { transportIdempotencyKeyForPart } from '../../platform/transport/textChunking';
import { CORE_EN_MESSAGES } from '../../platform/i18n/defaultCatalog';
import type { TranslateFn } from '../../platform/i18n';
import { IdentityAddressService } from '../../platform/identity/identityAddressService';
import { requireStableIdentityAddress, type MessageActor } from '../../platform/identity/messageActor';
import { matchesChoiceReplyAlias, parseChoiceReply, renderChoiceReplyError } from './choiceParser';
import {
  FLOW_PROMPT_BACK_OPTION_ID,
  FlowPromptManager,
  isNativePresentationRefusedError,
  type FlowPromptExpirationResult,
  type FlowPromptLock,
  type FlowPromptObservationResult,
  type FlowPromptPromptInput,
  type FlowPromptPromptResult,
  textReplyChoiceId
} from './flowPromptManager';
import { renderStepPrompt } from './menuRenderer';
import type {
  FlowDefinition,
  FlowInitialPromptDelivery,
  FlowInputResolution,
  FlowNavigationCheckpoint,
  FlowState,
  FlowStep,
  FlowStepPromptDelivery
} from './flowTypes';
import {
  flowScopeBinding,
  initialFlowUnitSelection
} from './unitDisambiguation';
import { resolveRuntimeBindingId } from '../../platform/tenancy/accountTenant';
import { CommandConversationService, commandConversationExecution, commandConversationId, conversationAudienceChat } from '../router/commandConversation';
import type { CommandConversationContext } from '../../../packages/plugin-sdk/src/command-interaction';
import { promptSubjectBelongsToRuntime, runtimeBoundPromptSubjectType } from './runtimeBoundPrompt';

export type { FlowPromptLock, FlowPromptObservationResult, FlowPromptPromptInput, FlowPromptPromptResult } from './flowPromptManager';

export interface FlowPromptLockRecoveryResult {
  discovered: number;
  handled: number;
  failed: number;
}

export interface FlowStepPromptRecoveryResult {
  discovered: number;
  recovered: number;
  preparationCancelled: number;
  alreadyDelivered: number;
  skipped: number;
  failed: number;
}

export interface FlowStepPromptRecoveryInput {
  flowType?: string | undefined;
  limit?: number | undefined;
  transport?: TransportAdapter | undefined;
}

type RegisteredFlowPromptLockBarrier = 'current' | 'consumed' | 'blocked';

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
    unitId?: string | undefined;
  };
  message?: NormalizedMessage | undefined;
  actor?: MessageActor | undefined;
  definition?: FlowDefinition | undefined;
}

export type FlowSessionTranslator = (input: FlowSessionTranslatorInput) => Promise<TranslateFn | undefined>;

export type FlowSessionExpirationResult =
  | { status: 'expired'; flowSessionId: string }
  | { status: 'deferred'; flowSessionId: string; expiresAt: Date }
  | { status: 'inactive'; flowSessionId: string }
  | { status: 'missing'; flowSessionId: string };

export class ActivePrivateFlowConflictError extends Error {
  readonly code = 'ACTIVE_PRIVATE_FLOW_CONFLICT';

  constructor(readonly flowSessionId: string) {
    super(`An active private flow already exists for identity (session ${flowSessionId}).`);
    this.name = 'ActivePrivateFlowConflictError';
  }
}

/**
 * The message that invoked a flow, when a person started it (a command or a reply). A plugin's automatic start
 * (a hook, a job, a WhatsApp suggestion) has none: nobody asked for it in the origin chat.
 */
interface FlowInvocation {
  invocationMessageId?: string | undefined;
}

interface FlowSessionStartInput extends FlowStartOptions, FlowInvocation {
  origin: FlowStartOrigin;
  conversationChatId: string;
  conversationContext: 'private' | 'group';
  identityId: string;
  externalIdempotencyKey?: string | undefined;
}

/** A physical group an assistant task may act in from a private chat. */
export interface AssistantTargetGroup {
  groupId: string;
  groupWid: string;
  displayName: string;
}

type PromptSession = Pick<FlowSession, 'id' | 'chatId' | 'identityId' | 'expiresAt'> &
  Partial<Pick<FlowSession, 'ownerPluginId'>>;

export class FlowEngine {
  private readonly definitions = new Map<string, FlowDefinition>();
  private readonly definitionResolvers: FlowDefinitionResolverRegistration[] = [];
  private readonly definitionResolutions = new Map<string, Promise<FlowDefinition | undefined>>();
  private activeDefinitionRecovery: Promise<void> | undefined;
  private definitionRecoveryScheduled = false;
  private definitionRecoveryRerunRequested = false;
  private definitionRecoveryAttempt = 0;
  private definitionRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly promptHandlers = new Map<string, Array<{
    handler: FlowPromptLockHandler;
    options: FlowPromptLockHandlerOptions;
  }>>();
  private readonly promptLockRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly promptLockRetryAttempts = new Map<string, number>();
  private readonly recoveredPromptFlowTypes = new Set<string>();
  private readonly registeredFlowStepPurposes = new Set<string>();
  private readonly registeredFlowStepPurposeOwners = new Map<string, string>();
  private readonly scheduledRegisteredFlowRecoveries = new Set<string>();
  private readonly registeredFlowRecoveryAttempts = new Map<string, number>();
  private readonly activeStepPromptRecoveries = new Map<string, Promise<FlowStepPromptRecoveryResult>>();
  private transportReady = false;
  private transportReadyResolver: (() => void) | undefined;
  private readonly transportReadyPromise = new Promise<void>((resolve) => {
    this.transportReadyResolver = resolve;
  });
  private readonly startingPromptFlowTypes = new Map<string, number>();
  private readonly startingPrivateContinuations = new Set<string>();
  private readonly startingIdentityFlows = new Map<string, {
    externalIdempotencyKey: string;
    promise: Promise<FlowStartResult>;
  }>();
  private readonly preparingPromptSessions = new Set<string>();
  private readonly dispatchingPromptSessions = new Set<string>();
  private readonly sessionStepPromptDeliveries = new Map<
    string,
    Promise<StepPromptDeliveryResult>
  >();
  private readonly flowTypeOwners = new Map<string,string>();
  private readonly resolvedOwners = new WeakMap<FlowDefinition,string>();
  private readonly completion: FlowCompletionService;
  private privateContinuationAccess?: (id: string, chatId?: string, identityId?: string) => Promise<boolean>;
  flowMediaStores?: FlowMediaStores | undefined;
  private readonly prompts: FlowPromptManager;
  private readonly runtimeBindingId: string;

  constructor(
    private readonly transport: TransportAdapter,
    private readonly db: PrismaClient = prisma,
    audit?: AuditLogger | undefined,
    private readonly queue?: BotJobQueue | undefined,
    runtimeBindingId?: string | undefined,
    private readonly fallbackT: TranslateFn = defaultCoreT,
    private readonly resolveSessionTranslator?: FlowSessionTranslator | undefined,
    private readonly identityAddresses: Pick<
      IdentityAddressService,
      'contactLookupAddresses' | 'findByWid' | 'resolve' | 'resolveStableIdentity' | 'resolveStableIdentityById'
    > = new IdentityAddressService(db)
  ) {
    this.runtimeBindingId = resolveRuntimeBindingId(runtimeBindingId);
    this.prompts = new FlowPromptManager(
      db,
      audit,
      queue,
      fallbackT,
      this.runtimeBindingId,
      identityAddresses,
      (flowSessionId) => this.translatorForPromptSession(flowSessionId),
      (prompt) => this.translatorForPromptSubject(prompt)
    );
    this.completion = new FlowCompletionService(db, this, transport);
    this.registerPromptHandler(FLOW_COMPLETION_APPROVAL, lock => this.completion.decide(lock), { recoverLocked: true });
    this.prompts.onNativeLock = lock => { this.schedulePromptLockRetry(lock, this.transport, undefined); };
  }

  /** Reads the account's native control setting (one toggle per control type) before each native decision. */
  useNativeControlPolicy(read: () => Promise<NativeControlPolicy>): void {
    this.prompts.nativeControlPolicy = read;
    this.nativeControlsReader = read;
  }

  usePrivateContinuationAccess(check: NonNullable<FlowEngine['privateContinuationAccess']>): void {
    this.privateContinuationAccess = check;
  }

  register(definition: FlowDefinition): void {
    const owner = pluginFlowOwner.getStore() ?? this.resolvedOwners.get(definition);
    const previous = this.flowTypeOwners.get(definition.flowType);
    if (previous && owner !== previous && this.definitions.get(definition.flowType) !== definition)
      throw new Error('A flow type is already registered by another owner.');
    if (owner) this.flowTypeOwners.set(definition.flowType, owner);
    this.definitions.set(definition.flowType, definition);
    for (const step of Object.values(definition.steps)) {
      if (usesManagedPrompt(step)) {
        const purpose = flowStepPromptPurpose(definition.flowType, step.id);
        this.registeredFlowStepPurposes.add(purpose);
        this.registeredFlowStepPurposeOwners.set(purpose, definition.flowType);
      }
    }
    if (!this.recoveredPromptFlowTypes.has(definition.flowType)) {
      this.recoveredPromptFlowTypes.add(definition.flowType);
      this.scheduleRegisteredFlowRecovery(definition.flowType, true);
    }
  }

  registerDefinitionResolver(registration: FlowDefinitionResolverRegistration): void {
    const ownerId = requireExactDefinitionResolverField('ownerId', registration.ownerId);
    const flowTypePrefix = requireExactDefinitionResolverField(
      'flowTypePrefix',
      registration.flowTypePrefix
    );
    const overlap = this.definitionResolvers.find((existing) => (
      flowTypePrefix.startsWith(existing.flowTypePrefix)
      || existing.flowTypePrefix.startsWith(flowTypePrefix)
    ));
    if (overlap) {
      throw new Error(
        `Flow definition resolver prefix "${flowTypePrefix}" owned by "${ownerId}" overlaps `
        + `prefix "${overlap.flowTypePrefix}" owned by "${overlap.ownerId}".`
      );
    }
    const plugin = pluginFlowOwner.getStore();
    this.definitionResolvers.push({
      ownerId,
      flowTypePrefix,
      resolve: plugin ? async session => {
        if (session.ownerPluginId && session.ownerPluginId !== plugin) throw new Error('Unexpected flow resolver owner.');
        const definition = await pluginFlowOwner.run(plugin, () => registration.resolve(session));
        if (definition) this.resolvedOwners.set(definition, plugin);
        return definition;
      } : registration.resolve
    });
    this.scheduleActiveDefinitionRecovery(true);
  }

  async ensureDefinitionForSession(flowSessionId: string): Promise<FlowDefinition | undefined> {
    const normalizedSessionId = flowSessionId.trim();
    if (!normalizedSessionId) {
      throw new Error('A flow session id is required to resolve its definition.');
    }
    const session = await this.db.flowSession.findUnique({
      where: { id: normalizedSessionId }
    });
    if (!session || session.runtimeBindingId !== this.runtimeBindingId) {
      return undefined;
    }
    return this.resolveDefinitionForSnapshot(flowSessionSnapshot(session));
  }

  /**
   * Delivers the current step prompt for one exact active session and returns
   * only after its durable delivery marker has been re-read as delivered.
   */
  async ensureSessionStepPromptDelivered(flowSessionId: string): Promise<boolean> {
    const normalizedSessionId = flowSessionId.trim();
    if (!normalizedSessionId) {
      throw new Error('A flow session id is required to ensure prompt delivery.');
    }

    for (let acknowledgementAttempt = 0; acknowledgementAttempt < 2; acknowledgementAttempt += 1) {
      const session = await this.db.flowSession.findUnique({
        where: { id: normalizedSessionId }
      });
      if (
        !session
        || session.runtimeBindingId !== this.runtimeBindingId
        || session.status !== FlowSessionStatus.ACTIVE
        || session.expiresAt <= new Date()
      ) {
        return false;
      }
      const state = parseFlowState(session.stateJson);
      const delivery = currentStepPromptDelivery(state);
      if (!delivery) {
        return false;
      }
      if (delivery.status === 'delivered') {
        return true;
      }
      if (delivery.status === 'preparing' || delivery.status === 'preparation-failed') {
        return false;
      }

      try {
        if (this.privateContinuationAccess && !await this.privateContinuationAccess(session.id, session.chatId, session.identityId)) return false;
        const rawDefinition = await this.resolveDefinitionForSnapshot(flowSessionSnapshot(session));
        const rawStep = rawDefinition?.steps[state.currentStepId];
        if (!rawDefinition || !rawStep) {
          return false;
        }
        const definition = await this.definitionForSession(session, rawDefinition);
        const step = flowStepForState(rawStep, state);
        await this.scheduleSessionExpiry(session.id, session.expiresAt);
        await this.replaceMenuOptions(session.id, step, state, definition.t);
        await this.deliverStepPrompt(session, definition, step, state, this.transport, true);
      } catch {
        return false;
      }
    }

    return this.sessionStepPromptIsDelivered(normalizedSessionId);
  }

  /**
   * Confirms the durable delivery evidence for a session's first prompt.
   * Delivered evidence remains authoritative after the flow advances or
   * becomes inactive; only an active session still on that exact prompt may
   * recover pending delivery.
   */
  async ensureInitialPromptDelivered(flowSessionId: string): Promise<boolean> {
    const normalizedSessionId = flowSessionId.trim();
    if (!normalizedSessionId) {
      throw new Error('A flow session id is required to ensure initial prompt delivery.');
    }

    for (let acknowledgementAttempt = 0; acknowledgementAttempt < 2; acknowledgementAttempt += 1) {
      const session = await this.db.flowSession.findUnique({
        where: { id: normalizedSessionId }
      });
      if (!session || session.runtimeBindingId !== this.runtimeBindingId) {
        return false;
      }
      const state = parseFlowState(session.stateJson);
      const initialDelivery = state.initialPromptDelivery;
      if (initialDelivery?.status === 'delivered') {
        return true;
      }
      if (
        !initialDelivery
        || session.status !== FlowSessionStatus.ACTIVE
        || session.expiresAt <= new Date()
      ) {
        return false;
      }
      const currentDelivery = currentStepPromptDelivery(state);
      if (
        !currentDelivery
        || currentDelivery.deliveryKey !== initialDelivery.deliveryKey
        || currentDelivery.stepId !== initialDelivery.stepId
      ) {
        return false;
      }

      if (currentDelivery.status === 'delivered') {
        const acknowledgedState = withInitialPromptDeliveryStatus(state, 'delivered');
        if (
          await this.compareAndSetFlowState(session.id, state, acknowledgedState)
          || await this.initialPromptIsDelivered(normalizedSessionId)
        ) {
          return true;
        }
        continue;
      }
      if (
        currentDelivery.status === 'preparing'
        || currentDelivery.status === 'preparation-failed'
      ) {
        return false;
      }

      await this.ensureSessionStepPromptDelivered(normalizedSessionId);
    }

    return this.initialPromptIsDelivered(normalizedSessionId);
  }

  /**
   * Opens the recovery delivery gate after the runtime transport reports
   * readiness. Definitions and handlers may be registered earlier; their
   * durable recovery work is coalesced until this signal.
   */
  markTransportReady(): void {
    if (this.transportReady) {
      return;
    }
    this.transportReady = true;
    void this.completion.recover().catch(() => logger.warn('Unable to recover flow completion handoffs'));
    void this.prompts.recoverNativeReplies(this.transport).catch(error => logger.warn({ error }, 'Unable to recover native flow replies'));
    this.transportReadyResolver?.();
    this.transportReadyResolver = undefined;
    this.scheduleActiveDefinitionRecovery(true);
    for (const flowType of this.definitions.keys()) {
      this.scheduleRegisteredFlowRecovery(flowType, true);
    }
    for (const [purpose, registrations] of this.promptHandlers) {
      if (
        !this.registeredFlowStepPurposes.has(purpose)
        && registrations.some((registration) => registration.options.recoverLocked)
      ) {
        queueMicrotask(() => {
          void this.recoverPromptPurpose(purpose);
        });
      }
    }
  }

  whenTransportReady(): Promise<void> {
    return this.transportReadyPromise;
  }

  /**
   * Replays durable prompt intents left by a process exit. Text prompts carry
   * `promptDelivery.deliveryKey` through the transport idempotency boundary;
   * FlowPromptManager derives stable keys for each text chunk and poll.
   */
  async recoverActiveStepPrompts(
    input: FlowStepPromptRecoveryInput = {}
  ): Promise<FlowStepPromptRecoveryResult> {
    if (!this.transportReady) {
      return emptyFlowStepPromptRecoveryResult();
    }
    const recoveryKey = input.flowType?.trim() || '*';
    const existing = this.activeStepPromptRecoveries.get(recoveryKey);
    if (existing) {
      return existing;
    }
    const recovery = this.recoverActiveStepPromptsOnce(input).finally(() => {
      if (this.activeStepPromptRecoveries.get(recoveryKey) === recovery) {
        this.activeStepPromptRecoveries.delete(recoveryKey);
      }
    });
    this.activeStepPromptRecoveries.set(recoveryKey, recovery);
    return recovery;
  }

  private async recoverActiveStepPromptsOnce(
    input: FlowStepPromptRecoveryInput
  ): Promise<FlowStepPromptRecoveryResult> {
    const sessions = await this.db.flowSession.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        status: FlowSessionStatus.ACTIVE,
        ...(input.flowType ? { flowType: input.flowType } : {}),
        AND: [{
          OR: [
            { stateJson: { path: ['promptDelivery', 'status'], equals: 'preparing' } },
            { stateJson: { path: ['promptDelivery', 'status'], equals: 'preparation-failed' } },
            { stateJson: { path: ['promptDelivery', 'status'], equals: 'pending' } },
            { stateJson: { path: ['promptDelivery', 'status'], equals: 'dispatching' } }
          ]
        }]
      },
      orderBy: { updatedAt: 'asc' },
      take: normalizePromptRecoveryLimit(input.limit)
    });
    const result: FlowStepPromptRecoveryResult = {
      discovered: sessions.length,
      recovered: 0,
      preparationCancelled: 0,
      alreadyDelivered: 0,
      skipped: 0,
      failed: 0
    };

    for (const session of sessions) {
      const state = parseFlowState(session.stateJson);
      const delivery = currentStepPromptDelivery(state);
      if (
        !delivery
        || delivery.status === 'delivered'
        || this.startingPromptFlowTypes.has(session.flowType)
        || this.preparingPromptSessions.has(session.id)
        || this.dispatchingPromptSessions.has(session.id)
      ) {
        result.skipped += 1;
        continue;
      }
      let rawDefinition: FlowDefinition | undefined;
      try {
        rawDefinition = await this.resolveDefinitionForSnapshot(flowSessionSnapshot(session));
      } catch {
        result.failed += 1;
        continue;
      }
      if (
        rawDefinition
        && (delivery.status === 'preparing' || delivery.status === 'preparation-failed')
      ) {
        try {
          const definition = await this.definitionForSession(session, rawDefinition);
          if (await this.cancelUnpreparedSession(session, definition, state, input.transport ?? this.transport)) {
            result.preparationCancelled += 1;
          } else {
            result.skipped += 1;
          }
        } catch {
          result.failed += 1;
        }
        continue;
      }
      if (session.expiresAt <= new Date()) {
        result.skipped += 1;
        continue;
      }
      const rawStep = rawDefinition?.steps[state.currentStepId];
      if (!rawDefinition || !rawStep) {
        result.skipped += 1;
        continue;
      }

      try {
        const definition = await this.definitionForSession(session, rawDefinition);
        const step = flowStepForState(rawStep, state);
        await this.scheduleSessionExpiry(session.id, session.expiresAt);
        await this.replaceMenuOptions(session.id, step, state, definition.t);
        const deliveryResult = await this.deliverStepPrompt(
          session,
          definition,
          step,
          state,
          input.transport ?? this.transport,
          true
        );
        if (deliveryResult.status === 'already-delivered') {
          result.alreadyDelivered += 1;
        } else if (deliveryResult.status === 'delivered') {
          result.recovered += 1;
        } else {
          result.skipped += 1;
        }
      } catch (error) {
        // Retried with backoff; the reason is the only trace of why a person never got the question.
        logger.warn({ error, flowSessionId: session.id, stepId: state.currentStepId }, 'Could not deliver a flow question; it is retried');
        result.failed += 1;
      }
    }
    return result;
  }

  registerPromptHandler(
    purpose: string,
    handler: FlowPromptLockHandler,
    options: FlowPromptLockHandlerOptions = {}
  ): void {
    const normalizedPurpose = purpose.trim();
    if (!normalizedPurpose) {
      throw new Error('FlowPrompt lock handler purpose is required.');
    }

    const existing = this.promptHandlers.get(normalizedPurpose) ?? [];
    if (
      existing.some((registration) => (
        registration.options.recoverLocked === true
      ) !== (options.recoverLocked === true))
    ) {
      throw new Error(`FlowPrompt lock handler purpose "${normalizedPurpose}" cannot mix recovery modes.`);
    }

    this.promptHandlers.set(normalizedPurpose, [
      ...existing,
      { handler, options }
    ]);
    const owningFlowType = this.registeredFlowStepPurposeOwners.get(normalizedPurpose);
    if (this.transportReady && owningFlowType) {
      this.scheduleRegisteredFlowRecovery(owningFlowType, true);
    }
    if (
      this.transportReady
      && options.recoverLocked
      && !this.registeredFlowStepPurposes.has(normalizedPurpose)
    ) {
      queueMicrotask(() => {
        void this.recoverPromptPurpose(normalizedPurpose);
      });
    }
  }

  async recoverLockedPromptLocks(input: {
    purpose: string;
    subjectType?: string | undefined;
    limit?: number | undefined;
    transport?: TransportAdapter | undefined;
  }): Promise<FlowPromptLockRecoveryResult> {
    if (!this.transportReady) {
      return { discovered: 0, handled: 0, failed: 0 };
    }
    const locks = await this.listLockedPromptLocks(input);
    let handled = 0;
    let failed = 0;
    for (const lock of locks) {
      try {
        if (await this.dispatchPromptLockForRecovery(lock, input.transport ?? this.transport)) {
          handled += 1;
        }
      } catch {
        failed += 1;
      }
    }
    return { discovered: locks.length, handled, failed };
  }

  private async recoverBackPromptLocks(input: {
    purpose: string;
    limit: number;
    transport?: TransportAdapter | undefined;
  }): Promise<BackPromptLockRecoveryResult> {
    if (!this.transportReady) {
      return { discovered: 0, handled: 0, skipped: 0, failed: 0 };
    }
    const rows = await this.db.flowPrompt.findMany({
      where: {
        purpose: input.purpose,
        status: FlowPromptStatus.LOCKED,
        subjectType: runtimeBoundPromptSubjectType({
          runtimeBindingId: this.runtimeBindingId,
          subjectType: 'FlowSession'
        }),
        lockedOptionIdsJson: {
          equals: [FLOW_PROMPT_BACK_OPTION_ID] as Prisma.InputJsonValue
        }
      },
      orderBy: { lockedAt: 'asc' },
      take: input.limit,
      select: {
        id: true,
        purpose: true,
        flowSessionId: true,
        stepId: true,
        subjectType: true,
        subjectId: true,
        deliveryKey: true,
        lockedOptionIdsJson: true,
        lockedByIdentityId: true
      }
    });
    let handled = 0;
    let skipped = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        const lock = await this.getLockedPromptLock(row.id);
        if (!lock || lock.selectedOptions.length !== 1 || !isBackControlOption(lock.selectedOptions[0]!)) {
          if (await this.terminalizeBackRecoveryCandidate(row)) {
            skipped += 1;
          } else {
            failed += 1;
          }
          continue;
        }
        if (await this.dispatchPromptLockForRecovery(lock, input.transport ?? this.transport)) {
          handled += 1;
          continue;
        }
        if (
          await this.backRecoveryCandidateIsPermanentlyStale(row, lock)
          && await this.terminalizeBackRecoveryCandidate(row)
        ) {
          skipped += 1;
        } else {
          failed += 1;
        }
      } catch {
        failed += 1;
      }
    }
    return { discovered: rows.length, handled, skipped, failed };
  }

  private async backRecoveryCandidateIsPermanentlyStale(
    candidate: BackPromptRecoveryCandidate,
    lock: FlowPromptLock
  ): Promise<boolean> {
    if (
      !candidate.flowSessionId
      || !candidate.stepId
      || !candidate.deliveryKey
      || lock.flowSessionId !== candidate.flowSessionId
      || lock.stepId !== candidate.stepId
      || lock.purpose !== candidate.purpose
      || lock.subjectType !== candidate.subjectType
      || lock.subjectId !== candidate.subjectId
    ) {
      return true;
    }
    const session = await this.db.flowSession.findUnique({
      where: { id: candidate.flowSessionId }
    });
    if (
      !session
      || session.runtimeBindingId !== this.runtimeBindingId
      || session.status !== FlowSessionStatus.ACTIVE
      || session.identityId !== lock.voterIdentityId
      || session.identityId !== candidate.lockedByIdentityId
      || candidate.purpose !== flowStepPromptPurpose(session.flowType, candidate.stepId)
    ) {
      return true;
    }
    const state = parseFlowState(session.stateJson);
    const delivery = currentStepPromptDelivery(state);
    if (
      state.currentStepId !== candidate.stepId
      || delivery?.deliveryKey !== candidate.deliveryKey
      || !canNavigateBack(state)
    ) {
      return true;
    }
    const definition = this.definitions.get(session.flowType);
    if (!definition) {
      return false;
    }
    const currentStep = definition.steps[candidate.stepId];
    const checkpoint = state.navigationStack?.at(-1);
    return !currentStep
      || !checkpoint
      || !definition.steps[checkpoint.stepId];
  }

  private async terminalizeBackRecoveryCandidate(
    candidate: BackPromptRecoveryCandidate
  ): Promise<boolean> {
    const terminalized = await this.db.flowPrompt.updateMany({
      where: {
        id: candidate.id,
        purpose: candidate.purpose,
        flowSessionId: candidate.flowSessionId,
        stepId: candidate.stepId,
        subjectType: candidate.subjectType,
        subjectId: candidate.subjectId,
        deliveryKey: candidate.deliveryKey,
        lockedOptionIdsJson: {
          equals: [FLOW_PROMPT_BACK_OPTION_ID] as Prisma.InputJsonValue
        },
        lockedByIdentityId: candidate.lockedByIdentityId,
        status: FlowPromptStatus.LOCKED
      },
      data: { status: FlowPromptStatus.CANCELLED }
    });
    if (terminalized.count === 1) {
      return true;
    }
    const current = await this.db.flowPrompt.findUnique({
      where: { id: candidate.id },
      select: { status: true }
    });
    return !current || current.status !== FlowPromptStatus.LOCKED;
  }

  private readonly assistantCommandPreparations = new Map<string, (input: { body: string; context: AssistantToolContext; answers?: Record<string, string> | undefined }) => Promise<unknown>>();
  private readonly assistantCommandVerifiers = new Map<string, (owner: AssistantFlowOwner, sessions: { id: string; flowType: string; status: string }[]) => Promise<WorkflowActionResult | undefined>>();

  registerAssistantCommandVerification(route: string, verify: (owner: AssistantFlowOwner, sessions: { id: string; flowType: string; status: string }[]) => Promise<WorkflowActionResult | undefined>): void {
    this.assistantCommandVerifiers.set(route, verify);
  }

  async verifyAssistantCommand(body: string, owner: AssistantFlowOwner, sessions: { id: string; flowType: string; status: string }[]): Promise<WorkflowActionResult | undefined> {
    await this.assertAssistantWorkflow(owner);
    const parsed = parseCommand(body);
    if (!parsed) return undefined;
    return (this.assistantCommandVerifiers.get(`${parsed.namespace}.${parsed.subcommand ?? '*'}`)
      ?? this.assistantCommandVerifiers.get(`${parsed.namespace}.*`))?.(owner, sessions);
  }

  registerAssistantCommandPreparation(route: string, prepare: (input: { body: string; context: AssistantToolContext; answers?: Record<string, string> | undefined }) => Promise<unknown>): void {
    this.assistantCommandPreparations.set(route, prepare);
  }

  async prepareAssistantCommand(input: { body: string; context: AssistantToolContext; answers?: Record<string, string> | undefined }): Promise<unknown> {
    const parsed = parseCommand(input.body);
    if (!parsed) throw new Error('Invalid command');
    const prepare = this.assistantCommandPreparations.get(`${parsed.namespace}.${parsed.subcommand ?? '*'}`);
    if (prepare) return prepare(input);
    return { body: input.body, fields: [], requiresDiscoveryAfterApproval: true,
      instruction: 'Describe the intended outcome completely in the proposal. If the command opens a menu with unspecified values, ask for those values and confirm an updated proposal before answering.' };
  }

  get workflowRuns(): PrismaWorkflowRunStore { return new PrismaWorkflowRunStore(this.db, this.runtimeBindingId); }
  get commandConversations(): CommandConversationService { return new CommandConversationService(this.db); }

  async sendConversationResult(conversation: CommandConversationContext, text: string, key: string, t: TranslateFn = this.fallbackT): Promise<void> {
    const chatId = conversationAudienceChat(conversation, conversation.policy.resultAudience);
    await this.commandConversations.beforePrivateDelivery(conversation, chatId, this.transport, t);
    await this.transport.sendText(chatId, text, { idempotencyKey: key, requiredRemoteChatId: chatId });
  }
  deliverCompletion(id: string) { return this.completion.deliver(id); }

  private eventAnnouncementsService?: EventAnnouncements | undefined;
  private nativeControlsReader?: (() => Promise<NativeControlPolicy>) | undefined;
  private get eventAnnouncements(): EventAnnouncements {
    this.eventAnnouncementsService ??= new EventAnnouncements({
      db: this.db,
      runtimeBindingId: this.runtimeBindingId,
      t: this.fallbackT,
      nativeControls: () => this.nativeControlsReader?.() ?? Promise.resolve(DEFAULT_NATIVE_CONTROL_POLICY),
      enqueueSync: async (eventId, reason) => {
        if (!this.queue) throw new Error('Event announcements need the job queue.');
        await enqueueJob(this.queue, 'eventAnnouncement.sync', { eventId }, { jobId: `event-announcement-${eventId}-${reason}` });
      }
    });
    return this.eventAnnouncementsService;
  }

  private async eventOwner(unitId: string): Promise<string> {
    const owner = pluginFlowOwner.getStore();
    if (!owner || !this.workflowActions || !await this.workflowActions.isOwnerEnabled(owner, unitId))
      throw new Error('Enabled flow owner required to announce events.');
    return owner;
  }

  async announceEvent(input: EventAnnouncementInput): Promise<EventAnnouncementStatus> {
    return this.eventAnnouncements.declare(await this.eventOwner(input.unitId), input);
  }

  async cancelEventAnnouncement(unitId: string, eventKey: string): Promise<EventAnnouncementStatus> {
    return this.eventAnnouncements.cancel(await this.eventOwner(unitId), unitId, eventKey);
  }

  syncEventAnnouncement(eventId: string, transport: TransportAdapter): Promise<void> {
    return this.eventAnnouncements.sync(eventId, transport);
  }

  /** Re-enqueue every announcement whose published state lags: the sweep runs this hourly and at startup. */
  async sweepEventAnnouncements(): Promise<number> {
    return this.eventAnnouncements.sweep();
  }

  async getNativeEventAttendance(unitId: string, eventKey: string) {
    const owner = pluginFlowOwner.getStore();
    if (!owner || !this.workflowActions || !await this.workflowActions.isOwnerEnabled(owner, unitId))
      throw new Error('Enabled flow owner required to read native attendance.');
    const rows = await this.db.flowNativeRsvp.findMany({ where: { event: { binding: this.runtimeBindingId, owner, unitId, eventKey },
      response: { not: 'none' } }, orderBy: { participantId: 'asc' } });
    return rows.map(row => ({ identityId: row.participantId, response: row.response, ...(row.guests !== null ? { guests: row.guests } : {}), updatedAt: row.occurredAt.toISOString() }));
  }
  get workflowRuntimeBindingId(): string { return this.runtimeBindingId; }
  workflowActions?: WorkflowActionCatalog | undefined;
  workflowExecutor?: WorkflowExecutor | undefined;
  assistantContinuationQueue?: BotJobQueue | undefined;
  /** Groups a private-chat assistant task may act in, for the run's scope and community. */
  assistantTargetGroups?: ((principal: WorkflowPrincipal) => Promise<AssistantTargetGroup[]>) | undefined;
  private readonly workflowRunHandlers = new Map<string, (run: WorkflowRunRecord, transport: TransportAdapter) => Promise<void>>();

  configureWorkflowActions(deps: WorkflowActionCatalogDeps): void {
    this.workflowActions = new WorkflowActionCatalog(deps);
    this.workflowExecutor = new WorkflowExecutor(this.workflowRuns, this.workflowActions);
  }

  registerWorkflowRunHandler(kind: string, handler: (run: WorkflowRunRecord, transport: TransportAdapter) => Promise<void>): void {
    if (this.workflowRunHandlers.has(kind)) throw new Error(`Duplicate workflow runner: ${kind}`);
    this.workflowRunHandlers.set(kind, handler);
  }

  async enqueueWorkflowRun(runId: string, delayMs = 0, options: { expectRevision?: number | undefined } = {}): Promise<void> {
    if (!this.queue) throw new Error('Workflow job queue is unavailable');
    const run = await this.workflowRuns.get(runId);
    const queue = run?.state.kind === 'assistant' ? this.assistantContinuationQueue ?? this.queue : this.queue;
    await enqueueJob(queue, 'workflow.reconcile', {
      runId, ...(options.expectRevision !== undefined ? { expectRevision: options.expectRevision } : {})
    }, {
      delay: delayMs,
      jobId: `workflow:${runId}:${run?.revision ?? 0}:${Math.floor((Date.now() + delayMs) / 30000)}${options.expectRevision !== undefined ? ':watch' : ''}`
    });
  }

  async reconcileWorkflowRun(runId: string, expectRevision?: number | undefined): Promise<void> {
    const run = await this.workflowRuns.get(runId);
    if (!run || !['preparing', 'awaiting_approval', 'ready', 'running', 'pending'].includes(run.status)) return;
    if (run.status === 'awaiting_approval' && Date.parse(run.state.approvalExpiresAt ?? '') <= Date.now()) return;
    // A watchdog only acts on a run that has not moved since it was scheduled:
    // any progress means the active pass has already queued what comes next.
    if (expectRevision !== undefined && run.revision !== expectRevision) return;
    if (expectRevision !== undefined && await this.workflowRunLeased(runId)) {
      await this.enqueueWorkflowRun(runId, 30000, { expectRevision: run.revision });
      return;
    }
    if (run.state.kind === 'actions') {
      if (!this.workflowExecutor) throw new Error('Workflow action executor is unavailable');
      await this.workflowExecutor.run(runId);
    } else {
      const handler = this.workflowRunHandlers.get(run.state.kind);
      if (!handler && this.assistantContinuationQueue) { await this.enqueueWorkflowRun(runId); return; }
      if (!handler) throw new Error('Workflow continuation runner is unavailable');
      await handler(run, this.transport);
    }
    const current = await this.workflowRuns.get(runId);
    if (current && ['preparing', 'ready', 'running', 'pending'].includes(current.status)) {
      await this.enqueueWorkflowRun(runId, 30000, { expectRevision: current.revision });
    }
  }

  private async workflowRunLeased(runId: string): Promise<boolean> {
    const row = await this.db.workflowRun.findFirst({
      where: { id: runId, runtimeBindingId: this.runtimeBindingId },
      select: { leaseToken: true, leaseExpiresAt: true }
    });
    return Boolean(row?.leaseToken && row.leaseExpiresAt && row.leaseExpiresAt > new Date());
  }

  async cancelAssistantWorkflow(runId: string, actorIdentityId: string): Promise<void> {
    await this.db.flowSession.updateMany({ where: { runtimeBindingId: this.runtimeBindingId, identityId: actorIdentityId,
      status: FlowSessionStatus.ACTIVE, stateJson: { path: ['data', ASSISTANT_FLOW_OWNER, 'runId'], equals: runId }
    }, data: { status: FlowSessionStatus.CANCELLED } });
    await this.db.flowPrompt.updateMany({ where: { deliveryRoute: 'assistant', status: { in: [FlowPromptStatus.OPEN, FlowPromptStatus.LOCKED] },
      deliveryPlanJson: { path: [ASSISTANT_FLOW_OWNER, 'runId'], equals: runId }
    }, data: { status: FlowPromptStatus.CANCELLED } });
  }

  async withAssistantWorkflow<T>(owner: AssistantFlowOwner, execute: () => Promise<T>): Promise<T> {
    await this.assertAssistantWorkflow(owner);
    return assistantFlowExecution.run(owner, execute);
  }

  private async assertAssistantWorkflow(input: AssistantFlowOwner): Promise<void> {
    const owner = assistantFlowOwnerSchema.parse(input);
    if (owner.runtimeBindingId !== this.runtimeBindingId) throw new Error('Workflow belongs to another runtime');
    const run = await this.db.workflowRun.findFirst({ where: { id: owner.runId, runtimeBindingId: this.runtimeBindingId } });
    const state = run?.stateJson as Record<string, unknown> | undefined;
    const principal = state?.principal as Record<string, unknown> | undefined;
    if (!run || !['ready', 'running', 'pending'].includes(run.status)
      || !state?.approvedDigest || state.approvedDigest !== state.proposalDigest
      || principal?.actorIdentityId !== owner.actorIdentityId || principal.unitId !== owner.unitId) {
      throw new Error('Workflow is not currently approved for this requester and scope');
    }
  }

  async inspectAssistantWorkflow(owner: AssistantFlowOwner): Promise<{
    inputs: AssistantFlowInput[]; sessions: { id: string; flowType: string; status: string }[]; pendingHandlers: number;
  }> {
    await this.assertAssistantWorkflow(owner);
    const sessions = await this.db.flowSession.findMany({ where: {
      runtimeBindingId: this.runtimeBindingId, identityId: owner.actorIdentityId,
      stateJson: { path: ['data', ASSISTANT_FLOW_OWNER, 'runId'], equals: owner.runId }
    }, orderBy: { createdAt: 'asc' }, take: 100 });
    const owned = sessions.filter((session) => sameAssistantFlowOwner(assistantFlowOwner(parseFlowState(session.stateJson).data), owner));
    const inputs = await this.prompts.assistantInputs(owner);
    for (const session of owned) {
      if (session.status !== FlowSessionStatus.ACTIVE || session.expiresAt <= new Date()) continue;
      const raw = await this.resolveDefinitionForSnapshot(flowSessionSnapshot(session));
      if (!raw) throw new Error(`Flow definition unavailable: ${session.flowType}`);
      const definition = await this.definitionForSession(session, raw);
      const state = parseFlowState(session.stateJson);
      const rawStep = definition.steps[state.currentStepId];
      if (!rawStep) throw new Error('Unknown flow step');
      const step = flowStepForState(rawStep, state);
      if (step.kind === 'choice') continue;
      inputs.push({ id: session.id, type: 'session', purpose: session.flowType, stepId: step.id,
        kind: step.kind, question: state.formDraft ? formFieldPrompt(state.formDraft, definition.t) : step.promptForState?.(state) ?? step.prompt,
        ...(state.formDraft ? { fields: state.formDraft.fields } : {}),
        options: [], minSelections: 1, maxSelections: 1, revision: workflowDigest(state) });
    }
    const pendingHandlers = await this.db.flowPrompt.count({ where: { status: FlowPromptStatus.LOCKED, deliveryRoute: 'assistant',
      deliveryPlanJson: { path: [ASSISTANT_FLOW_OWNER, 'runId'], equals: owner.runId } } });
    return { inputs, sessions: owned.map(({ id, flowType, status }) => ({ id, flowType, status })), pendingHandlers };
  }

  async answerAssistantWorkflow(input: {
    owner: AssistantFlowOwner; id: string; type: 'prompt' | 'session'; revision: string;
    actor: MessageActor; optionIds?: string[] | undefined; text?: string | undefined;
  }): Promise<{ accepted: boolean; reply?: string | undefined }> {
    if (requireStableIdentityAddress(input.actor).identityId !== input.owner.actorIdentityId) throw new Error('Only the original requester can advance this workflow');
    return this.withAssistantWorkflow(input.owner, async () => {
      if (input.type === 'prompt') {
        const result = await this.prompts.answerForAssistant({ ...input, promptId: input.id, actorWid: input.actor.wid });
        if (result.handled && result.locked) return { accepted: await this.dispatchPromptLock(result.lock) };
        return { accepted: false, reply: result.handled ? result.reason : 'missing' };
      }
      const session = await this.db.flowSession.findUnique({ where: { id: input.id } });
      if (!session || session.runtimeBindingId !== this.runtimeBindingId || session.identityId !== input.owner.actorIdentityId
        || session.status !== FlowSessionStatus.ACTIVE || session.expiresAt <= new Date()) throw new Error('Flow is unavailable');
      const state = parseFlowState(session.stateJson);
      if (!sameAssistantFlowOwner(assistantFlowOwner(state.data), input.owner)) throw new Error('Flow is outside this workflow');
      if (workflowDigest(state) !== input.revision) throw new Error('Flow changed; inspect it again');
      const raw = await this.resolveDefinitionForSnapshot(flowSessionSnapshot(session));
      if (!raw) throw new Error('Flow definition unavailable');
      const definition = await this.definitionForSession(session, raw);
      const step = definition.steps[state.currentStepId];
      if (!step || !['text', 'confirmation', 'form'].includes(step.kind) || input.text === undefined) throw new Error('This step needs a supported human input');
      const resolution = await resolveFlowStepInputForEngine(definition, state, input.text);
      await this.applyFlowResolution(session, definition, state, resolution);
      return { accepted: resolution.status !== 'error', ...('reply' in resolution ? { reply: resolution.reply } : {}) };
    });
  }

  async promptChoice(input: HostFlowPromptInput, transport: TransportAdapter = this.transport): Promise<FlowPromptPromptResult> {
    let owner = assistantFlowExecution.getStore();
    let authoredPrompt = Boolean(input.authoredPrompt || pluginFlowOwner.getStore());
    if (!owner && input.flowSessionId) {
      const session = await this.getSessionSnapshot(input.flowSessionId);
      owner = session ? assistantFlowOwner(session.state.data) : undefined;
      authoredPrompt ||= Boolean(session?.ownerPluginId);
    }
    if (authoredPrompt) {
      input = { ...input, authoredPrompt: true, announceLock: input.announceLock ?? false,
        expirationNoticeText: input.expirationNoticeText ?? false };
    }
    if (owner) {
      await this.assertAssistantWorkflow(owner);
      return this.prompts.promptForAssistant(input, owner);
    }
    const result = await this.prompts.prompt(input, transport);
    const tracked = liveInput.getStore();
    if (tracked?.route === 'command' && !input.flowSessionId && input.interactionRole !== 'result'
      && result.deliveryCompletedNow && commandConversationExecution.getStore()) tracked.promptId = result.flowPromptId;
    return result;
  }

  async recoverAssistantProposalPrompt(purpose: string, runId: string, digest: string): Promise<string[] | undefined> {
    const candidates = await this.db.flowPrompt.findMany({ where: {
      purpose, subjectType: 'AssistantTask', subjectId: runId,
      status: { in: [FlowPromptStatus.PENDING_DELIVERY, FlowPromptStatus.OPEN, FlowPromptStatus.LOCKED] }
    }, orderBy: { createdAt: 'desc' }, take: 10, include: { messages: true } });
    const prompt = candidates.find((candidate) => Array.isArray(candidate.optionsJson)
      && candidate.optionsJson.some((option) => typeof option === 'object' && option !== null
        && 'id' in option && option.id === `confirm:${digest}`));
    if (!prompt) return undefined;
    if (prompt.status === FlowPromptStatus.PENDING_DELIVERY) await this.reconcilePrompt(prompt.id);
    const current = await this.db.flowPrompt.findUnique({ where: { id: prompt.id }, include: { messages: true } });
    if (!current || (current.status !== FlowPromptStatus.OPEN && current.status !== FlowPromptStatus.LOCKED) || !current.messages.length) {
      throw new Error('Saved assistant proposal prompt is not delivered yet');
    }
    return current.messages.map((message) => message.pollWaMsgId);
  }

  /** All delivered parts of a proposal prompt identify the same assistant task. */
  async resolveAssistantProposalReply(input: {
    quotedMessageId: string;
    chatId: string;
    actorIdentityId: string;
    unitId: string;
    purpose: string;
  }): Promise<WorkflowRunRecord | undefined> {
    const message = await this.db.flowPromptMessage.findUnique({
      where: { pollWaMsgId: input.quotedMessageId },
      include: { flowPrompt: true }
    });
    if (!message || message.chatId !== input.chatId) return undefined;
    const prompt = message.flowPrompt;
    if (prompt.purpose !== input.purpose || prompt.subjectType !== 'AssistantTask' || !prompt.subjectId
      || (prompt.status !== FlowPromptStatus.OPEN && prompt.status !== FlowPromptStatus.PENDING_DELIVERY)
      || (prompt.expiresAt && prompt.expiresAt <= new Date())) return undefined;
    if (!Array.isArray(prompt.eligibleVoterIdentityIdsJson)
      || !prompt.eligibleVoterIdentityIdsJson.includes(input.actorIdentityId)) return undefined;
    const run = await this.workflowRuns.get(prompt.subjectId);
    if (!run || run.status !== 'awaiting_approval' || run.state.kind !== 'assistant'
      || run.state.principal.runtimeBindingId !== this.runtimeBindingId
      || run.state.principal.unitId !== input.unitId
      || run.state.principal.actorIdentityId !== input.actorIdentityId
      || run.state.principal.chatId !== input.chatId
      || !run.state.proposalDigest
      || !(Date.parse(run.state.approvalExpiresAt ?? '') > Date.now())
      || !Array.isArray(prompt.optionsJson)
      || !prompt.optionsJson.some((option) => typeof option === 'object' && option !== null
        && 'id' in option && option.id === `confirm:${run.state.proposalDigest}`)) return undefined;
    return run;
  }

  expirePromptIfDue(
    flowPromptId: string,
    transport: TransportAdapter = this.transport,
    now = new Date()
  ): Promise<FlowPromptExpirationResult> {
    return this.prompts.expireIfDue(flowPromptId, transport, now);
  }

  lockPromptBySubject(input: {
    purpose: string;
    subjectId: string;
    voterWid: string;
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

  /** Which native control types the account's operator allows; a core caller passing its own presentation checks it. */
  readNativeControlPolicy(): Promise<NativeControlPolicy> {
    return this.prompts.readNativeControlPolicy();
  }

  listActiveStandalonePrompts(input: { purpose: string; subjectType: string; identityId: string }): Promise<Array<{ id: string; subjectId: string | null }>> {
    return this.prompts.listActiveStandalonePrompts(input);
  }

  cancelStandalonePromptIds(input: { purpose: string; subjectType: string; ids: string[] }): Promise<number> {
    return this.prompts.cancelStandalonePromptIds(input);
  }

  /** Open menus outside any flow (help navigation, confirmations) that `/cancel` should close. */
  cancelOpenStandalonePrompts(input: { chatId: string; voterWid: string; fromMe?: boolean | undefined }): Promise<number> {
    return this.prompts.cancelOpenStandalonePrompts(input);
  }

  observeVote(
    vote: PollVoteUpdate,
    transport: TransportAdapter = this.transport,
    source = 'event'
  ): Promise<FlowPromptObservationResult> {
    return this.prompts.observeVote(vote, transport, source);
  }

  enableChoiceHelp(help: FlowChoiceHelp): void {
    this.prompts.choiceHelp = help;
  }

  observeNativeReply(message: NormalizedMessage, transport: TransportAdapter = this.transport) {
    return this.prompts.observeNativeReply(message, transport);
  }

  observeQuotedReply(input: {
    quotedMessageId: string;
    voterWid: string;
    body: string;
    incoming?: NormalizedMessage | undefined;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
    t?: TranslateFn | undefined;
    resolveT?: (() => Promise<TranslateFn | undefined>) | undefined;
  }): Promise<FlowPromptObservationResult> {
    return this.prompts.observeQuotedReply(input);
  }

  async observePlainReply(input: {
    chatId: string;
    voterWid: string;
    body: string;
    incoming?: NormalizedMessage | undefined;
    fromMe?: boolean | undefined;
    transport?: TransportAdapter | undefined;
    t?: TranslateFn | undefined;
    resolveT?: (() => Promise<TranslateFn | undefined>) | undefined;
    promptsCreatedBefore?: Date | undefined;
  }): Promise<FlowPromptObservationResult> {
    const commandPassthroughPurposes = [...this.promptHandlers].flatMap(([purpose, registrations]) =>
      registrations.some(registration => registration.options.commandsPassThrough) ? [purpose] : []);
    const observed = await this.prompts.observePlainReply({ ...input, commandPassthroughPurposes });
    if (observed.handled) return observed;
    const recoverablePurposes = [...this.promptHandlers].flatMap(([purpose, registrations]) =>
      registrations.length && registrations.every(registration => registration.options.recoverLocked)
        ? [purpose] : []);
    return this.prompts.observePendingPlainReply(input, recoverablePurposes);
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

  /**
   * Sends a prompt handler's short notice through the transport the handler received. Bundled plugins pass that
   * transport here instead of calling it, so sends stay with the host (tests/platform/plugins/official/registry.test.ts).
   */
  async sendWorkflowNotice(transport: TransportAdapter, chatId: string, text: string, idempotencyKey: string): Promise<void> {
    await transport.sendText(chatId, text, { idempotencyKey });
  }

  async acknowledgePromptLock(flowPromptId: string): Promise<boolean> {
    const acknowledged = await this.prompts.acknowledgePromptLock(flowPromptId);
    if (acknowledged) {
      this.clearPromptLockRetry(flowPromptId);
    }
    return acknowledged;
  }

  /**
   * Reads an immutable decision recorded for a recoverable prompt lock.
   *
   * Recoverable handlers use this before consulting mutable policy so a crash
   * after an external reply cannot make the same persisted lock choose a
   * different terminal outcome on retry.
   */
  async getPromptLockDecision(flowPromptId: string): Promise<unknown | undefined> {
    const prompt = await this.db.flowPrompt.findUnique({
      where: { id: flowPromptId },
      select: {
        status: true,
        flowSession: {
          select: { runtimeBindingId: true, stateJson: true }
        }
      }
    });
    if (
      prompt?.status !== FlowPromptStatus.LOCKED
      || !prompt.flowSession
      || prompt.flowSession.runtimeBindingId !== this.runtimeBindingId
    ) {
      return undefined;
    }
    return promptLockDecision(parseFlowState(prompt.flowSession.stateJson), flowPromptId);
  }

  /**
   * Atomically records the first JSON decision for a recoverable prompt lock
   * and returns the winning value. Concurrent callers may propose different
   * values, but every retry observes the first value persisted in FlowSession.
   */
  async recordPromptLockDecision(flowPromptId: string, decision: unknown): Promise<unknown> {
    const canonicalDecision = canonicalPromptLockDecision(decision);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const prompt = await this.db.flowPrompt.findUnique({
        where: { id: flowPromptId },
        select: {
          status: true,
          flowSession: {
            select: { id: true, runtimeBindingId: true, stateJson: true }
          }
        }
      });
      if (
        prompt?.status !== FlowPromptStatus.LOCKED
        || !prompt.flowSession
        || prompt.flowSession.runtimeBindingId !== this.runtimeBindingId
      ) {
        throw new Error(`FlowPrompt lock ${flowPromptId} is unavailable for a durable decision.`);
      }
      const state = parseFlowState(prompt.flowSession.stateJson);
      const existing = promptLockDecision(state, flowPromptId);
      if (existing !== undefined) {
        return existing;
      }
      const decisions = promptLockDecisionMap(state);
      const nextState: FlowState = {
        ...state,
        data: {
          ...state.data,
          [FLOW_PROMPT_LOCK_DECISIONS_KEY]: {
            ...decisions,
            [flowPromptId]: canonicalDecision
          }
        }
      };
      const updated = await this.db.flowSession.updateMany({
        where: {
          id: prompt.flowSession.id,
          runtimeBindingId: this.runtimeBindingId,
          stateJson: { equals: prompt.flowSession.stateJson as Prisma.InputJsonValue }
        },
        data: { stateJson: nextState as unknown as Prisma.InputJsonValue }
      });
      if (updated.count === 1) {
        return canonicalDecision;
      }
    }
    throw new Error(`FlowPrompt lock ${flowPromptId} decision could not be serialized.`);
  }

  /**
   * Removes request-scoped private data after a recoverable lock reaches its
   * durable terminal outcome. The prompt must remain locked and belong to
   * this runtime; completed FlowSessions are intentionally eligible because
   * recoverable handlers commonly finish the flow before their external work.
   *
   * The state update is compare-and-set so a concurrent writer is never
   * overwritten. Repeating an already successful redaction returns true.
   */
  async redactPromptLockSessionData(
    flowPromptId: string,
    dataKeys: readonly string[]
  ): Promise<boolean> {
    const normalizedPromptId = normalizePromptLockRedactionPromptId(flowPromptId);
    const normalizedDataKeys = normalizePromptLockRedactionDataKeys(dataKeys);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const prompt = await this.db.flowPrompt.findUnique({
        where: { id: normalizedPromptId },
        select: {
          status: true,
          flowSession: {
            select: { id: true, runtimeBindingId: true, stateJson: true }
          }
        }
      });
      if (
        prompt?.status !== FlowPromptStatus.LOCKED
        || !prompt.flowSession
        || prompt.flowSession.runtimeBindingId !== this.runtimeBindingId
      ) {
        return false;
      }
      const state = parseFlowState(prompt.flowSession.stateJson);
      const nextState = redactPromptLockStateData(
        state,
        normalizedPromptId,
        normalizedDataKeys
      );
      if (!nextState) {
        return true;
      }
      const updated = await this.db.flowSession.updateMany({
        where: {
          id: prompt.flowSession.id,
          runtimeBindingId: this.runtimeBindingId,
          stateJson: { equals: prompt.flowSession.stateJson as Prisma.InputJsonValue },
          prompts: {
            some: {
              id: normalizedPromptId,
              status: FlowPromptStatus.LOCKED
            }
          }
        },
        data: { stateJson: nextState as unknown as Prisma.InputJsonValue }
      });
      if (updated.count === 1) {
        return true;
      }
    }
    return false;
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
    return this.dispatchPromptLockInternal(lock, transport, false);
  }

  private async dispatchPromptLockForRecovery(
    lock: FlowPromptLock,
    transport: TransportAdapter
  ): Promise<boolean> {
    return this.dispatchPromptLockInternal(lock, transport, true);
  }

  private async dispatchPromptLockInternal(
    lock: FlowPromptLock,
    transport: TransportAdapter,
    recovering: boolean
  ): Promise<boolean> {
    if (lock.flowSessionId && this.privateContinuationAccess
      && !await this.privateContinuationAccess(lock.flowSessionId, undefined, lock.voterIdentityId)) return false;
    if (lock.commandConversationId && commandConversationExecution.getStore()?.id !== lock.commandConversationId) {
      const conversation = await new CommandConversationService(this.db).load(lock.commandConversationId, this.runtimeBindingId);
      if (!conversation || conversation.actorIdentityId !== lock.voterIdentityId) return false;
      return commandConversationExecution.run(conversation, () => this.dispatchPromptLockInternal(lock, transport, recovering));
    }
    const owner = lock.assistantWorkflow;
    if (owner) {
      const persistedPrompt = await this.db.flowPrompt.findUnique({ where: { id: lock.flowPromptId }, select: { deliveryPlanJson: true } });
      if (!sameAssistantFlowOwner(assistantFlowOwner(persistedPrompt?.deliveryPlanJson), owner)) return false;
      try { await this.assertAssistantWorkflow(owner); } catch { return false; }
      if (lock.voterIdentityId !== owner.actorIdentityId) return false;
      if (!sameAssistantFlowOwner(assistantFlowExecution.getStore(), owner)) {
        return assistantFlowExecution.run(owner, () => this.dispatchPromptLockInternal(lock, transport, recovering));
      }
    }
    if (!promptSubjectBelongsToRuntime(lock.subjectType, this.runtimeBindingId)) {
      return false;
    }
    if (await this.acknowledgeRejectedNavigationLock(lock)) return true;
    if (lock.selectedOptions.some(hasBackControlMarker)) {
      return lock.selectedOptions.length === 1 && isBackControlOption(lock.selectedOptions[0]!)
        ? this.applyBackPromptLock(lock, transport)
        : false;
    }
    let registrations = this.promptHandlers.get(lock.purpose) ?? [];
    if (
      recovering
      && registrations.length > 0
      && registrations.some((registration) => !registration.options.recoverLocked)
    ) {
      return false;
    }
    const recoveryFlowType = this.registeredFlowStepPurposeOwners.get(lock.purpose);
    const owningFlowType = await this.flowPromptLockOwnerFlowType(lock);
    const deliveryBarrier = owningFlowType
      ? await this.ensureRegisteredFlowPromptLockDelivery(lock, owningFlowType)
      : undefined;
    if (deliveryBarrier === 'blocked') {
      return false;
    }
    if (
      owningFlowType
      && lock.flowSessionId
      && !await this.ensureDefinitionForSession(lock.flowSessionId)
    ) {
      return false;
    }

    registrations = this.promptHandlers.get(lock.purpose) ?? [];
    if (
      recovering
      && registrations.length > 0
      && registrations.some((registration) => !registration.options.recoverLocked)
    ) {
      return false;
    }

    let handled = deliveryBarrier === 'consumed'
      ? true
      : await this.advanceFlowFromPromptLock(lock, transport);
    if (await this.acknowledgeRejectedNavigationLock(lock)) return true;
    let handledByRegistration = false;

    if (
      owningFlowType
      && !await this.registeredFlowPromptLockWasConsumed(lock, owningFlowType)
    ) {
      return false;
    }

    registrations = this.promptHandlers.get(lock.purpose) ?? [];
    if (
      recovering
      && registrations.some((registration) => !registration.options.recoverLocked)
    ) {
      return false;
    }

    for (const registration of registrations) {
      try {
        const result = await registration.handler(lock, transport);
        if (result !== false) {
          handled = true;
          handledByRegistration = true;
        }
      } catch (error) {
        if (registration.options.recoverLocked) {
          if (recoveryFlowType) {
            this.scheduleRegisteredFlowRecovery(recoveryFlowType, false);
          } else {
            this.schedulePromptLockRetry(lock, transport, registration.options.retryDelaysMs);
          }
        }
        throw error;
      }
    }

    const recoveryRegistration = registrations.find((registration) => registration.options.recoverLocked);
    if (
      !recoveryRegistration
      && lock.flowSessionId
      && lock.stepId
      && (
        handledByRegistration
        || (registrations.length === 0 && (handled || await this.flowStepPromptLockWasConsumed(lock)))
      )
    ) {
      await this.acknowledgePromptLock(lock.flowPromptId);
      handled = true;
    }

    if (recoveryRegistration) {
      const persisted = await this.getLockedPromptLock(lock.flowPromptId).catch(() => lock);
      if (persisted) {
        if (recoveryFlowType) {
          this.scheduleRegisteredFlowRecovery(recoveryFlowType, false);
        } else {
          this.schedulePromptLockRetry(
            persisted,
            transport,
            recoveryRegistration.options.retryDelaysMs
          );
        }
      } else {
        this.clearPromptLockRetry(lock.flowPromptId);
      }
    }

    if (
      this.registeredFlowStepPurposes.has(lock.purpose)
      && registrations.some((registration) => registration.options.recoverLocked)
      && await this.getLockedPromptLock(lock.flowPromptId).catch(() => lock)
    ) {
      return false;
    }

    return handled;
  }

  async startFlow(input: FlowStartInput): Promise<FlowStartResult> {
    assertContext(input.definition, input.message.context);
    // A declared interaction policy never moves a flow its plugin restricts to groups: the flow,
    // and every prompt it opens, stays outside the command conversation, as before.
    if (input.definition.context === 'group' && commandConversationExecution.getStore()) {
      return commandConversationExecution.exit(() => this.startFlow(input));
    }
    const actorAddress = await this.identityAddresses.resolveStableIdentity(input.message.senderWid);
    const conversation = commandConversationExecution.getStore();
    const policy = conversation?.policy ?? input.definition.interactionPolicy;
    if (input.definition.context !== 'group' && policy?.kind === 'guided' && policy.conversationAudience === 'requester') {
      return this.startFlowForIdentity({ ...input, actorIdentityId: actorAddress.identityId,
        externalIdempotencyKey: `command-flow:${conversation?.id ?? input.message.id}:${input.definition.flowType}`,
        origin: { chatId: input.message.chatId, context: input.message.context },
        invocationMessageId: input.message.id
      });
    }
    const requestedConversationChatId = input.conversationChatId ?? input.message.chatId;
    const conversationChatId = (input.conversationContext ?? input.message.context) === 'private'
      ? (await this.identityAddresses.resolve(requestedConversationChatId)).deliveryChatId
      : requestedConversationChatId;
    return this.startFlowSession({
      definition: input.definition,
      ...(input.startStepId ? { startStepId: input.startStepId } : {}),
      ...(input.initialPromptTranslator
        ? { initialPromptTranslator: input.initialPromptTranslator }
        : {}),
      ...(input.initialPromptPreface !== undefined
        ? { initialPromptPreface: input.initialPromptPreface, initialPromptPrefaceMentions: input.initialPromptPrefaceMentions }
        : {}),
      origin: {
        chatId: input.message.chatId,
        context: input.message.context
      },
      invocationMessageId: input.message.id,
      conversationChatId,
      conversationContext: input.conversationContext ?? input.message.context,
      identityId: actorAddress.identityId,
      ...(input.unitId ? { unitId: input.unitId } : {}),
      ...(input.preselectedUnitChoiceIds
        ? { preselectedUnitChoiceIds: input.preselectedUnitChoiceIds }
        : {}),
      ...(input.initialData ? { initialData: input.initialData } : {}),
      ...(input.initialHistory ? { initialHistory: input.initialHistory } : {}),
      ...(input.privateDeliveryFallback ? { privateDeliveryFallback: input.privateDeliveryFallback } : {}),
      ...(input.onSessionCreated ? { onSessionCreated: input.onSessionCreated } : {}),
      ...(input.onSessionStartFailed ? { onSessionStartFailed: input.onSessionStartFailed } : {})
    });
  }

  async inspectIdentityFlowStart(input: {
    actorIdentityId: string;
    externalIdempotencyKey?: string | undefined;
  }): Promise<FlowIdentityStartInspection> {
    const actorIdentityId = requireIdentityId(input.actorIdentityId);
    const externalIdempotencyKey = input.externalIdempotencyKey === undefined
      ? undefined
      : requireExternalFlowIdempotencyKey(input.externalIdempotencyKey);
    if (externalIdempotencyKey) {
      const duplicate = await this.findFlowByExternalIdempotencyKey(
        actorIdentityId,
        externalIdempotencyKey
      );
      if (duplicate) {
        return { kind: 'duplicate', session: flowSessionSnapshot(duplicate) };
      }
    }
    const active = await this.findActivePrivateFlow(actorIdentityId, { unexpiredOnly: true });
    return active
      ? { kind: 'conflict', session: flowSessionSnapshot(active) }
      : { kind: 'available' };
  }

  async startFlowForIdentity(input: FlowIdentityStartInput & FlowInvocation): Promise<FlowStartResult> {
    assertContext(input.definition, 'private');
    const actorIdentityId = requireIdentityId(input.actorIdentityId);
    const externalIdempotencyKey = requireExternalFlowIdempotencyKey(input.externalIdempotencyKey);
    this.register(input.definition);
    const inProgress = this.startingIdentityFlows.get(actorIdentityId);
    if (inProgress) {
      if (inProgress.externalIdempotencyKey !== externalIdempotencyKey) {
        throw new Error('A private flow is already being started for this identity.');
      }
      await inProgress.promise.catch(() => undefined);
      const duplicate = await this.findFlowByExternalIdempotencyKey(
        actorIdentityId,
        externalIdempotencyKey
      );
      if (duplicate) {
        return this.completedDuplicateFlow(duplicate.id, input.definition.flowType);
      }
      return this.startFlowForIdentity(input);
    }
    if (this.startingPrivateContinuations.has(actorIdentityId)) {
      throw new Error('A private flow is already being started for this identity.');
    }

    const promise = this.startIdentityFlow({
      ...input,
      actorIdentityId,
      externalIdempotencyKey
    });
    this.startingIdentityFlows.set(actorIdentityId, { externalIdempotencyKey, promise });
    try {
      return await promise;
    } finally {
      const current = this.startingIdentityFlows.get(actorIdentityId);
      if (current?.promise === promise) {
        this.startingIdentityFlows.delete(actorIdentityId);
      }
    }
  }

  private async startIdentityFlow(
    input: FlowIdentityStartInput & FlowInvocation & { actorIdentityId: string; externalIdempotencyKey: string }
  ): Promise<FlowStartResult> {
    const duplicate = await this.findFlowByExternalIdempotencyKey(
      input.actorIdentityId,
      input.externalIdempotencyKey
    );
    if (duplicate) {
      return this.completedDuplicateFlow(duplicate.id, input.definition.flowType);
    }

    const actorAddress = await this.identityAddresses.resolveStableIdentityById(input.actorIdentityId);
    if (actorAddress.identityId !== input.actorIdentityId) {
      throw new Error(`Authoritative identity resolution mismatch for ${input.actorIdentityId}.`);
    }
    const recipientWid = normalizePrivateFlowRecipient(actorAddress.deliveryChatId);
    const active = await this.findActivePrivateFlow(input.actorIdentityId);
    if (active?.expiresAt && active.expiresAt <= new Date()) {
      await this.expireSessionIfDue(active.id);
    }
    const currentActive = await this.findActivePrivateFlow(input.actorIdentityId, { unexpiredOnly: true });
    if (currentActive) {
      throw new ActivePrivateFlowConflictError(currentActive.id);
    }

    try {
      return await this.startFlowSession({
        definition: input.definition,
        ...(input.startStepId ? { startStepId: input.startStepId } : {}),
        ...(input.initialPromptTranslator
          ? { initialPromptTranslator: input.initialPromptTranslator }
          : {}),
        ...(input.initialPromptPreface !== undefined
          ? { initialPromptPreface: input.initialPromptPreface, initialPromptPrefaceMentions: input.initialPromptPrefaceMentions }
          : {}),
        origin: input.origin,
        ...(input.invocationMessageId ? { invocationMessageId: input.invocationMessageId } : {}),
        conversationChatId: recipientWid,
        conversationContext: 'private',
        identityId: input.actorIdentityId,
        externalIdempotencyKey: input.externalIdempotencyKey,
        ...(input.unitId ? { unitId: input.unitId } : {}),
        ...(input.preselectedUnitChoiceIds
          ? { preselectedUnitChoiceIds: input.preselectedUnitChoiceIds }
          : {}),
        ...(input.initialData ? { initialData: input.initialData } : {}),
        ...(input.initialHistory ? { initialHistory: input.initialHistory } : {}),
        ...(input.privateDeliveryFallback ? { privateDeliveryFallback: input.privateDeliveryFallback } : {}),
        ...(input.onSessionCreated ? { onSessionCreated: input.onSessionCreated } : {}),
        ...(input.onSessionStartFailed ? { onSessionStartFailed: input.onSessionStartFailed } : {})
      });
    } catch (error) {
      if (!isUniqueConstraintError(error)) {
        throw error;
      }
      const racedDuplicate = await this.findFlowByExternalIdempotencyKey(
        input.actorIdentityId,
        input.externalIdempotencyKey
      );
      if (racedDuplicate) {
        return this.completedDuplicateFlow(racedDuplicate.id, input.definition.flowType);
      }
      const racedActive = await this.findActivePrivateFlow(input.actorIdentityId, { unexpiredOnly: true });
      if (racedActive) {
        throw new ActivePrivateFlowConflictError(racedActive.id);
      }
      throw error;
    }
  }

  async startPrivateContinuation(input: FlowPrivateContinuationStartInput): Promise<FlowStartResult> {
    assertContext(input.definition, 'private');
    const requestedRecipientWid = normalizePrivateFlowRecipient(input.recipientWid);
    const recipientAddress = await this.identityAddresses.resolveStableIdentity(requestedRecipientWid);
    const recipientWid = recipientAddress.deliveryChatId;
    const startKey = recipientAddress.identityId;
    if (this.startingPrivateContinuations.has(startKey) || this.startingIdentityFlows.has(startKey)) {
      throw new Error('A private flow continuation is already being started for this recipient.');
    }
    this.startingPrivateContinuations.add(startKey);
    try {
      const existing = await this.db.flowSession.findMany({
        where: {
          runtimeBindingId: this.runtimeBindingId,
          status: FlowSessionStatus.ACTIVE,
          conversationContext: ChatContext.PRIVATE,
          expiresAt: { gt: new Date() },
          identityId: recipientAddress.identityId
        },
        orderBy: [
          { updatedAt: 'desc' },
          { id: 'desc' }
        ],
        take: 1
      });
      if (existing.length > 0) {
        throw new Error('An active private flow already exists for this recipient.');
      }
      return await this.startFlowSession({
        definition: input.definition,
        ...(input.startStepId ? { startStepId: input.startStepId } : {}),
        ...(input.initialPromptTranslator
          ? { initialPromptTranslator: input.initialPromptTranslator }
          : {}),
        ...(input.initialPromptPreface !== undefined
          ? { initialPromptPreface: input.initialPromptPreface, initialPromptPrefaceMentions: input.initialPromptPrefaceMentions }
          : {}),
        origin: {
          chatId: input.originMessage.chatId,
          context: input.originMessage.context
        },
        invocationMessageId: input.originMessage.id,
        conversationChatId: recipientWid,
        conversationContext: 'private',
        identityId: recipientAddress.identityId,
        ...(input.unitId ? { unitId: input.unitId } : {}),
        ...(input.preselectedUnitChoiceIds
          ? { preselectedUnitChoiceIds: input.preselectedUnitChoiceIds }
          : {}),
        ...(input.initialData ? { initialData: input.initialData } : {}),
        ...(input.initialHistory ? { initialHistory: input.initialHistory } : {}),
        ...(input.privateDeliveryFallback ? { privateDeliveryFallback: input.privateDeliveryFallback } : {}),
        ...(input.onSessionCreated ? { onSessionCreated: input.onSessionCreated } : {}),
        ...(input.onSessionStartFailed ? { onSessionStartFailed: input.onSessionStartFailed } : {})
      });
    } finally {
      this.startingPrivateContinuations.delete(startKey);
    }
  }

  private findFlowByExternalIdempotencyKey(
    actorIdentityId: string,
    externalIdempotencyKey: string
  ) {
    return this.db.flowSession.findFirst({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        identityId: actorIdentityId,
        externalIdempotencyKey
      },
      orderBy: [
        { createdAt: 'desc' },
        { id: 'desc' }
      ]
    });
  }

  private async completedDuplicateFlow(
    flowSessionId: string,
    expectedFlowType: string
  ): Promise<FlowStartResult> {
    const session = await this.db.flowSession.findUnique({
      where: { id: flowSessionId }
    });
    if (
      !session
      || session.runtimeBindingId !== this.runtimeBindingId
      || session.flowType !== expectedFlowType
    ) {
      throw new Error(
        `Flow session ${flowSessionId} does not match duplicate flow type ${expectedFlowType}.`
      );
    }
    if (!await this.ensureInitialPromptDelivered(flowSessionId)) {
      throw new Error(
        `Flow session ${flowSessionId} exists but its initial prompt delivery is not complete.`
      );
    }
    return { flowSessionId, deduplicated: true };
  }

  private async initialPromptIsDelivered(flowSessionId: string): Promise<boolean> {
    const session = await this.db.flowSession.findUnique({
      where: { id: flowSessionId }
    });
    if (!session || session.runtimeBindingId !== this.runtimeBindingId) {
      return false;
    }
    return parseFlowState(session.stateJson).initialPromptDelivery?.status === 'delivered';
  }

  private async sessionStepPromptIsDelivered(flowSessionId: string): Promise<boolean> {
    const session = await this.db.flowSession.findUnique({
      where: { id: flowSessionId }
    });
    if (
      !session
      || session.runtimeBindingId !== this.runtimeBindingId
      || session.status !== FlowSessionStatus.ACTIVE
    ) {
      return false;
    }
    return currentStepPromptDelivery(parseFlowState(session.stateJson))?.status === 'delivered';
  }

  private async sessionHasDurablePromptIntent(flowSessionId: string): Promise<boolean> {
    const session = await this.db.flowSession.findUnique({
      where: { id: flowSessionId }
    });
    if (!session || session.runtimeBindingId !== this.runtimeBindingId) {
      return false;
    }
    const status = currentStepPromptDelivery(parseFlowState(session.stateJson))?.status;
    return status === 'pending' || status === 'dispatching' || status === 'delivered';
  }

  private findActivePrivateFlow(
    actorIdentityId: string,
    options: { unexpiredOnly?: boolean | undefined } = {}
  ) {
    return this.db.flowSession.findFirst({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        status: FlowSessionStatus.ACTIVE,
        conversationContext: ChatContext.PRIVATE,
        identityId: actorIdentityId,
        ...(options.unexpiredOnly ? { expiresAt: { gt: new Date() } } : {})
      },
      orderBy: [
        { updatedAt: 'desc' },
        { id: 'desc' }
      ]
    });
  }

  private async startFlowSession(input: FlowSessionStartInput): Promise<FlowStartResult> {
    const owner = assistantFlowExecution.getStore();
    if (owner) {
      await this.assertAssistantWorkflow(owner);
      if (input.identityId !== owner.actorIdentityId || (input.unitId && input.unitId !== owner.unitId)) throw new Error('Assistant flow would change requester or scope');
    }
    const conversations = new CommandConversationService(this.db);
    let conversation = commandConversationExecution.getStore();
    if (!conversation && input.definition.interactionPolicy && input.definition.context !== 'group') {
      const address = await this.identityAddresses.resolveStableIdentityById(input.identityId);
      conversation = {
        id: commandConversationId(this.runtimeBindingId, input.externalIdempotencyKey ?? `flow:${randomUUID()}`),
        runtimeBindingId: this.runtimeBindingId,
        actorIdentityId: input.identityId,
        originChatId: input.origin.chatId,
        originContext: input.origin.context,
        // Only a flow someone invoked has a message in its origin chat; that message is what a move to PM announces.
        ...(input.invocationMessageId ? { originMessageId: input.invocationMessageId } : {}),
        targetGroupWid: input.origin.context === 'group' ? input.origin.chatId : undefined,
        requesterChatId: address.deliveryChatId,
        requesterMentionWid: address.mentionWid,
        policy: input.definition.interactionPolicy
      };
    }
    if (conversation) {
      if (conversation.actorIdentityId !== input.identityId) throw new Error('A command flow cannot change its requester.');
      await conversations.ensure(conversation);
      // Initial placement does not consume a clarification; delivery owns that budget.
      const privateStart = conversation.policy.conversationAudience === 'requester' && conversation.policy.kind !== 'brief';
      input = { ...input,
        origin: { chatId: conversation.originChatId, context: conversation.originContext },
        conversationChatId: privateStart ? conversation.requesterChatId : conversationAudienceChat(conversation,
          conversation.policy.conversationAudience === 'requester' ? 'invoking_chat' : conversation.policy.conversationAudience),
        privateDeliveryFallback: undefined
      };
      input.conversationContext = input.conversationChatId.endsWith('@g.us') ? 'group' : 'private';
    }
    this.register(input.definition);
    const requestedStartStepId = input.startStepId ?? input.definition.initialStepId;
    const baseState: FlowState = {
      currentStepId: requestedStartStepId,
      history: input.initialHistory ?? [],
      data: initializeFlowNavigationData(input.definition, { ...flowInitialData(input.initialData, input.privateDeliveryFallback),
        ...(conversation ? { __commandConversationId: conversation.id } : {}), ...(owner ? { [ASSISTANT_FLOW_OWNER]: owner } : {}) }),
      navigationStack: []
    };
    const initialScope = initialFlowUnitSelection({
      definition: input.definition,
      state: baseState,
      requestedStartStepId,
      ...(input.preselectedUnitChoiceIds
        ? { preselectedChoiceIds: input.preselectedUnitChoiceIds }
        : {})
    });
    const entryState = initialScope?.state ?? baseState;
    const first = resolveFlowMenuStep(input.definition, entryState);
    const entered = await enterFlowSteps(input.definition, { ...entryState, currentStepId: first });
    const startStepId = entered.currentStepId;
    const rawStep = input.definition.steps[startStepId];
    if (!rawStep) {
      throw new Error(`Flow ${input.definition.flowType} has no start step ${startStepId}`);
    }
    const initialPromptT = input.initialPromptTranslator ?? input.definition.t;
    const initialPromptPreface = nonBlankExactText(input.initialPromptPreface);
    if (
      initialPromptPreface
      && rawStep.kind !== 'choice'
      && normalizePrivateDeliveryFallback(input.privateDeliveryFallback)
    ) {
      throw new Error(
        'A non-choice initial prompt preface cannot use a private delivery fallback.'
      );
    }
    const state = withInitialPromptDelivery(withNewPromptDelivery(
      entered,
      input.onSessionCreated ? 'preparing' : 'pending',
      initialPromptPreface,
      input.initialPromptPrefaceMentions
    ));
    const step = flowStepForState(rawStep, state);
    const resolvedUnitId = initialScope?.unitId ?? input.unitId ?? owner?.unitId;
    const workflowOwner = assistantFlowOwner(state.data);
    if (workflowOwner && resolvedUnitId !== workflowOwner.unitId) throw new Error('Flow scope differs from the confirmed task');

    const ownerPluginId = pluginFlowOwner.getStore();
    if (!ownerPluginId && (input.definition.completionAction || input.definition.completionOutput || Object.values(input.definition.steps).some(s => s.introduction)))
      throw new Error('Flow effects must be declared by an installed plugin.');
    const data: Prisma.FlowSessionUncheckedCreateInput = {
      ...(ownerPluginId ? { ownerPluginId } : {}),
      ...(ownerPluginId && resolvedUnitId && input.definition.crewContinuation && input.conversationContext === 'private'
        && !workflowOwner && !input.definition.completionAction
        ? { continuationMinutes: Math.min(1440, Math.max(1, Math.floor(input.definition.crewContinuation.usefulResponseMinutes ?? 15))) } : {}),
      runtimeBindingId: this.runtimeBindingId,
      flowType: input.definition.flowType,
      ...(conversation ? { commandConversationId: conversation.id } : {}),
      chatId: input.conversationChatId,
      originChatId: input.origin.chatId,
      originContext: input.origin.context === 'private' ? 'PRIVATE' : 'GROUP',
      conversationChatId: input.conversationChatId,
      conversationContext: input.conversationContext === 'private' ? 'PRIVATE' : 'GROUP',
      identityId: input.identityId,
      stateJson: state as unknown as Prisma.InputJsonValue,
      expiresAt: new Date(Date.now() + input.definition.timeoutMinutes * 60_000),
      ...(resolvedUnitId
        ? { unitId: resolvedUnitId }
        : {}),
      ...(input.externalIdempotencyKey
        ? { externalIdempotencyKey: input.externalIdempotencyKey }
        : {})
    };
    this.beginPromptFlowStart(input.definition.flowType);
    let session: Awaited<ReturnType<PrismaClient['flowSession']['create']>>;
    try {
      if (this.privateContinuationAccess && data.conversationContext === 'PRIVATE') {
        session = await this.db.$transaction(async tx => {
          await lockPrivateFlowRecipient(tx, this.runtimeBindingId, data.identityId);
          const existing = await tx.flowSession.findFirst({ where: {
            runtimeBindingId: this.runtimeBindingId, identityId: data.identityId, conversationContext: 'PRIVATE',
            status: 'ACTIVE', expiresAt: { gt: new Date() }, resumedContinuation: { is: { status: 'ACCEPTED' } }
          }, select: { id: true } });
          if (existing) throw new ActivePrivateFlowConflictError(existing.id);
          return tx.flowSession.create({ data });
        });
      } else {
        session = await this.db.flowSession.create({ data });
      }
    } catch (error) {
      this.endPromptFlowStart(input.definition.flowType);
      throw error;
    }
    this.preparingPromptSessions.add(session.id);
    const tracked = liveInput.getStore();
    if (tracked && !owner && tracked.actorId === session.identityId && input.invocationMessageId === tracked.id) {
      tracked.sessionId = session.id;
    }
    let promptIntentDurable = !input.onSessionCreated;

    try {
      await input.onSessionCreated?.({
        id: session.id,
        flowType: session.flowType,
        status: session.status,
        chatId: session.chatId,
        ...(session.originChatId ? { originChatId: session.originChatId } : {}),
        ...(session.conversationChatId ? { conversationChatId: session.conversationChatId } : {}),
        identityId: session.identityId,
        ...(session.unitId ? { unitId: session.unitId } : {}),
        state: parseFlowState(session.stateJson),
        expiresAt: session.expiresAt
      });
      const promptState = state.promptDelivery?.status === 'preparing'
        ? withPromptDeliveryStatus(state, 'pending')
        : state;
      if (promptState !== state && !await this.compareAndSetFlowState(session.id, state, promptState)) {
        throw new Error(`Flow session ${session.id} was no longer awaiting preparation.`);
      }
      promptIntentDurable = true;
      await this.scheduleSessionExpiry(session.id, session.expiresAt);
      await this.replaceMenuOptions(session.id, step, promptState, initialPromptT);
      this.preparingPromptSessions.delete(session.id);
      const delivered = await this.deliverStepPrompt(
        session,
        initialPromptT === input.definition.t ? input.definition : { ...input.definition, t: initialPromptT },
        step,
        promptState,
        this.transport,
        false
      );
      if (!await this.initialPromptIsDelivered(session.id)) {
        throw new Error(
          `Flow session ${session.id} initial prompt send completed without durable delivery evidence.`
        );
      }
      return {
        flowSessionId: session.id,
        ...(delivered.privateDeliveryFallback
          ? { privateDeliveryFallback: delivered.privateDeliveryFallback }
          : {})
      };
    } catch (error) {
      const durablePromptIntent = promptIntentDurable
        || await this.sessionHasDurablePromptIntent(session.id).catch(() => true);
      if (durablePromptIntent) {
        this.scheduleRegisteredFlowRecovery(input.definition.flowType, false);
        throw error;
      }
      try {
        const cancelled = await this.cancelSessionIfActive(session.id, {
          expectedState: state,
          ...(input.externalIdempotencyKey ? { clearExternalIdempotencyKey: true } : {})
        });
        if (!cancelled) {
          throw new Error(`Flow session ${session.id} was no longer awaiting start rollback.`);
        }
        await input.onSessionStartFailed?.({
          id: session.id,
          flowType: session.flowType,
          status: FlowSessionStatus.CANCELLED,
          chatId: session.chatId,
          ...(session.originChatId ? { originChatId: session.originChatId } : {}),
          ...(session.conversationChatId ? { conversationChatId: session.conversationChatId } : {}),
          identityId: session.identityId,
          ...(session.unitId ? { unitId: session.unitId } : {}),
          state: parseFlowState(session.stateJson),
          expiresAt: session.expiresAt
        }, error);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `Flow session ${session.id} failed to start and could not be rolled back.`
        );
      }
      throw error;
    } finally {
      this.preparingPromptSessions.delete(session.id);
      this.endPromptFlowStart(input.definition.flowType);
    }
  }

  async expireSessionIfDue(
    flowSessionId: string,
    input: { now?: Date | undefined; t?: TranslateFn | undefined } = {}
  ): Promise<FlowSessionExpirationResult> {
    const now = input.now ?? new Date();
    const session = await this.db.flowSession.findUnique({
      where: { id: flowSessionId }
    });
    if (!session) {
      return { status: 'missing', flowSessionId };
    }
    if (session.status !== FlowSessionStatus.ACTIVE) {
      return { status: 'inactive', flowSessionId };
    }
    if (session.runtimeBindingId !== this.runtimeBindingId) {
      return { status: 'inactive', flowSessionId };
    }
    if (session.expiresAt > now) {
      await this.scheduleSessionExpiry(session.id, session.expiresAt);
      return { status: 'deferred', flowSessionId, expiresAt: session.expiresAt };
    }
    const expiryCandidate = {
      id: session.id,
      runtimeBindingId: session.runtimeBindingId,
      identityId: session.identityId,
      conversationContext: session.conversationContext,
      ownerPluginId: session.ownerPluginId,
      stateJson: session.stateJson,
      expiresAt: session.expiresAt
    };
    const definition = this.definitions.get(session.flowType);
    const t = await this.tForSession(session, { definition, fallback: input.t });
    if (await this.expireSession(expiryCandidate, session.chatId, t)) {
      return { status: 'expired', flowSessionId };
    }

    const current = await this.db.flowSession.findUnique({
      where: { id: flowSessionId }
    });
    if (!current) {
      return { status: 'missing', flowSessionId };
    }
    if (
      current.runtimeBindingId !== this.runtimeBindingId
      || current.status !== FlowSessionStatus.ACTIVE
    ) {
      return { status: 'inactive', flowSessionId };
    }
    await this.scheduleSessionExpiry(current.id, current.expiresAt);
    return { status: 'deferred', flowSessionId, expiresAt: current.expiresAt };
  }

  async hasActiveFlow(message: NormalizedMessage, context?: FlowLookupContext | undefined): Promise<boolean> {
    const session = await this.findLatestActiveSession(message, context);
    return Boolean(session);
  }

  /** Routes the exact core /back command ahead of plugin message hooks. */
  async handleBackCommand(
    message: NormalizedMessage,
    context?: FlowLookupContext | undefined
  ): Promise<boolean> {
    if (!isFlowBackCommand(message.body.trim().toLowerCase())) {
      return false;
    }
    const session = await this.findLatestActiveSession(message, context);
    if (!session) {
      await this.transport.sendText(
        message.chatId,
        (context?.t ?? this.fallbackT)('core.flow.noActive')
      );
      return true;
    }
    await this.handleFlowInputForSession(session, message, '/back', context);
    return true;
  }

  async handleNavigationCommand(message: NormalizedMessage, context?: FlowLookupContext): Promise<boolean> {
    const command = message.body.trim().toLowerCase();
    if (command === '/back') return this.handleBackCommand(message, context);
    if (command !== '/skip' && command !== '/keep') return false;
    const session = await this.findLatestActiveSession(message, context);
    if (!session) {
      await this.transport.sendText(message.chatId, (context?.t ?? this.fallbackT)('core.flow.navigationNoActive'));
      return true;
    }
    await this.handleFlowInputForSession(session, message, command, context);
    return true;
  }

  async cancelActiveFlow(message: NormalizedMessage, context?: FlowLookupContext | undefined): Promise<FlowSessionSnapshot | undefined> {
    // In their own private chat the requester may also stop a flow an assistant task drives for them:
    // a task that stalls would otherwise hold their one private flow until it expires.
    const session = await this.findLatestActiveSession(message, context)
      ?? (message.context === 'private' ? await this.findLatestActiveSession(message, context, { assistantOwned: true }) : null);
    if (!session) {
      return undefined;
    }
    if (!await this.cancelSessionIfActive(session.id)) {
      return undefined;
    }
    return {
      id: session.id,
      flowType: session.flowType,
      status: FlowSessionStatus.CANCELLED,
      chatId: session.chatId,
      ...(session.originChatId ? { originChatId: session.originChatId } : {}),
      ...(session.conversationChatId ? { conversationChatId: session.conversationChatId } : {}),
      identityId: session.identityId,
      ...(session.unitId ? { unitId: session.unitId } : {}),
      state: parseFlowState(session.stateJson),
      expiresAt: session.expiresAt
    };
  }

  async recordCompletedFlowDelivery(sessionId: string, flowType: string, key: string, messageId: string): Promise<void> {
    await this.db.$executeRaw`
      UPDATE "FlowSession" SET "stateJson" = jsonb_set("stateJson", '{data,deliveryReceipts}',
        COALESCE("stateJson" #> '{data,deliveryReceipts}', '{}'::jsonb) || jsonb_build_object(${key}::text, ${messageId}::text)),
        "updatedAt" = now()
      WHERE id = ${sessionId} AND "runtimeBindingId" = ${this.runtimeBindingId} AND "flowType" = ${flowType}
        AND status = 'COMPLETED' AND NOT (COALESCE("stateJson" #> '{data,deliveryReceipts}', '{}'::jsonb) ? ${key}::text)
    `;
  }

  async getSessionSnapshot(sessionId: string): Promise<FlowSessionSnapshot | undefined> {
    const session = await this.db.flowSession.findUnique({
      where: { id: sessionId }
    });
    if (!session || session.runtimeBindingId !== this.runtimeBindingId) {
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
      ...(session.unitId ? { unitId: session.unitId } : {}),
      state: parseFlowState(session.stateJson),
      expiresAt: session.expiresAt
    };
  }

  async correctAnswer(message: NormalizedMessage, context: FlowLookupContext, prior: LiveInput): Promise<AnswerCorrection> {
    const session = await this.findLatestActiveSession(message, context);
    if (!session || session.id !== prior.sessionId || session.expiresAt <= new Date()
      || (this.privateContinuationAccess && !await this.privateContinuationAccess(session.id, message.chatId, session.identityId))) return false;
    const state = parseFlowState(session.stateJson);
    if (currentStepPromptDelivery(state)?.status !== 'delivered') return false;
    const raw = await this.resolveDefinitionForSnapshot(flowSessionSnapshot(session));
    if (!raw) return false;
    const definition = await this.definitionForSession(session, raw, { message, actor: context.actor, fallback: context.t });
    const index = state.navigationStack?.findIndex(item => 'inputToken' in item && item.inputToken === prior.token) ?? -1;
    if (index < 0 && (!prior.answerKey || prior.answerKey !== state.promptDelivery?.deliveryKey)) return false;
    return this.applyBackNavigation(session, definition, state, { kind: 'edit', index, message });
  }

  async withdrawCommand(prior: LiveInput, actorId: string): Promise<boolean> {
    if (prior.promptId && !prior.sessionId) {
      return (await this.db.flowPrompt.updateMany({
        where: { id: prior.promptId, flowSessionId: null, status: 'OPEN', commandConversationId: { not: null } },
        data: { status: 'CANCELLED' }
      })).count === 1;
    }
    if (!prior.sessionId || prior.promptId) return false;
    const session = await this.db.flowSession.findFirst({ where: { id: prior.sessionId, identityId: actorId,
      runtimeBindingId: this.runtimeBindingId, status: 'ACTIVE', expiresAt: { gt: new Date() } } });
    if (!session) return false;
    const state = parseFlowState(session.stateJson);
    if (assistantFlowOwner(state.data) || currentStepPromptDelivery(state)?.status !== 'delivered') return false;
    return this.cancelSessionIfActive(session.id, { expectedState: state, clearExternalIdempotencyKey: true });
  }

  async handleFlowInput(message: NormalizedMessage, input: string, context?: FlowLookupContext | undefined): Promise<void> {
    const session = await this.findLatestActiveSession(message, context);
    if (!session) {
      return;
    }
    await this.handleFlowInputForSession(session, message, input, context);
  }

  private async handleFlowInputForSession(
    session: FlowSession,
    message: NormalizedMessage,
    input: string,
    context?: FlowLookupContext | undefined
  ): Promise<void> {
    if (this.privateContinuationAccess && !await this.privateContinuationAccess(session.id, message.chatId, session.identityId)) return;
    if (session.commandConversationId && commandConversationExecution.getStore()?.id !== session.commandConversationId) {
      const conversation = await new CommandConversationService(this.db).load(session.commandConversationId, this.runtimeBindingId);
      if (!conversation) throw new Error('Flow command conversation is unavailable.');
      return commandConversationExecution.run(conversation, () => this.handleFlowInputForSession(session, message, input, context));
    }
    const registeredDefinition = this.definitions.get(session.flowType);
    if (session.expiresAt < new Date()) {
      await this.expireSession(session, message.chatId, await this.tForSession(session, {
        message,
        actor: context?.actor,
        definition: registeredDefinition,
        fallback: context?.t
      }));
      return;
    }
    const stateAtReceipt = parseFlowState(session.stateJson);
    const promptDeliveryAtReceipt = currentStepPromptDelivery(stateAtReceipt);
    if (promptDeliveryAtReceipt && promptDeliveryAtReceipt.status !== 'delivered') {
      await this.ensureSessionStepPromptDelivered(session.id).catch(() => false);
      return;
    }
    const rawDefinition = await this.resolveDefinitionForSnapshot(flowSessionSnapshot(session));
    if (!rawDefinition) {
      const t = await this.tForSession(session, {
        message,
        actor: context?.actor,
        fallback: context?.t
      });
      const sent = await this.transport.sendText(
        message.chatId,
        t('core.flow.definitionMissing'),
        { ...flowSendTextOptions(parseFlowState(session.stateJson)), messageSlot: { key: 'core.flow.definitionMissing' } }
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
        await this.applyFlowResolution(session, definition, state, controlResolution);
        return;
      }

      const navigation = flowNavigationInput(definition, step, input);
      if (navigation && (navigation === 'skip' ? !step.navigation?.skip : !flowSavedAnswer(step, state))) {
        await this.applyFlowResolution(session, definition, state, await resolveFlowStepInputForEngine(definition, state, input, message));
        return;
      }
      const result = await this.prompts.observePlainReply({
        chatId: message.chatId,
        voterWid: message.senderWid,
        body: input,
        incoming: message,
        ...(navigation ? { navigationSessionId: session.id } : {}),
        fromMe: message.fromMe,
        transport: this.transport,
        t: definition.t
      });
      if (result.handled) {
        if (result.locked) {
          await this.dispatchPromptLock(result.lock, this.transport);
        }
        return;
      }
      return;
    }
    // A native form or tap confirmation stays open whatever the person types, who may well be talking to someone else
    // in the chat. A form never submits from text, and a confirmation still takes a typed CONFIRM; any other reply
    // that isn't /cancel or /back is ignored.
    const typedCommand = input.trim().toLowerCase();
    const nativeForm = step?.kind === 'form' && state.formDraft?.stepId === step.id && state.formDraft.mode === 'native';
    const tapConfirmation = step?.kind === 'confirmation' && currentStepPromptDelivery(state)?.confirmationMode === 'tap' && input.trim() !== 'CONFIRM';
    if ((nativeForm || tapConfirmation) && !isFlowCancelCommand(typedCommand) && !isFlowBackCommand(typedCommand)) {
      return;
    }

    if (step?.kind === 'text' && state.promptDelivery?.menuPage !== undefined && /^[1-9]\d*$/u.test(input.trim())) {
      const shown = pageOptions(step, state, definition.t, menuOptions(step, state, definition.t));
      const picked = shown.options[Number(input.trim()) - 1];
      if (!picked) return;
      if (isPageOption(picked.id)) {
        const menuPage = state.promptDelivery.menuPage + (picked.id === NEXT_PAGE ? 1 : -1);
        await this.applyFlowResolution(session, definition, state, { status: 'continue', nextStep: step,
          state: { ...state, promptDelivery: { ...state.promptDelivery, menuPage } } });
        return;
      }
      input = picked.control === 'back' ? '/back' : String(picked.flowValue);
    }
    const resolution = await resolveFlowStepInputForEngine(
      definition,
      state,
      input,
      message
    );

    await this.applyFlowResolution(session, definition, state, resolution);
  }

  private async findLatestActiveSession(message: NormalizedMessage, context?: FlowLookupContext | undefined,
    options: { assistantOwned?: boolean } = {}) {
    const actorAddress = context?.actor
      ? requireStableIdentityAddress(context.actor)
      : await this.identityAddresses.resolveStableIdentity(message.senderWid);
    const conversationContext = message.context === 'private' ? ChatContext.PRIVATE : ChatContext.GROUP;
    const sessions = await this.db.flowSession.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        status: FlowSessionStatus.ACTIVE,
        conversationContext,
        identityId: actorAddress.identityId,
        // Assistant-owned menus are advanced through their workflow. Treating
        // one as a regular chat menu would swallow replies to the assistant.
        stateJson: options.assistantOwned
          ? { path: ['data', ASSISTANT_FLOW_OWNER], not: Prisma.AnyNull }
          : { path: ['data', ASSISTANT_FLOW_OWNER], equals: Prisma.AnyNull },
        ...(message.context === 'group' ? { chatId: message.chatId } : {})
      },
      orderBy: [
        { expiresAt: 'desc' },
        { updatedAt: 'desc' },
        { id: 'desc' }
      ],
      take: 1
    });
    return sessions[0] ?? null;
  }

  private async applyBackPromptLock(
    lock: FlowPromptLock,
    transport: TransportAdapter
  ): Promise<boolean> {
    if (!lock.flowSessionId || !lock.stepId) {
      return false;
    }
    const expectedSubjectType = runtimeBoundPromptSubjectType({
      runtimeBindingId: this.runtimeBindingId,
      subjectType: 'FlowSession'
    });
    if (
      lock.subjectType !== expectedSubjectType
      || lock.subjectId !== lock.flowSessionId
    ) {
      return false;
    }
    const prompt = await this.db.flowPrompt.findUnique({
      where: { id: lock.flowPromptId },
      select: {
        flowSessionId: true,
        stepId: true,
        purpose: true,
        subjectType: true,
        subjectId: true,
        status: true,
        optionsJson: true,
        lockedOptionIdsJson: true,
        lockedByIdentityId: true,
        deliveryKey: true,
        deliveryCompletedAt: true
      }
    });
    const deliveryKey = prompt?.deliveryKey?.trim();
    if (
      !prompt
      || prompt.status !== FlowPromptStatus.LOCKED
      || !prompt.deliveryCompletedAt
      || !deliveryKey
      || !persistedPromptHasExactBackControl(prompt.optionsJson, prompt.lockedOptionIdsJson, lock.selectedOptions[0]?.number)
      || prompt.flowSessionId !== lock.flowSessionId
      || prompt.stepId !== lock.stepId
      || prompt.purpose !== lock.purpose
      || prompt.subjectType !== expectedSubjectType
      || prompt.subjectId !== lock.flowSessionId
    ) {
      return false;
    }

    const session = await this.db.flowSession.findUnique({
      where: { id: lock.flowSessionId }
    });
    if (
      !session
      || session.runtimeBindingId !== this.runtimeBindingId
      || session.status !== FlowSessionStatus.ACTIVE
      || lock.voterIdentityId !== session.identityId
      || prompt.lockedByIdentityId !== session.identityId
      || lock.purpose !== flowStepPromptPurpose(session.flowType, lock.stepId)
    ) {
      return false;
    }
    const registeredDefinition = this.definitions.get(session.flowType);
    if (session.expiresAt < new Date()) {
      return this.expireSession(session, session.chatId, await this.tForSession(session, {
        definition: registeredDefinition
      }));
    }
    const rawDefinition = await this.resolveDefinitionForSnapshot(flowSessionSnapshot(session));
    if (!rawDefinition) {
      return false;
    }
    const definition = await this.definitionForSession(session, rawDefinition);
    const state = parseFlowState(session.stateJson);
    const currentDelivery = currentStepPromptDelivery(state);
    const rawCurrentStep = definition.steps[lock.stepId];
    if (
      state.currentStepId !== lock.stepId
      || !rawCurrentStep
      // A text-only prompt can carry control buttons (Keep, Skip, Back) but cannot own a choice menu from a previous recipe.
      || (rawCurrentStep.kind === 'text' && !currentDelivery?.replyChoices?.length &&
        (!Array.isArray(prompt.optionsJson) || !prompt.optionsJson.every(option => option && typeof option === 'object'
          && ['back', 'skip', 'keep'].includes(String((option as { control?: unknown }).control)))))
      || currentDelivery?.deliveryKey !== deliveryKey
      || currentDelivery.status !== 'delivered'
    ) {
      return false;
    }
    return await this.applyBackNavigation(session, definition, state, {
      kind: 'locked',
      flowPromptId: lock.flowPromptId,
      deliveryKey
    }, transport) === true;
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
    if (
      !session
      || session.runtimeBindingId !== this.runtimeBindingId
      || session.status !== FlowSessionStatus.ACTIVE
    ) {
      return false;
    }
    const registeredDefinition = this.definitions.get(session.flowType);
    if (session.expiresAt < new Date()) {
      return this.expireSession(session, session.chatId, await this.tForSession(session, {
        definition: registeredDefinition
      }));
    }
    const rawDefinition = await this.resolveDefinitionForSnapshot(flowSessionSnapshot(session));

    if (!rawDefinition) {
      const t = await this.tForSession(session);
      const sent = await this.transport.sendText(session.chatId, t('core.flow.definitionMissing'), { ...flowSendTextOptions(parseFlowState(session.stateJson)), messageSlot: { key: 'core.flow.definitionMissing' } });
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
    if (lock.deliveryKey && state.promptDelivery && currentStepPromptDelivery(state)?.deliveryKey !== lock.deliveryKey) return false;
    if (step.kind === 'form') {
      if (!lock.formAnswers || state.formDraft?.mode !== 'native') return false;
      const resolved = resolveFlowFormSubmission(definition, state, step, lock.formAnswers);
      await this.applyFlowResolution(session, definition, state, resolved.status === 'error'
        ? continueIncompleteNativeForm(definition, state, step, lock.formAnswers, currentStepPromptDelivery(state)?.deliveryKey)
        : resolved);
      return true;
    }
    const bundle = step.kind === 'choice' ? currentFormBundle(state, currentStepPromptDelivery(state)?.deliveryKey) : undefined;
    if (bundle) {
      if (!lock.formAnswers || lock.selectedOptions.length !== 1 || lock.selectedOptions[0]?.id !== 'submit') return false;
      const replayed = await replayFormBundle(definition, state, bundle, lock.formAnswers);
      // Nothing applied (the first answer is missing): the step stays, so the delivery is recorded as used.
      await this.applyFlowResolution(session, definition, state, replayed.status === 'continue' && replayed.state.currentStepId === step.id
        ? { ...replayed, state: { ...replayed.state, data: { ...replayed.state.data,
          __coreRejectedNavigationDeliveries: [...rejectedNavigationDeliveries(state), bundle.deliveryKey] } } }
        : replayed);
      return true;
    }
    if (step.kind === 'confirmation' && currentStepPromptDelivery(state)?.confirmationMode === 'tap') {
      if (lock.selectedOptions.length !== 1 || lock.selectedOptions[0]?.id !== 'confirm') return false;
      await this.applyFlowResolution(session, definition, state, await resolveFlowStepInputForEngine(definition, state, 'CONFIRM'));
      return true;
    }
    const delivery = currentStepPromptDelivery(state);
    const selected = lock.selectedOptions.length === 1 ? lock.selectedOptions[0] : undefined;
    if (selected && delivery?.menuPage !== undefined && isPageOption(selected.id)) {
      if (lock.voterIdentityId !== session.identityId || delivery.deliveryKey !== lock.deliveryKey ||
          delivery.status !== 'delivered' || !selected.suppressLockNotice) return false;
      const menu = pageOptions(step, state, definition.t, menuOptions(step, state, definition.t));
      if (menu.options[selected.number - 1]?.id !== selected.id) return false;
      const index = delivery.menuPage + (selected.id === NEXT_PAGE ? 1 : -1);
      const next = { ...state, promptDelivery: { ...delivery, menuPage: index } };
      await this.applyFlowResolution(session, definition, state, { status: 'continue', state: next, nextStep: step });
      return true;
    }
    // Keep and Skip are controls of choice and text steps alike.
    const navigation = lock.selectedOptions.find(option => option.control === 'skip' || option.control === 'keep');
    if (navigation) {
      const control = navigation.control as 'skip' | 'keep';
      if (lock.selectedOptions.length !== 1 || navigation.id !== FLOW_NAVIGATION_OPTION_IDS[control]
        || navigation.exclusive !== true || navigation.suppressLockNotice !== true
        || lock.voterIdentityId !== session.identityId || lock.subjectId !== session.id
        || lock.subjectType !== runtimeBoundPromptSubjectType({ runtimeBindingId: this.runtimeBindingId, subjectType: 'FlowSession' })) return false;
      const persisted = await this.db.flowPrompt.findUnique({ where: { id: lock.flowPromptId } });
      const delivery = currentStepPromptDelivery(state);
      if (!persisted || persisted.status !== FlowPromptStatus.LOCKED || !persisted.deliveryCompletedAt
        || persisted.lockedByIdentityId !== session.identityId || persisted.flowSessionId !== session.id
        || persisted.stepId !== step.id || persisted.deliveryKey !== delivery?.deliveryKey
        || JSON.stringify(persisted.lockedOptionIdsJson) !== JSON.stringify([navigation.id])
        || !Array.isArray(persisted.optionsJson) || !persisted.optionsJson.some(option => {
          const row = option as unknown as { id: string; control: string; number: number; exclusive: boolean; suppressLockNotice: boolean };
          return row?.id === navigation.id && row.control === control && row.number === navigation.number && row.exclusive === true && row.suppressLockNotice === true;
        })) return false;
      const resolution = await resolveFlowStepInputForEngine(definition, state, `/${control}`);
      if (resolution.status === 'error') {
        // A rejected restored answer must leave a usable, fresh prompt behind.
        if (!assistantFlowOwner(state.data)) await _transport.sendText(session.chatId, resolution.reply, { idempotencyKey: `${persisted.deliveryKey}:navigation-error` });
        const rejected = rejectedNavigationDeliveries(state);
        await this.applyFlowResolution(session, definition, state, {
          status: 'continue', nextStep: step,
          state: { ...resolution.state, data: { ...resolution.state.data,
            __coreRejectedNavigationDeliveries: [...rejected, persisted.deliveryKey] } }
        });
      } else {
        await this.applyFlowResolution(session, definition, state, resolution);
      }
      return true;
    }

    if (step.kind === 'text' && currentStepPromptDelivery(state)?.replyChoices?.length) {
      const delivery = currentStepPromptDelivery(state)!;
      const selected = lock.selectedOptions.length === 1 ? lock.selectedOptions[0] : undefined;
      const controls = menuOptions(step, state, definition.t).filter(option => option.control).length;
      const position = (delivery.menuPage === undefined ? 0 :
        flowMenuPage(delivery.replyChoices!.length, controls, delivery.menuPage).start) + (selected?.number ?? 0);
      const choice = selected && delivery.replyChoices?.[position - 1];
      if (!choice || !selected || selected.id !== textReplyChoiceId(position)
        || selected.flowValue !== choice.input || lock.deliveryKey !== delivery.deliveryKey
        || delivery.status !== 'delivered' || lock.voterIdentityId !== session.identityId) return false;
      let resolved = await resolveFlowStepInputForEngine(definition, state, choice.input);
      if (resolved.status === 'error') {
        await _transport.sendText(session.chatId, resolved.reply, { idempotencyKey: `${delivery.deliveryKey}:text-reply-error` });
        resolved = { status: 'continue', state: resolved.state, nextStep: step };
      }
      await this.applyFlowResolution(session, definition, state, resolved);
      return true;
    }
    if (step.kind !== 'choice') return false;

    const values: unknown[] = [];
    for (const selected of lock.selectedOptions) {
      if (Object.hasOwn(selected, 'flowValue')) {
        values.push(selected.flowValue);
        continue;
      }
      const optionIndex = businessFlowOptionIndex(selected.id);
      if (optionIndex === undefined || optionIndex >= (step.options?.length ?? 0)) {
        return false;
      }
      const value = step.options![optionIndex]!.value;
      if (value !== undefined) {
        values.push(value);
      }
    }
    const resolution = recordStepAndAdvance(definition, state, step, values);
    await this.applyFlowResolution(session, definition, state, resolution);
    return true;
  }

  /** A lock used without leaving its step (rejected Keep or Skip, or an incomplete native form) is acknowledged here. */
  private async acknowledgeRejectedNavigationLock(lock: FlowPromptLock): Promise<boolean> {
    if (!lock.flowSessionId || (!lock.formAnswers && !lock.selectedOptions.some(option => option.control === 'keep' || option.control === 'skip'
      || isPageOption(option.id) || /^flow-text-reply-\d+$/u.test(option.id)))) return false;
    const session = await this.db.flowSession.findUnique({ where: { id: lock.flowSessionId } });
    if (!session || session.runtimeBindingId !== this.runtimeBindingId || session.identityId !== lock.voterIdentityId) return false;
    const prompt = await this.db.flowPrompt.findUnique({ where: { id: lock.flowPromptId } });
    if (!prompt?.deliveryKey || prompt.flowSessionId !== session.id
      || !rejectedNavigationDeliveries(parseFlowState(session.stateJson)).includes(prompt.deliveryKey)) return false;
    if (!await this.ensureSessionStepPromptDelivered(session.id)) return false;
    await this.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }

  private async ensureRegisteredFlowPromptLockDelivery(
    lock: FlowPromptLock,
    owningFlowType: string
  ): Promise<RegisteredFlowPromptLockBarrier> {
    if (!lock.flowSessionId || !lock.stepId) {
      return 'blocked';
    }
    const prompt = await this.db.flowPrompt.findUnique({
      where: { id: lock.flowPromptId },
      select: {
        flowSessionId: true,
        stepId: true,
        purpose: true,
        subjectType: true,
        subjectId: true,
        status: true,
        deliveryKey: true,
        deliveryCompletedAt: true
      }
    });
    const deliveryKey = prompt?.deliveryKey?.trim();
    if (
      !prompt
      || prompt.status !== FlowPromptStatus.LOCKED
      || !prompt.deliveryCompletedAt
      || !deliveryKey
      || prompt.flowSessionId !== lock.flowSessionId
      || prompt.stepId !== lock.stepId
      || prompt.purpose !== lock.purpose
      || (prompt.subjectType ?? undefined) !== lock.subjectType
      || (prompt.subjectId ?? undefined) !== lock.subjectId
    ) {
      return 'blocked';
    }

    let session = await this.db.flowSession.findUnique({
      where: { id: lock.flowSessionId }
    });
    if (
      !session
      || session.runtimeBindingId !== this.runtimeBindingId
      || session.flowType !== owningFlowType
    ) {
      return 'blocked';
    }

    let state = parseFlowState(session.stateJson);
    let currentDelivery = currentStepPromptDelivery(state);
    if (
      state.currentStepId === lock.stepId
      && currentDelivery?.deliveryKey === deliveryKey
    ) {
      if (!await this.ensureSessionStepPromptDelivered(session.id)) {
        return 'blocked';
      }
      if (!await this.ensureInitialPromptDelivered(session.id)) {
        return 'blocked';
      }
      session = await this.db.flowSession.findUnique({
        where: { id: lock.flowSessionId }
      });
      if (
        !session
        || session.runtimeBindingId !== this.runtimeBindingId
        || session.flowType !== owningFlowType
      ) {
        return 'blocked';
      }
      state = parseFlowState(session.stateJson);
      currentDelivery = currentStepPromptDelivery(state);
    }

    if (
      session.status === FlowSessionStatus.ACTIVE
      && state.currentStepId === lock.stepId
      && currentDelivery?.deliveryKey === deliveryKey
      && currentDelivery.status === 'delivered'
      && initialPromptDeliveryAcknowledgesStep(state, deliveryKey, lock.stepId)
    ) {
      return 'current';
    }
    return flowStateConsumedPromptLock(state, lock.stepId, deliveryKey)
      ? 'consumed'
      : 'blocked';
  }

  private async flowPromptLockOwnerFlowType(lock: FlowPromptLock): Promise<string | undefined> {
    if (!lock.flowSessionId || !lock.stepId) {
      return undefined;
    }
    const registered = this.registeredFlowStepPurposeOwners.get(lock.purpose);
    if (registered) {
      return registered;
    }
    const session = await this.db.flowSession.findUnique({
      where: { id: lock.flowSessionId },
      select: { runtimeBindingId: true, flowType: true }
    });
    if (
      !session
      || session.runtimeBindingId !== this.runtimeBindingId
      || lock.purpose !== flowStepPromptPurpose(session.flowType, lock.stepId)
    ) {
      return undefined;
    }
    return session.flowType;
  }

  private async registeredFlowPromptLockWasConsumed(
    lock: FlowPromptLock,
    owningFlowType: string
  ): Promise<boolean> {
    if (!lock.flowSessionId || !lock.stepId) {
      return false;
    }
    const prompt = await this.db.flowPrompt.findUnique({
      where: { id: lock.flowPromptId },
      select: { deliveryKey: true }
    });
    const deliveryKey = prompt?.deliveryKey?.trim();
    if (!deliveryKey) {
      return false;
    }
    const session = await this.db.flowSession.findUnique({
      where: { id: lock.flowSessionId }
    });
    if (
      !session
      || session.runtimeBindingId !== this.runtimeBindingId
      || session.flowType !== owningFlowType
    ) {
      return false;
    }
    return flowStateConsumedPromptLock(
      parseFlowState(session.stateJson),
      lock.stepId,
      deliveryKey
    );
  }

  private async flowStepPromptLockWasConsumed(lock: FlowPromptLock): Promise<boolean> {
    if (!lock.flowSessionId || !lock.stepId) {
      return false;
    }
    const session = await this.db.flowSession.findUnique({
      where: { id: lock.flowSessionId }
    });
    if (!session || session.runtimeBindingId !== this.runtimeBindingId) {
      return false;
    }
    if (session.status !== FlowSessionStatus.ACTIVE) {
      return true;
    }
    const state = parseFlowState(session.stateJson);
    return state.currentStepId !== lock.stepId && state.history.includes(lock.stepId);
  }

  private async replaceMenuOptions(
    flowSessionId: string,
    step: FlowStep,
    state: FlowState,
    t: TranslateFn,
    client: Pick<PrismaClient, 'menuOption'> | Prisma.TransactionClient = this.db
  ): Promise<void> {
    await client.menuOption.deleteMany({ where: { flowSessionId } });
    const options = flowPromptOptionsForStep(step, state, t).map((option, index) => {
      const value = 'control' in option && option.control
        ? { id: option.id, control: option.control }
        : step.options![businessFlowOptionIndex(option.id)!]!.value;
      return {
        flowSessionId,
        optionNumber: index + 1,
        label: option.label,
        valueJson: value === null ? Prisma.JsonNull : value as Prisma.InputJsonValue
      };
    });
    if (options.length === 0) {
      return;
    }
    await client.menuOption.createMany({
      data: options
    });
  }

  private async applyFlowResolution(
    session: PromptSession,
    definition: FlowDefinition,
    expectedState: FlowState,
    resolution: FlowInputResolution
  ): Promise<void> {
    const tracked = liveInput.getStore();
    if (tracked && tracked.actorId === session.identityId && !assistantFlowOwner(expectedState.data)
      && tracked.route === 'consumed' && ['text', 'choice'].includes(definition.steps[expectedState.currentStepId]?.kind ?? '')) {
      const checkpoint = resolution.state.navigationStack?.at(-1);
      if (resolution.status === 'continue' && checkpoint && checkpoint.stepId === expectedState.currentStepId &&
        resolution.state.navigationStack!.length > (expectedState.navigationStack?.length ?? 0)) {
        if (expectedState.promptDelivery?.menuPage !== undefined) tracked.page = expectedState.promptDelivery.menuPage;
        Object.assign(checkpoint, { inputToken: tracked.token });
        tracked.sessionId = session.id;
      } else if (resolution.status === 'error' && expectedState.promptDelivery) {
        tracked.answerKey = expectedState.promptDelivery.deliveryKey;
        tracked.sessionId = session.id;
      }
    }
    if (resolution.status === 'continue' && resolution.state.currentStepId !== expectedState.currentStepId) {
      const entered = await enterFlowSteps(definition, resolution.state);
      if (entered !== resolution.state) resolution = { status: 'continue', state: entered,
        nextStep: flowStepForState(definition.steps[entered.currentStepId]!, entered) };
    }
    const workflowOwner = assistantFlowOwner(expectedState.data);
    const workflowScope = flowScopeBinding(definition, resolution.state);
    if (workflowOwner && workflowScope.resolved && workflowScope.unitId !== workflowOwner.unitId) throw new Error('Flow scope differs from the confirmed task');
    if (resolution.status === 'back') {
      await this.applyBackNavigation(session, definition, expectedState, { kind: 'slash' });
      return;
    }

    if (resolution.status === 'cancelled') {
      if (
        await this.cancelSessionIfActive(session.id)
        && resolution.reply && !assistantFlowOwner(expectedState.data)
      ) {
        const sent = await this.transport.sendText(
          session.chatId,
          resolution.reply,
          flowSendTextOptions(resolution.state)
        );
        await this.applyPrivateDeliveryFallbackResult(session.id, sent);
      }
      return;
    }

    if (resolution.status === 'continue') {
      const expiresAt = refreshedFlowExpiresAt(definition);
      const previousDelivery = currentStepPromptDelivery(expectedState);
      const changingPage = resolution.state.promptDelivery?.menuPage !== undefined &&
        resolution.state.promptDelivery.menuPage !== previousDelivery?.menuPage;
      const refreshText = resolution.nextStep.kind === 'text' && resolution.state.currentStepId === expectedState.currentStepId
        && previousDelivery && (previousDelivery.replyChoices?.length || previousDelivery.deliveryKey === expectedState.initialPromptDelivery?.deliveryKey);
      const nextState = (refreshText || changingPage) && previousDelivery ? { ...resolution.state, data: { ...resolution.state.data,
        __coreRejectedNavigationDeliveries: [...rejectedNavigationDeliveries(expectedState), previousDelivery.deliveryKey] } }
        : resolution.state;
      const promptState = withNewPromptDelivery(nextState, 'pending');
      if (changingPage) {
        const { menuPage, replyChoices, resolvedMessage } = resolution.state.promptDelivery!;
        Object.assign(promptState.promptDelivery!, { menuPage, replyChoices, resolvedMessage, introduction: null });
      }
      const scopeBinding = flowScopeBinding(definition, nextState);
      this.preparingPromptSessions.add(session.id);
      try {
        const updated = await this.updateActiveSessionIfCurrent(session.id, expectedState, {
          stateJson: promptState as unknown as Prisma.InputJsonValue,
          expiresAt,
          ...(scopeBinding.resolved ? { unitId: scopeBinding.unitId } : {})
        });
        if (!updated) {
          return;
        }
        await this.closeSupersededTextChoices(session.id, expectedState);
        await this.scheduleSessionExpiry(session.id, expiresAt);
        await this.replaceMenuOptions(session.id, resolution.nextStep, promptState, definition.t);
        this.preparingPromptSessions.delete(session.id);
        await this.deliverStepPrompt(
          { ...session, expiresAt },
          definition,
          resolution.nextStep,
          promptState,
          this.transport,
          false
        );
      } finally {
        this.preparingPromptSessions.delete(session.id);
      }
      return;
    }

    const remainsActive = resolution.status === 'error';
    const expiresAt = remainsActive ? refreshedFlowExpiresAt(definition) : undefined;
    const scopeBinding = flowScopeBinding(definition, resolution.state);
    const changes: Prisma.FlowSessionUpdateManyMutationInput = {
      status: resolution.status === 'complete'
        ? FlowSessionStatus.COMPLETED
        : FlowSessionStatus.ACTIVE,
      stateJson: resolution.state as unknown as Prisma.InputJsonValue,
      ...(scopeBinding.resolved ? { unitId: scopeBinding.unitId } : {}),
      ...(expiresAt ? { expiresAt } : {})
    };
    const action = resolution.status === 'complete' && definition.completionAction?.(resolution.state);
    const output = resolution.status === 'complete' && (typeof definition.completionOutput === 'function'
      ? definition.completionOutput(resolution.state) : definition.completionOutput);
    let updated: boolean;
    if (action || output) {
      const conversationId = expectedState.data.__commandConversationId;
      const conversation = typeof conversationId === 'string' ? await new CommandConversationService(this.db).load(conversationId, this.runtimeBindingId) : undefined;
      const payload = completionPayload.parse({ ...(action ? { action } : {}), ...(output ? { output } : {}),
        chatId: conversation ? conversationAudienceChat(conversation, conversation.policy.resultAudience) : session.chatId,
        approveText: definition.t('core.flow.action.approve'), cancelText: definition.t('core.flow.action.cancel') });
      updated = await this.db.$transaction(async tx => {
        const result = await tx.flowSession.updateMany({ where: { id: session.id, runtimeBindingId: this.runtimeBindingId,
          ownerPluginId: { not: null }, status: 'ACTIVE', stateJson: { equals: expectedState as unknown as Prisma.InputJsonValue } }, data: changes });
        if (!result.count) return false;
        await tx.flowCompletionDelivery.create({ data: { flowSessionId: session.id, runtimeBindingId: this.runtimeBindingId, payloadJson: payload as Prisma.InputJsonValue } });
        return true;
      });
      if (updated) {
        if (this.queue) await enqueueJob(this.queue, 'flowSession.complete', { flowSessionId: session.id }, { jobId: 'flow-complete-' + session.id });
        else await this.completion.deliver(session.id);
      }
    } else updated = await this.updateActiveSessionIfCurrent(session.id, expectedState, changes);
    if (!updated) {
      return;
    }
    if (expiresAt) {
      await this.scheduleSessionExpiry(session.id, expiresAt);
    }
    if (!remainsActive) await this.closeSupersededTextChoices(session.id, expectedState);
    if (
      remainsActive
      && resolution.reply
      && !await this.activeSessionStateIsCurrent(session.id, resolution.state)
    ) {
      return;
    }
    const defaultPluginCompletion = resolution.status === 'complete' && definition.completionReply === undefined &&
      (session.ownerPluginId || this.flowTypeOwners.has(definition.flowType));
    if (resolution.reply && !defaultPluginCompletion && !assistantFlowOwner(expectedState.data)) {
      const conversationId = expectedState.data.__commandConversationId;
      const conversations = new CommandConversationService(this.db);
      const conversation = typeof conversationId === 'string' ? await conversations.load(conversationId, this.runtimeBindingId) : undefined;
      const chatId = conversation && resolution.status === 'complete'
        ? conversationAudienceChat(conversation, conversation.policy.resultAudience) : session.chatId;
      if (conversation) await conversations.beforePrivateDelivery(conversation, chatId, this.transport, definition.t);
      const sent = await this.transport.sendText(chatId, resolution.reply, flowSendTextOptions(resolution.state));
      await this.applyPrivateDeliveryFallbackResult(session.id, sent);
    }
  }

  private async closeSupersededTextChoices(sessionId: string, state: FlowState) {
    const delivery = currentStepPromptDelivery(state);
    if (!delivery?.replyChoices?.length) return;
    await this.db.flowPrompt.updateMany({
      where: { flowSessionId: sessionId, deliveryKey: delivery.deliveryKey, status: { in: ['PENDING_DELIVERY', 'OPEN'] } },
      data: { status: 'CANCELLED' }
    });
  }

  private async applyBackNavigation(
    session: PromptSession,
    definition: FlowDefinition,
    expectedState: FlowState,
    source: BackNavigationSource,
    transport: TransportAdapter = this.transport
  ): Promise<AnswerCorrection> {
    const navigationStack = expectedState.navigationStack;
    let index = (navigationStack?.length ?? 0) - 1;
    while (navigationStack?.[index]?.automatic) index--;
    if (source.kind === 'edit') index = source.index < 0 ? navigationStack?.length ?? 0 : source.index;
    const checkpoint = source.kind === 'edit' && source.index < 0
      ? { stepId: expectedState.currentStepId } : navigationStack?.[index];
    if (!checkpoint) {
      if (
        source.kind === 'slash'
        && await this.activeSessionStateIsCurrent(session.id, expectedState)
      ) {
        const sent = await transport.sendText(
          session.chatId,
          definition.t('core.flow.alreadyAtFirstStep'),
          flowSendTextOptions(expectedState)
        );
        await this.applyPrivateDeliveryFallbackResult(session.id, sent);
      }
      return false;
    }

    const rawTargetStep = definition.steps[checkpoint.stepId];
    if (!rawTargetStep) {
      if (
        source.kind === 'slash'
        && await this.activeSessionStateIsCurrent(session.id, expectedState)
      ) {
        const sent = await transport.sendText(
          session.chatId,
          definition.t('core.flow.unknownStep', { stepId: checkpoint.stepId }),
          flowSendTextOptions(expectedState)
        );
        await this.applyPrivateDeliveryFallbackResult(session.id, sent);
      }
      return false;
    }

    const restoredData = { ...expectedState.data };
    for (const prior of (navigationStack ?? []).slice(index).reverse()) {
      if (prior.priorValuePresent) restoredData[prior.stepId] = prior.priorValue;
      else delete restoredData[prior.stepId];
    }
    let rewoundState = preserveInitialPromptDelivery(expectedState, {
      currentStepId: checkpoint.stepId,
      history: expectedState.history,
      data: restoredData,
      navigationStack: (navigationStack ?? []).slice(0, index)
    });
    let target = rawTargetStep;
    if (source.kind === 'edit') {
      const tracked = liveInput.getStore();
      if (!tracked || !['text', 'choice'].includes(target.kind)) return false;
      let body = source.message.body.trim();
      const page = tracked.previous?.page;
      if (page !== undefined) tracked.page = page;
      if (target.kind === 'choice' && /^[0-9,\s]+$/.test(body)) {
        const step = flowStepForState(target, rewoundState);
        const options = menuOptions(step, rewoundState, definition.t);
        const shown = page === undefined ? options : pageOptions(step, { ...rewoundState,
          promptDelivery: { ...expectedState.promptDelivery!, stepId: step.id, menuPage: page }
        }, definition.t, options).options;
        const values = body.split(/[,\s]+/).map(n => shown[Number(n) - 1]);
        if (values.some(option => !option || option.control || isPageOption(option.id))) return false;
        body = values.map(option => options.filter(o => !o.control).indexOf(option!) + 1).join(',');
      }
      const result = await resolveFlowStepInputForEngine(definition, rewoundState, body, source.message);
      // A rejected edit must leave the saved answer and its edit token intact. Don't send
      // offers that depend on state changes we haven't committed, or replies to stale prompts.
      if (result.status === 'error' && result.reply && source.message.context === 'private'
        && isDeepStrictEqual(result.state.data, rewoundState.data)
        && await this.activeSessionStateIsCurrent(session.id, expectedState)) {
        return { reply: result.reply };
      }
      // A correction may change the next question. It must never submit a terminal step.
      if (result.status !== 'continue') return false;
      const updated = result.state.navigationStack?.[index];
      if (!updated || updated.stepId !== checkpoint.stepId) return false;
      Object.assign(updated, { inputToken: tracked.token });
      rewoundState = await enterFlowSteps(definition, result.state);
      target = definition.steps[rewoundState.currentStepId]!;
      if (!target) return false;
    }
    const pendingState = withNewPromptDelivery(rewoundState, 'pending');
    const scopeBinding = flowScopeBinding(definition, rewoundState);
    const targetStep = flowStepForState(target, pendingState);
    const currentRawStep = definition.steps[expectedState.currentStepId];
    const currentStep = currentRawStep
      ? flowStepForState(currentRawStep, expectedState)
      : undefined;
    const currentDelivery = currentStepPromptDelivery(expectedState);
    if (source.kind === 'slash' && currentStep?.kind === 'choice' && !currentDelivery) {
      return false;
    }
    const expiresAt = refreshedFlowExpiresAt(definition);

    this.preparingPromptSessions.add(session.id);
    try {
      try {
        await this.db.$transaction(async (transaction) => {
          const updated = await transaction.flowSession.updateMany({
            where: {
              id: session.id,
              runtimeBindingId: this.runtimeBindingId,
              status: FlowSessionStatus.ACTIVE,
              stateJson: { equals: expectedState as unknown as Prisma.InputJsonValue }
            },
            data: {
              stateJson: pendingState as unknown as Prisma.InputJsonValue,
              expiresAt,
              ...(scopeBinding.resolved ? { unitId: scopeBinding.unitId } : {})
            }
          });
          if (updated.count !== 1) {
            throw new BackNavigationConflictError();
          }

          if (source.kind === 'locked') {
            const acknowledged = await transaction.flowPrompt.updateMany({
              where: {
                id: source.flowPromptId,
                flowSessionId: session.id,
                stepId: expectedState.currentStepId,
                purpose: flowStepPromptPurpose(definition.flowType, expectedState.currentStepId),
                subjectType: runtimeBoundPromptSubjectType({
                  runtimeBindingId: this.runtimeBindingId,
                  subjectType: 'FlowSession'
                }),
                subjectId: session.id,
                deliveryKey: source.deliveryKey,
                deliveryCompletedAt: { not: null },
                lockedOptionIdsJson: {
                  equals: [FLOW_PROMPT_BACK_OPTION_ID] as Prisma.InputJsonValue
                },
                lockedByIdentityId: session.identityId,
                status: FlowPromptStatus.LOCKED
              },
              data: { status: FlowPromptStatus.CANCELLED }
            });
            if (acknowledged.count !== 1) {
              throw new BackNavigationConflictError();
            }
          } else if (currentStep && currentDelivery?.deliveryKey) {
            const acknowledged = await transaction.flowPrompt.updateMany({
              where: {
                flowSessionId: session.id,
                stepId: expectedState.currentStepId,
                deliveryKey: currentDelivery.deliveryKey,
                status: {
                  in: [FlowPromptStatus.PENDING_DELIVERY, FlowPromptStatus.OPEN]
                }
              },
              data: { status: FlowPromptStatus.CANCELLED }
            });
            if (deliveryUsesManagedPrompt(currentStep, expectedState) && acknowledged.count !== 1) {
              throw new BackNavigationConflictError();
            }
          }

          await this.replaceMenuOptions(
            session.id,
            targetStep,
            pendingState,
            definition.t,
            transaction
          );
        });
      } catch (error) {
        if (error instanceof BackNavigationConflictError) {
          return false;
        }
        throw error;
      }

      await this.scheduleSessionExpiry(session.id, expiresAt);
      this.preparingPromptSessions.delete(session.id);
      await this.deliverStepPrompt(
        { ...session, expiresAt },
        definition,
        targetStep,
        pendingState,
        transport,
        false
      );
      return true;
    } finally {
      this.preparingPromptSessions.delete(session.id);
    }
  }

  private async updateActiveSessionIfCurrent(
    flowSessionId: string,
    expectedState: FlowState,
    data: Prisma.FlowSessionUpdateManyMutationInput
  ): Promise<boolean> {
    const updated = await this.db.flowSession.updateMany({
      where: {
        id: flowSessionId,
        runtimeBindingId: this.runtimeBindingId,
        status: FlowSessionStatus.ACTIVE,
        stateJson: { equals: expectedState as unknown as Prisma.InputJsonValue }
      },
      data
    });
    return updated.count === 1;
  }

  private async activeSessionStateIsCurrent(
    flowSessionId: string,
    expectedState: FlowState
  ): Promise<boolean> {
    const session = await this.db.flowSession.findUnique({
      where: { id: flowSessionId },
      select: {
        runtimeBindingId: true,
        status: true,
        stateJson: true
      }
    });
    return Boolean(
      session
      && session.runtimeBindingId === this.runtimeBindingId
      && session.status === FlowSessionStatus.ACTIVE
      && isDeepStrictEqual(session.stateJson, expectedState)
    );
  }

  private cancelSessionIfActive(
    flowSessionId: string,
    input: {
      expectedState?: FlowState | undefined;
      cancelledState?: FlowState | undefined;
      clearExternalIdempotencyKey?: boolean | undefined;
    } = {}
  ): Promise<boolean> {
    return this.db.$transaction(async (transaction) => {
      const cancelled = await transaction.flowSession.updateMany({
        where: {
          id: flowSessionId,
          runtimeBindingId: this.runtimeBindingId,
          status: FlowSessionStatus.ACTIVE,
          ...(input.expectedState
            ? {
                stateJson: {
                  equals: input.expectedState as unknown as Prisma.InputJsonValue
                }
              }
            : {})
        },
        data: {
          status: FlowSessionStatus.CANCELLED,
          ...(input.cancelledState
            ? { stateJson: input.cancelledState as unknown as Prisma.InputJsonValue }
            : {}),
          ...(input.clearExternalIdempotencyKey ? { externalIdempotencyKey: null } : {})
        }
      });
      if (cancelled.count !== 1) {
        return false;
      }
      await transaction.flowPrompt.updateMany({
        where: {
          flowSessionId,
          status: {
            in: [
              FlowPromptStatus.PENDING_DELIVERY,
              FlowPromptStatus.OPEN,
              FlowPromptStatus.LOCKED
            ]
          }
        },
        data: { status: FlowPromptStatus.CANCELLED }
      });
      return true;
    });
  }

  private scheduleSessionExpiry(flowSessionId: string, expiresAt: Date): Promise<void> {
    return scheduleFlowSessionExpirationJob(this.queue, flowSessionId, expiresAt);
  }

  private beginPromptFlowStart(flowType: string): void {
    this.startingPromptFlowTypes.set(flowType, (this.startingPromptFlowTypes.get(flowType) ?? 0) + 1);
  }

  private endPromptFlowStart(flowType: string): void {
    const remaining = (this.startingPromptFlowTypes.get(flowType) ?? 1) - 1;
    if (remaining > 0) {
      this.startingPromptFlowTypes.set(flowType, remaining);
      return;
    }
    this.startingPromptFlowTypes.delete(flowType);
    this.scheduleRegisteredFlowRecovery(flowType, true);
  }

  private scheduleActiveDefinitionRecovery(immediate: boolean): void {
    if (!this.transportReady || this.definitionResolvers.length === 0) {
      return;
    }
    if (this.definitionRecoveryScheduled) {
      if (!immediate || !this.definitionRecoveryTimer) {
        return;
      }
      clearTimeout(this.definitionRecoveryTimer);
      this.definitionRecoveryTimer = undefined;
      this.definitionRecoveryScheduled = false;
    }
    if (this.activeDefinitionRecovery) {
      this.definitionRecoveryRerunRequested = true;
      return;
    }
    this.definitionRecoveryScheduled = true;
    const run = () => {
      this.definitionRecoveryScheduled = false;
      this.definitionRecoveryTimer = undefined;
      void this.runActiveDefinitionRecovery();
    };
    if (immediate) {
      queueMicrotask(run);
      return;
    }
    const delayMs = DEFINITION_RECOVERY_RETRY_DELAYS_MS[
      Math.min(
        Math.max(0, this.definitionRecoveryAttempt - 1),
        DEFINITION_RECOVERY_RETRY_DELAYS_MS.length - 1
      )
    ]!;
    this.definitionRecoveryTimer = setTimeout(run, delayMs);
    this.definitionRecoveryTimer.unref?.();
  }

  private runActiveDefinitionRecovery(): Promise<void> {
    if (this.activeDefinitionRecovery) {
      this.definitionRecoveryRerunRequested = true;
      return this.activeDefinitionRecovery;
    }
    const recovery = this.recoverActiveDefinitionsOnce().then((retry) => {
      if (retry) {
        this.definitionRecoveryAttempt += 1;
      } else {
        this.definitionRecoveryAttempt = 0;
      }
      return retry;
    }).catch(() => {
      this.definitionRecoveryAttempt += 1;
      return true;
    }).then((retry) => {
      if (this.activeDefinitionRecovery === recovery) {
        this.activeDefinitionRecovery = undefined;
      }
      if (this.definitionRecoveryRerunRequested) {
        this.definitionRecoveryRerunRequested = false;
        this.scheduleActiveDefinitionRecovery(true);
      } else if (retry) {
        this.scheduleActiveDefinitionRecovery(false);
      }
    });
    this.activeDefinitionRecovery = recovery;
    return recovery;
  }

  private async recoverActiveDefinitionsOnce(): Promise<boolean> {
    const prefixes = this.definitionResolvers.map((registration) => registration.flowTypePrefix);
    if (prefixes.length === 0) {
      return false;
    }
    let cursor: string | undefined;
    let retry = false;
    do {
      const sessions = await this.db.flowSession.findMany({
        where: {
          runtimeBindingId: this.runtimeBindingId,
          status: FlowSessionStatus.ACTIVE,
          OR: prefixes.map((prefix) => ({ flowType: { startsWith: prefix } }))
        },
        orderBy: { id: 'asc' },
        take: DEFAULT_ACTIVE_DEFINITION_RECOVERY_LIMIT,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {})
      });
      for (const session of sessions) {
        try {
          await this.resolveDefinitionForSnapshot(flowSessionSnapshot(session));
        } catch {
          retry = true;
        }
      }
      cursor = sessions.at(-1)?.id;
      if (sessions.length < DEFAULT_ACTIVE_DEFINITION_RECOVERY_LIMIT) {
        break;
      }
    } while (cursor);
    return retry;
  }

  private scheduleRegisteredFlowRecovery(flowType: string, immediate: boolean): void {
    if (!this.transportReady || this.scheduledRegisteredFlowRecoveries.has(flowType)) {
      return;
    }
    this.scheduledRegisteredFlowRecoveries.add(flowType);
    const attempt = this.registeredFlowRecoveryAttempts.get(flowType) ?? 0;
    const delayMs = immediate
      ? 0
      : REGISTERED_FLOW_RECOVERY_RETRY_DELAYS_MS[
          Math.min(Math.max(0, attempt - 1), REGISTERED_FLOW_RECOVERY_RETRY_DELAYS_MS.length - 1)
        ]!;
    const run = () => {
      void this.runRegisteredFlowRecovery(flowType);
    };
    if (delayMs === 0) {
      queueMicrotask(run);
      return;
    }
    const timer = setTimeout(run, delayMs);
    timer.unref?.();
  }

  private async runRegisteredFlowRecovery(flowType: string): Promise<void> {
    let retry = false;
    try {
      const definition = this.definitions.get(flowType);
      if (!definition) {
        return;
      }
      const active = await this.recoverActiveStepPrompts({
        flowType,
        limit: DEFAULT_ACTIVE_PROMPT_RECOVERY_LIMIT
      });
      retry = active.failed > 0
        || active.skipped > 0
        || active.discovered >= DEFAULT_ACTIVE_PROMPT_RECOVERY_LIMIT;
      for (const step of Object.values(definition.steps)) {
        if (!usesManagedPrompt(step)) {
          continue;
        }
        const purpose = flowStepPromptPurpose(flowType, step.id);
        const backLocked = await this.recoverBackPromptLocks({
          purpose,
          limit: DEFAULT_ACTIVE_PROMPT_RECOVERY_LIMIT
        });
        retry ||= backLocked.failed > 0
          || backLocked.discovered >= DEFAULT_ACTIVE_PROMPT_RECOVERY_LIMIT;
        if (!this.promptPurposeSupportsRecovery(purpose)) {
          continue;
        }
        const locked = await this.recoverLockedPromptLocks({
          purpose,
          limit: DEFAULT_ACTIVE_PROMPT_RECOVERY_LIMIT
        });
        retry ||= locked.failed > 0
          || locked.discovered > locked.handled
          || locked.discovered >= DEFAULT_ACTIVE_PROMPT_RECOVERY_LIMIT;
      }
    } catch {
      retry = true;
    } finally {
      this.scheduledRegisteredFlowRecoveries.delete(flowType);
      if (retry) {
        this.registeredFlowRecoveryAttempts.set(
          flowType,
          (this.registeredFlowRecoveryAttempts.get(flowType) ?? 0) + 1
        );
        this.scheduleRegisteredFlowRecovery(flowType, false);
      } else {
        this.registeredFlowRecoveryAttempts.delete(flowType);
      }
    }
  }

  async portablePrivatePrompt(session: FlowSession): Promise<boolean> {
    if (!session.ownerPluginId || !session.unitId) return false;
    const state = parseFlowState(session.stateJson);
    if (assistantFlowOwner(state.data)) return false;
    const definition = await this.resolveDefinitionForSnapshot(flowSessionSnapshot(session));
    const owner = definition && (this.flowTypeOwners.get(definition.flowType) ?? this.resolvedOwners.get(definition));
    if (owner !== session.ownerPluginId || !definition?.crewContinuation || !definition.steps[state.currentStepId]
      || definition.context === 'group' || definition.unitDisambiguation || definition.completionAction || definition.completionOutput
      || Object.values(definition.steps).some(step => step.introduction || step.promptSendOptionsForState)) return false;
    if (!session.commandConversationId) return true;
    const conversation = await new CommandConversationService(this.db).load(session.commandConversationId, session.runtimeBindingId);
    return conversation?.actorIdentityId === session.identityId && conversation.policy.kind === 'guided'
      && conversation.policy.conversationAudience === 'requester' && conversation.policy.resultAudience === 'requester';
  }

  private resolveDefinitionForSnapshot(
    session: FlowSessionSnapshot
  ): Promise<FlowDefinition | undefined> {
    const registered = this.definitions.get(session.flowType);
    if (registered) {
      return Promise.resolve(registered);
    }
    const resolver = this.definitionResolvers.find((registration) => (
      session.flowType.startsWith(registration.flowTypePrefix)
    ));
    if (!resolver) {
      return Promise.resolve(undefined);
    }
    const inFlight = this.definitionResolutions.get(session.flowType);
    if (inFlight) {
      return inFlight;
    }
    const resolution = Promise.resolve().then(() => resolver.resolve(session)).then((definition) => {
      if (!definition) {
        return undefined;
      }
      if (definition.flowType !== session.flowType) {
        throw new Error(
          `Flow definition resolver "${resolver.ownerId}" returned flow type `
          + `"${definition.flowType}" for persisted flow type "${session.flowType}".`
        );
      }
      const concurrentlyRegistered = this.definitions.get(session.flowType);
      if (concurrentlyRegistered) {
        return concurrentlyRegistered;
      }
      this.register(definition);
      return definition;
    }).finally(() => {
      if (this.definitionResolutions.get(session.flowType) === resolution) {
        this.definitionResolutions.delete(session.flowType);
      }
    });
    this.definitionResolutions.set(session.flowType, resolution);
    return resolution;
  }

  private async definitionForSession(
    session: {
      id: string;
      flowType: string;
      chatId: string;
      identityId: string;
      unitId?: string | null | undefined;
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
      unitId?: string | null | undefined;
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
        ...(session.unitId ? { unitId: session.unitId } : {})
      },
      ...(input.message ? { message: input.message } : {}),
      ...(input.actor ? { actor: input.actor } : {}),
      ...(input.definition ? { definition: input.definition } : {})
    });
    return scoped ?? input.definition?.t ?? input.fallback ?? this.fallbackT;
  }

  /** An assistant task's prompt speaks the task's language: its requester in its scope. */
  private async translatorForPromptSubject(prompt: { subjectType: string | null; subjectId: string | null }): Promise<TranslateFn | undefined> {
    if (prompt.subjectType !== 'AssistantTask' || !prompt.subjectId) return undefined;
    const run = await this.workflowRuns.get(prompt.subjectId);
    if (!run || run.state.kind !== 'assistant') return undefined;
    const principal = run.state.principal;
    return this.resolveSessionTranslator?.({ session: { id: run.id, flowType: 'assistant', chatId: principal.chatId,
      identityId: principal.actorIdentityId, unitId: principal.unitId } });
  }

  private async translatorForPromptSession(flowSessionId: string): Promise<TranslateFn | undefined> {
    const session = await this.db.flowSession.findUnique({
      where: { id: flowSessionId },
      select: {
        id: true,
        flowType: true,
        chatId: true,
        identityId: true,
        unitId: true
      }
    });
    if (!session) {
      return undefined;
    }
    return this.tForSession(session, {
      definition: this.definitions.get(session.flowType),
      fallback: this.fallbackT
    });
  }

  private async expireSession(
    session: Pick<FlowSession, 'id' | 'runtimeBindingId' | 'identityId' | 'conversationContext' | 'stateJson' | 'expiresAt'> & { ownerPluginId?: string | null | undefined },
    chatId: string,
    t: TranslateFn | undefined
  ): Promise<boolean> {
    const mayNotify = !this.privateContinuationAccess
      || await this.privateContinuationAccess(session.id, chatId, session.identityId).catch(() => false);
    const expired = await this.db.$transaction(async (transaction) => {
      const updated = await transaction.flowSession.updateMany({
        where: {
          id: session.id,
          runtimeBindingId: this.runtimeBindingId,
          status: FlowSessionStatus.ACTIVE,
          expiresAt: session.expiresAt,
          stateJson: { equals: session.stateJson as Prisma.InputJsonValue }
        },
        data: { status: FlowSessionStatus.EXPIRED }
      });
      if (updated.count !== 1) {
        return false;
      }
      await transaction.flowPrompt.updateMany({
        where: {
          flowSessionId: session.id,
          status: {
            in: [
              FlowPromptStatus.PENDING_DELIVERY,
              FlowPromptStatus.OPEN,
              FlowPromptStatus.LOCKED
            ]
          }
        },
        data: { status: FlowPromptStatus.EXPIRED }
      });
      return true;
    });
    if (!expired || !mayNotify || session.ownerPluginId) return expired;
    const expiredState = parseFlowState(session.stateJson);
    // Nobody asked for an automatic flow whose first question never reached them: "the flow expired" would be news
    // of something they never saw, so it ends quietly.
    if (expiredState.initialPromptDelivery?.status === 'pending' && !await this.personInvokedFlow(session.id)) {
      return true;
    }
    const notice = await this.flowExpiryNotice(session, (t ?? this.fallbackT)('core.flow.expired'));
    const sent = await this.transport.sendText(
      chatId,
      notice.text,
      flowSendTextOptions(expiredState, notice.mentionedWids)
    );
    await this.applyPrivateDeliveryFallbackResult(session.id, sent);
    return true;
  }

  private async cancelUnpreparedSession(
    session: Pick<FlowSession, 'id' | 'chatId' | 'identityId' | 'conversationContext'>,
    definition: FlowDefinition,
    state: FlowState,
    transport: TransportAdapter
  ): Promise<boolean> {
    const delivery = currentStepPromptDelivery(state);
    if (!delivery || (delivery.status !== 'preparing' && delivery.status !== 'preparation-failed')) {
      return false;
    }
    const failedState = withPromptDeliveryStatus(state, 'preparation-failed', randomUUID());
    if (!await this.compareAndSetFlowState(session.id, state, failedState)) {
      return false;
    }

    const notice = await this.flowExpiryNotice(session, definition.t('core.flow.expired'));
    await transport.sendText(
      session.chatId,
      notice.text,
      flowSendTextOptions(
        failedState,
        notice.mentionedWids,
        `${delivery.deliveryKey}:preparation-failed`
      )
    );

    const cancelledState = withPromptDeliveryStatus(failedState, 'delivered');
    return this.cancelSessionIfActive(session.id, {
      expectedState: failedState,
      cancelledState
    });
  }

  /**
   * Whether a person asked for this flow. A flow started from their message has no external idempotency key; a plugin's
   * start has one, and was asked for only inside a command conversation, which keeps the invoking message.
   */
  private async personInvokedFlow(sessionId: string): Promise<boolean> {
    const session = await this.db.flowSession.findUnique({ where: { id: sessionId },
      select: { externalIdempotencyKey: true, commandConversationId: true } });
    if (!session) return true;
    if (!session.externalIdempotencyKey) return true;
    if (!session.commandConversationId) return false;
    const conversation = await this.commandConversations.load(session.commandConversationId, this.runtimeBindingId);
    return Boolean(conversation?.originMessageId);
  }

  private async flowExpiryNotice(
    session: Pick<FlowSession, 'identityId' | 'conversationContext'>,
    text: string
  ): Promise<{ text: string; mentionedWids: string[] }> {
    if (session.conversationContext !== ChatContext.GROUP) return { text, mentionedWids: [] };
    const address = await this.identityAddresses.resolveStableIdentityById(session.identityId).catch(() => undefined);
    const mentionWid = address?.mentionWid.trim();
    return mentionWid
      ? { text: `@${mentionWid.split('@')[0]} ${text}`, mentionedWids: [mentionWid] }
      : { text, mentionedWids: [] };
  }

  private deliverStepPrompt(
    session: PromptSession,
    definition: FlowDefinition,
    step: FlowStep,
    state: FlowState,
    transport: TransportAdapter,
    recovering: boolean
  ): Promise<StepPromptDeliveryResult> {
    const existing = this.sessionStepPromptDeliveries.get(session.id);
    if (existing) {
      return existing;
    }
    const delivery = this.deliverStepPromptOnce(
      session,
      definition,
      step,
      state,
      transport,
      recovering
    ).finally(() => {
      if (this.sessionStepPromptDeliveries.get(session.id) === delivery) {
        this.sessionStepPromptDeliveries.delete(session.id);
      }
    });
    this.sessionStepPromptDeliveries.set(session.id, delivery);
    return delivery;
  }

  private async deliverStepPromptOnce(
    session: PromptSession,
    definition: FlowDefinition,
    step: FlowStep,
    state: FlowState,
    transport: TransportAdapter,
    recovering: boolean
  ): Promise<StepPromptDeliveryResult> {
    const delivery = currentStepPromptDelivery(state);
    if (!delivery || delivery.status === 'delivered' || (this.privateContinuationAccess
      && !await this.privateContinuationAccess(session.id, session.chatId, session.identityId))) {
      return { status: 'skipped' };
    }

    this.dispatchingPromptSessions.add(session.id);
    try {
      let dispatchingState = withPromptDeliveryStatus(state, 'dispatching', randomUUID());
      if (step.kind !== 'choice' && step.promptMessageForState && !dispatchingState.promptDelivery!.resolvedMessage) {
        const { replyChoices, ...message } = await step.promptMessageForState(state);
        dispatchingState.promptDelivery!.resolvedMessage = resolvedTemplateMessageSchema.parse({ ...message,
          text: renderStepPrompt({ ...step, prompt: message.text }, definition.t, canNavigateBack(state), state) });
        if (step.kind === 'text' && replyChoices?.length && !assistantFlowOwner(state.data)) {
          dispatchingState.promptDelivery!.replyChoices = textReplyChoicesSchema.parse(replyChoices);
        }
      }
      const deliveryState = dispatchingState.promptDelivery!;
      // A dispatch in progress before paging was introduced may already have sent its original poll.
      if (delivery.status !== 'dispatching' && deliveryState.menuPage === undefined && (step.kind === 'choice' || deliveryState.replyChoices?.length) &&
          !assistantFlowOwner(state.data) && /@(?:c\.us|lid|s\.whatsapp\.net)$/.test(session.chatId) &&
          (step.maxSelections ?? 1) === 1 && !step.carousel && !optionImageCards(step, definition.t, state) &&
          menuOptions(step, dispatchingState, definition.t).length > 10) {
        deliveryState.menuPage = 0;
      }
      if (!await this.compareAndSetFlowState(session.id, state, dispatchingState)) {
        return { status: 'skipped' };
      }

      const conversationId = typeof dispatchingState.data.__commandConversationId === 'string' ? dispatchingState.data.__commandConversationId : undefined;
      if (conversationId && !assistantFlowOwner(dispatchingState.data)) {
        const conversations = new CommandConversationService(this.db);
        const conversation = await conversations.load(conversationId, this.runtimeBindingId);
        if (!conversation) throw new Error('Flow command conversation is unavailable.');
        const key = currentStepPromptDelivery(dispatchingState)?.deliveryKey;
        if (!key) throw new Error('Classified prompts require a durable delivery key.');
        const chatId = await conversations.question(conversation, key);
        if (session.chatId !== chatId && !chatId.endsWith('@g.us')) {
          const active = await this.findActivePrivateFlow(session.identityId, { unexpiredOnly: true });
          if (active && active.id !== session.id) throw new ActivePrivateFlowConflictError(active.id);
        }
        await conversations.beforePrivateDelivery(conversation, chatId, transport, definition.t);
        if (session.chatId !== chatId) {
          const conversationContext = chatId.endsWith('@g.us') ? 'GROUP' : 'PRIVATE';
          const update = { where: { id: session.id }, data: { chatId, conversationChatId: chatId, conversationContext } } as const;
          if (this.privateContinuationAccess && conversationContext === 'PRIVATE') {
            await this.db.$transaction(async tx => {
              await lockPrivateFlowRecipient(tx, this.runtimeBindingId, session.identityId);
              const active = await tx.flowSession.findFirst({ where: { id: { not: session.id },
                runtimeBindingId: this.runtimeBindingId, identityId: session.identityId, conversationContext: 'PRIVATE',
                status: 'ACTIVE', expiresAt: { gt: new Date() } }, select: { id: true } });
              if (active) throw new ActivePrivateFlowConflictError(active.id);
              await tx.flowSession.update(update);
            });
          } else {
            await this.db.flowSession.update(update);
          }
          session = { ...session, chatId };
        }
      }

      const canUseNative = transport.sendNativePrompt && /@(?:c\.us|lid|s\.whatsapp\.net)$/.test(session.chatId)
        && !assistantFlowOwner(state.data) && !step.promptMessageForState && !step.promptSendOptionsForState && !step.mentionedWidsForState;
      const authoredPrompt = Boolean(session.ownerPluginId || this.flowTypeOwners.has(definition.flowType));
      const nativeControls = canUseNative ? await this.prompts.readNativeControlPolicy() : DEFAULT_NATIVE_CONTROL_POLICY;
      // The engine decides how to ask for a confirmation: a tap wherever a native button can be sent, else typed CONFIRM.
      if (step.kind === 'confirmation' && !dispatchingState.promptDelivery!.confirmationMode) {
        const eligible = canUseNative && nativeControls.confirmation && nativeFlowPrompt({ binding: this.runtimeBindingId, spec: { kind: 'confirm' },
          question: step.promptForState?.(state) ?? step.prompt, authoredPrompt, options: [{ id: 'confirm', number: 1, label: definition.t('core.flow.native.confirm') }], t: definition.t });
        const next: FlowState = { ...dispatchingState, promptDelivery: { ...dispatchingState.promptDelivery!, confirmationMode: eligible ? 'tap' : 'typed' } };
        if (!await this.compareAndSetFlowState(session.id, dispatchingState, next)) return { status: 'skipped' };
        dispatchingState = next;
      }
      // Several questions in a row that every answer leads to are sent as one native form. The decision is recorded
      // once per delivery, so a retried delivery sends the same thing.
      const deliveryKey = dispatchingState.promptDelivery!.deliveryKey;
      if (step.kind === 'choice' && !recordedFormBundle(dispatchingState, deliveryKey)) {
        // A prompt that may fall back to a group cannot be a form, which only private chats show.
        const planned = canUseNative && nativeControls.form && !flowPrivateDeliveryFallback(dispatchingState)
          ? await planFormBundle(definition, dispatchingState).catch(() => undefined) : undefined;
        const sendable = planned && nativeFlowPrompt({ binding: this.runtimeBindingId, spec: { kind: 'form', fields: planned.fields },
          question: formBundleQuestion(definition.t, dispatchingState, authoredPrompt ? planned.fields[0]!.label : undefined),
          authoredPrompt, options: [], t: definition.t });
        const next: FlowState = { ...dispatchingState, data: { ...dispatchingState.data,
          [FORM_BUNDLE_DATA_KEY]: sendable ? { deliveryKey, ...planned } : { deliveryKey, stepIds: [], fields: [], shown: [] } } };
        if (!await this.compareAndSetFlowState(session.id, dispatchingState, next)) return { status: 'skipped' };
        dispatchingState = next;
      }
      if (step.kind === 'form' && dispatchingState.formDraft?.stepId !== step.id) {
        const fields = flowFormFieldsSchema.parse(step.fields);
        const native = canUseNative && nativeControls.form && nativeFlowPrompt({ binding: this.runtimeBindingId, spec: { kind: 'form', fields },
            question: step.promptForState?.(state) ?? step.prompt, authoredPrompt, options: [], t: definition.t });
        const next: FlowState = { ...dispatchingState, formDraft: { stepId: step.id, fields, cursor: 0, answers: {}, mode: native ? 'native' : 'text' } };
        if (!await this.compareAndSetFlowState(session.id, dispatchingState, next)) return { status: 'skipped' };
        dispatchingState = next;
      }
      if (step.introduction && !assistantFlowOwner(state.data)) {
        if (dispatchingState.promptDelivery!.introduction === undefined) {
          const declared = typeof step.introduction === 'function' ? step.introduction(dispatchingState) : step.introduction;
          const next = { ...dispatchingState, promptDelivery: { ...dispatchingState.promptDelivery!, introduction: declared ? flowOutputSchema.parse(declared) : null } };
          if (!await this.compareAndSetFlowState(session.id, dispatchingState, next)) return { status: 'skipped' };
          dispatchingState = next;
        }
        const output = dispatchingState.promptDelivery!.introduction;
        if (output) {
          const owner = await this.db.flowSession.findUniqueOrThrow({ where: { id: session.id }, select: { ownerPluginId: true } });
          if (!owner.ownerPluginId) throw new Error('Flow output owner unavailable.');
          await sendFlowOutput({ db: this.db, binding: this.runtimeBindingId, key: dispatchingState.promptDelivery!.deliveryKey + '/intro',
            owner: owner.ownerPluginId, output, chatId: session.chatId, stores: this.flowMediaStores, transport });
        }
      }
      const outboundState = await this.ensureDirectStepPrefaceDelivered(
        session,
        step,
        dispatchingState,
        transport
      );
      if (currentStepPromptDelivery(outboundState)?.status === 'delivered') {
        return { status: 'already-delivered' };
      }
      const sent = await this.sendStep(
        session,
        definition,
        step,
        outboundState,
        transport
      );
      // The outbound operation already succeeded. A failed acknowledgement
      // leaves the durable dispatching marker in place and must surface as a
      // recovery failure; the same stable part keys make its replay safe.
      const acknowledged = await this.markStepPromptDelivered(
        session.id,
        outboundState
      ).catch(() => false);
      if (!acknowledged && !await this.sessionStepPromptIsDelivered(session.id)) {
        throw new Error(
          `Flow session ${session.id} prompt delivery could not be durably acknowledged.`
        );
      }
      return {
        status: recovering && step.kind === 'choice' && !sent.deliveryCompletedNow
          ? 'already-delivered'
          : 'delivered',
        ...(sent.privateDeliveryFallback ? { privateDeliveryFallback: sent.privateDeliveryFallback } : {})
      };
    } catch (error) {
      if (isNativePresentationRefusedError(error)) {
        await this.leaveRefusedNativeMode(session.id, step).catch((failure: unknown) => {
          logger.warn({ error: failure, flowSessionId: session.id }, 'Could not leave a refused native flow mode');
        });
      }
      // The dispatching state and delivery key are durable. Attach a live
      // retry to that record too, so a transient failure on any later step
      // does not require a process restart before the prompt is replayed.
      this.scheduleRegisteredFlowRecovery(definition.flowType, false);
      throw error;
    } finally {
      this.dispatchingPromptSessions.delete(session.id);
    }
  }

  /**
   * WhatsApp refused this step's native form or tap confirmation before sending it. The step keeps its
   * delivery key and continues in the typed mode it has without native controls; the scheduled recovery
   * sends it. The never-sent prompt is cancelled in the same transaction so nothing replays it.
   */
  private async leaveRefusedNativeMode(sessionId: string, step: FlowStep): Promise<void> {
    const session = await this.db.flowSession.findUnique({ where: { id: sessionId }, select: { status: true, stateJson: true } });
    if (session?.status !== FlowSessionStatus.ACTIVE) return;
    const state = parseFlowState(session.stateJson);
    const delivery = currentStepPromptDelivery(state);
    if (!delivery || state.currentStepId !== step.id) return;
    let next: FlowState;
    const bundle = step.kind === 'choice' ? currentFormBundle(state, delivery.deliveryKey) : undefined;
    if (step.kind === 'form' && state.formDraft?.stepId === step.id && state.formDraft.mode === 'native') {
      next = { ...state, formDraft: { ...state.formDraft, mode: 'text' } };
    } else if (step.kind === 'confirmation' && delivery.confirmationMode === 'tap') {
      next = { ...state, promptDelivery: { ...state.promptDelivery!, confirmationMode: 'typed' } };
    } else if (bundle) {
      // Its questions are asked one at a time. A choice prompt needs a delivery key of its own, so a new delivery
      // replaces the refused one; the introduction already went out.
      const fresh = withNewPromptDelivery(withoutFormBundle(state, bundle.stepIds), 'pending');
      next = { ...fresh, promptDelivery: { ...fresh.promptDelivery!, introduction: null } };
    } else {
      return;
    }
    await this.db.$transaction(async (transaction) => {
      const cancelled = await transaction.flowPrompt.updateMany({
        where: { flowSessionId: sessionId, deliveryKey: delivery.deliveryKey, status: FlowPromptStatus.PENDING_DELIVERY, deliveryCompletedAt: null },
        data: { status: FlowPromptStatus.CANCELLED }
      });
      const updated = await transaction.flowSession.updateMany({
        where: { id: sessionId, status: FlowSessionStatus.ACTIVE, stateJson: { equals: state as unknown as Prisma.InputJsonValue } },
        data: { stateJson: next as unknown as Prisma.InputJsonValue }
      });
      if (cancelled.count !== 1 || updated.count !== 1) throw new Error('The refused native step changed concurrently.');
    });
    logger.warn({ flowSessionId: sessionId, stepId: step.id }, 'WhatsApp refused a native flow control; continuing the step as typed replies');
  }

  private async ensureDirectStepPrefaceDelivered(
    session: { id: string; chatId: string },
    step: FlowStep,
    state: FlowState,
    transport: TransportAdapter
  ): Promise<FlowState> {
    const delivery = currentStepPromptDelivery(state);
    if (
      assistantFlowOwner(state.data) || step.kind === 'choice'
      || !delivery?.prefaceText
      || delivery.prefaceDeliveredAt
    ) {
      return state;
    }
    const idempotencyKey = transportIdempotencyKeyForPart(
      delivery.deliveryKey,
      'preface'
    );
    if (!idempotencyKey) {
      throw new Error(`Flow session ${session.id} preface has no durable delivery key.`);
    }

    const sent = await transport.sendText(session.chatId, delivery.prefaceText, {
      ...delivery.prefaceMentions,
      idempotencyKey,
      requiredRemoteChatId: session.chatId
    });
    const receiptState = withPromptPrefaceReceipt(state, sent.messageId);
    if (await this.compareAndSetFlowState(session.id, state, receiptState)) {
      return receiptState;
    }

    const persisted = await this.db.flowSession.findUnique({
      where: { id: session.id }
    });
    if (!persisted || persisted.runtimeBindingId !== this.runtimeBindingId) {
      throw new Error(`Flow session ${session.id} disappeared while acknowledging its preface.`);
    }
    const persistedState = parseFlowState(persisted.stateJson);
    const persistedDelivery = currentStepPromptDelivery(persistedState);
    if (
      persistedDelivery?.deliveryKey === delivery.deliveryKey
      && persistedDelivery.prefaceDeliveredAt
    ) {
      return persistedState;
    }
    throw new Error(
      `Flow session ${session.id} preface delivery could not be durably acknowledged.`
    );
  }

  private async compareAndSetFlowState(
    flowSessionId: string,
    expected: FlowState,
    next: FlowState
  ): Promise<boolean> {
    const delegate = this.db.flowSession as unknown as {
      updateMany?: ((input: unknown) => Promise<{ count: number }>) | undefined;
      update: (input: unknown) => Promise<unknown>;
    };
    if (typeof delegate.updateMany !== 'function') {
      await delegate.update({
        where: { id: flowSessionId },
        data: { stateJson: next as unknown as Prisma.InputJsonValue }
      });
      return true;
    }
    const updated = await delegate.updateMany({
      where: {
        id: flowSessionId,
        status: FlowSessionStatus.ACTIVE,
        stateJson: { equals: expected as unknown as Prisma.InputJsonValue }
      },
      data: { stateJson: next as unknown as Prisma.InputJsonValue }
    });
    return updated.count === 1;
  }

  private markStepPromptDelivered(flowSessionId: string, dispatchingState: FlowState): Promise<boolean> {
    return this.compareAndSetFlowState(
      flowSessionId,
      dispatchingState,
      withDeliveredStepPromptState(dispatchingState)
    );
  }

  private async sendStep(
    session: PromptSession,
    definition: FlowDefinition,
    step: FlowStep,
    state: FlowState,
    transport: TransportAdapter = this.transport
  ): Promise<StepSendResult> {
    const conversationId = typeof state.data.__commandConversationId === 'string' ? state.data.__commandConversationId : undefined;
    step = flowStepForState(step, state);
    const frozenMessage = currentStepPromptDelivery(state)?.resolvedMessage;
    const message = frozenMessage ?? await step.promptMessageForState?.(state);
    const question = message?.text ?? step.promptForState?.(state) ?? step.prompt;
    const draft = step.kind === 'form' ? state.formDraft : undefined;
    const authoredPrompt = Boolean(session.ownerPluginId || this.flowTypeOwners.has(definition.flowType));
    const prompt = draft?.mode === 'text' ? [question, formFieldPrompt(draft, authoredPrompt ? undefined : definition.t)].join('\n\n') : question;
    const mentionedWids = [...new Set([...(step.mentionedWidsForState?.(state) ?? []), ...(message?.mentionedWids ?? [])])];
    const stepSendOptions = step.promptSendOptionsForState?.(state);
    const promptSendOptions = message?.inlineMentions || message?.mentionAll || message?.groupMentions?.length ? { ...stepSendOptions,
      ...(message.inlineMentions ? { inlineMentions: true } : {}),
      ...(message.mentionAll ? { mentionAll: true } : {}),
      ...(message.groupMentions?.length ? { groupMentions: message.groupMentions } : {}) } : stepSendOptions;
    if (step.kind === 'choice' && message && (message.mentionedWids?.length || message.mentionAll || message.groupMentions?.length)) {
      throw new Error('Native poll titles do not support mention templates.');
    }
    const promptDelivery = currentStepPromptDelivery(state);
    const deliveryKey = promptDelivery?.deliveryKey;
    const nativeConfirm = step.kind === 'confirmation' && promptDelivery?.confirmationMode === 'tap';
    const bundle = step.kind === 'choice' ? currentFormBundle(state, deliveryKey) : undefined;
    const textReplies = step.kind === 'text' ? promptDelivery?.replyChoices : undefined;
    // A text or confirmation step's controls (Keep, Skip, Back) go out as native buttons under the plugin's prompt.
    // Where buttons can't be shown the prompt is sent as the plugin wrote it: /skip, /keep and /back still work.
    const textControls = step.kind !== 'choice' && step.kind !== 'form' && !textReplies?.length &&
      Boolean(transport.sendNativePrompt) && /@(?:c\.us|lid|s\.whatsapp\.net)$/.test(session.chatId) && !assistantFlowOwner(state.data)
      ? (step.kind === 'text' ? textControlOptions(step, state, definition.t) : canNavigateBack(state) ? [backFlowPromptOption(definition.t)] : [])
      : [];
    const textWithBack = textControls.length > 0;
    const menu = pageOptions(step, state, definition.t,
      step.kind === 'choice' || textReplies?.length ? menuOptions(step, state, definition.t) : [], authoredPrompt);
    if (step.kind === 'choice' || nativeConfirm || draft?.mode === 'native' || textWithBack || textReplies?.length) {
      const privateDeliveryFallback = flowPrivateDeliveryFallback(state);
      const questionSendOptions: SendTextOptions | undefined = promptSendOptions || deliveryKey
        ? {
            ...(promptSendOptions ?? {}),
            ...(deliveryKey ? { idempotencyKey: deliveryKey } : {})
          }
        : undefined;
      const promptResult = await this.promptChoice({
        purpose: flowStepPromptPurpose(definition.flowType, step.id),
        flowSessionId: session.id,
        ...(conversationId ? { commandConversationId: conversationId } : {}),
        stepId: step.id,
        subjectType: runtimeBoundPromptSubjectType({
          runtimeBindingId: this.runtimeBindingId,
          subjectType: 'FlowSession'
        }),
        subjectId: session.id,
        authoredPrompt,
        ...(step.kind === 'text' ? { nativeOnlyControls: true } : {}),
        question: bundle
          ? formBundleQuestion(definition.t, state, authoredPrompt ? bundle.fields[0]!.label : undefined)
          : prompt + menu.suffix,
        ...(bundle ? { nativeSpec: { kind: 'form' as const, fields: bundle.fields } } : {}),
        ...(!bundle && step.kind === 'choice' && (step.carousel ?? optionImageCards(step, definition.t, state))
          ? { nativeSpec: { kind: 'carousel' as const, cards: step.carousel?.cards ?? optionImageCards(step, definition.t, state)! } } : {}),
        ...(nativeConfirm ? { nativeSpec: { kind: 'confirm' as const } } : {}),
        ...(draft?.mode === 'native' ? { nativeSpec: { kind: 'form' as const, fields: draft.fields } } : {}),
        ...(step.kind === 'choice' && promptDelivery?.prefaceText ? { prefaceText: promptDelivery.prefaceText, prefaceMentions: promptDelivery.prefaceMentions } : {}),
        options: nativeConfirm ? [{ id: 'confirm', label: definition.t('core.flow.native.confirm') },
          ...(canNavigateBack(state) ? [backFlowPromptOption(definition.t)] : [])]
          : draft?.mode === 'native' || bundle ? [{ id: 'submit', label: definition.t('core.flow.native.submit') }]
          : textWithBack ? textControls : menu.options,
        recipientWids: [session.chatId],
        ...(questionSendOptions ? { questionSendOptions } : {}),
        ...(mentionedWids.length ? { mentionedWids } : {}),
        ...((step.kind === 'choice' || textWithBack || textReplies?.length) && !nativeConfirm && privateDeliveryFallback ? { privateDeliveryFallback } : {}),
        eligibleVoterIdentityIds: [session.identityId],
        ...(textReplies?.length ? { announceLock: false } : {}),
        selectionRule: !bundle && (step.maxSelections ?? 1) > 1 ? PollSelectionRule.MULTIPLE : PollSelectionRule.SINGLE,
        minSelections: bundle ? 1 : step.navigation?.skip && (step.maxSelections ?? 1) === 1 ? 1 : step.minSelections,
        maxSelections: bundle ? 1 : step.maxSelections,
        expiresAt: session.expiresAt,
        t: definition.t
      }, transport);
      const fallback = await this.applyPrivateDeliveryFallbackResult(session.id, promptResult);
      return {
        deliveryCompletedNow: promptResult.deliveryCompletedNow,
        ...(fallback ? { privateDeliveryFallback: fallback } : {})
      };
    }

    if (assistantFlowOwner(state.data)) {
      await this.assertAssistantWorkflow(assistantFlowOwner(state.data)!);
      return { deliveryCompletedNow: true };
    }
    const directPromptKey = promptDelivery?.prefaceText
      ? transportIdempotencyKeyForPart(deliveryKey, 'prompt')
      : deliveryKey;
    const directPromptOptions = {
      ...promptSendOptions,
      ...flowSendTextOptions(state, [...new Set([...mentionedWids, ...(promptSendOptions?.mentionedWids ?? [])])], directPromptKey)
    };
    const sent = await transport.sendText(
      session.chatId,
      draft?.mode === 'text' ? prompt : frozenMessage?.text ?? renderStepPrompt({ ...step, prompt }, definition.t, canNavigateBack(state), state),
      promptDelivery?.prefaceText
        ? {
            ...(directPromptOptions ?? {}),
            requiredRemoteChatId: session.chatId
          }
        : directPromptOptions
    );
    const fallback = await this.applyPrivateDeliveryFallbackResult(session.id, sent);
    return {
      deliveryCompletedNow: true,
      ...(fallback ? { privateDeliveryFallback: fallback } : {})
    };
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

  private schedulePromptLockRetry(
    lock: FlowPromptLock,
    transport: TransportAdapter,
    retryDelaysMs: readonly number[] | undefined
  ): void {
    if (this.promptLockRetryTimers.has(lock.flowPromptId)) {
      return;
    }
    const delays = normalizedPromptLockRetryDelays(retryDelaysMs);
    const attempt = this.promptLockRetryAttempts.get(lock.flowPromptId) ?? 0;
    const delayMs = delays[Math.min(attempt, delays.length - 1)]!;
    const timer = setTimeout(() => {
      this.promptLockRetryTimers.delete(lock.flowPromptId);
      void this.retryPromptLock(lock.flowPromptId, transport, delays);
    }, delayMs);
    timer.unref?.();
    this.promptLockRetryTimers.set(lock.flowPromptId, timer);
  }

  private async recoverPromptPurpose(purpose: string): Promise<void> {
    if (!this.transportReady) {
      return;
    }
    try {
      await this.recoverLockedPromptLocks({ purpose });
    } catch {
      const timer = setTimeout(() => {
        void this.recoverPromptPurpose(purpose);
      }, DEFAULT_PROMPT_LOCK_RETRY_DELAYS_MS[0]);
      timer.unref?.();
    }
  }

  private async retryPromptLock(
    flowPromptId: string,
    transport: TransportAdapter,
    retryDelaysMs: readonly number[]
  ): Promise<void> {
    const persisted = await this.getLockedPromptLock(flowPromptId).catch(() => undefined);
    if (!persisted) {
      this.promptLockRetryAttempts.delete(flowPromptId);
      return;
    }
    try {
      await this.dispatchPromptLockForRecovery(persisted, transport);
      const stillLocked = await this.getLockedPromptLock(flowPromptId).catch(() => persisted);
      if (!stillLocked) {
        this.promptLockRetryAttempts.delete(flowPromptId);
        return;
      }
    } catch {
      // The persisted lock is the retry record. Keep retrying until its handler acknowledges it.
    }
    this.promptLockRetryAttempts.set(flowPromptId, (this.promptLockRetryAttempts.get(flowPromptId) ?? 0) + 1);
    this.schedulePromptLockRetry(persisted, transport, retryDelaysMs);
  }

  private clearPromptLockRetry(flowPromptId: string): void {
    const timer = this.promptLockRetryTimers.get(flowPromptId);
    if (timer) {
      clearTimeout(timer);
      this.promptLockRetryTimers.delete(flowPromptId);
    }
    this.promptLockRetryAttempts.delete(flowPromptId);
  }

  private promptPurposeSupportsRecovery(purpose: string): boolean {
    const registrations = this.promptHandlers.get(purpose) ?? [];
    return registrations.length === 0
      || registrations.every((registration) => registration.options.recoverLocked === true);
  }
}

type AnswerCorrection = boolean | { reply: string };

type BackNavigationSource =
  | { kind: 'edit'; index: number; message: NormalizedMessage }
  | { kind: 'slash' }
  | { kind: 'locked'; flowPromptId: string; deliveryKey: string };

interface BackPromptLockRecoveryResult extends FlowPromptLockRecoveryResult {
  skipped: number;
}

interface BackPromptRecoveryCandidate {
  id: string;
  purpose: string;
  flowSessionId: string | null;
  stepId: string | null;
  subjectType: string | null;
  subjectId: string | null;
  deliveryKey: string | null;
  lockedOptionIdsJson: Prisma.JsonValue | null;
  lockedByIdentityId: string | null;
}

class BackNavigationConflictError extends Error {
  constructor() {
    super('The flow navigation state changed before Go back could be applied.');
    this.name = 'BackNavigationConflictError';
  }
}

const DEFAULT_PROMPT_LOCK_RETRY_DELAYS_MS = [1_000, 10_000, 60_000] as const;
const REGISTERED_FLOW_RECOVERY_RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 60_000] as const;
const DEFINITION_RECOVERY_RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 60_000] as const;
const DEFAULT_ACTIVE_PROMPT_RECOVERY_LIMIT = 100;
const DEFAULT_ACTIVE_DEFINITION_RECOVERY_LIMIT = 100;

type StepPromptDeliveryResult = {
  status: 'delivered' | 'already-delivered' | 'skipped';
  privateDeliveryFallback?: PrivateDeliveryFallbackResult | undefined;
};

interface StepSendResult {
  deliveryCompletedNow: boolean;
  privateDeliveryFallback?: PrivateDeliveryFallbackResult | undefined;
}

function emptyFlowStepPromptRecoveryResult(): FlowStepPromptRecoveryResult {
  return {
    discovered: 0,
    recovered: 0,
    preparationCancelled: 0,
    alreadyDelivered: 0,
    skipped: 0,
    failed: 0
  };
}

function normalizedPromptLockRetryDelays(input: readonly number[] | undefined): readonly number[] {
  const normalized = (input ?? DEFAULT_PROMPT_LOCK_RETRY_DELAYS_MS)
    .filter((delay) => Number.isFinite(delay) && delay >= 0)
    .map((delay) => Math.floor(delay));
  return normalized.length > 0 ? normalized : DEFAULT_PROMPT_LOCK_RETRY_DELAYS_MS;
}

function normalizePromptRecoveryLimit(input: number | undefined): number {
  if (!Number.isSafeInteger(input) || (input ?? 0) < 1) {
    return DEFAULT_ACTIVE_PROMPT_RECOVERY_LIMIT;
  }
  return Math.min(input!, 1_000);
}

function requireExactDefinitionResolverField(field: string, value: string): string {
  if (!value || value !== value.trim()) {
    throw new Error(`Flow definition resolver ${field} must be a non-empty, trimmed string.`);
  }
  return value;
}

function parseFlowState(value: unknown): FlowState {
  const state = value as Partial<FlowState>;
  const promptDelivery = parseFlowStepPromptDelivery(state.promptDelivery);
  const initialPromptDelivery = parseFlowInitialPromptDelivery(state.initialPromptDelivery);
  const navigationStack = parseFlowNavigationStack(state.navigationStack);
  return {
    currentStepId: String(state.currentStepId ?? ''),
    history: Array.isArray(state.history) ? state.history.map(String) : [],
    ...(state.formDraft ? { formDraft: flowFormDraftSchema.parse(state.formDraft) } : {}),
    data: typeof state.data === 'object' && state.data !== null ? (state.data as Record<string, unknown>) : {},
    ...(navigationStack ? { navigationStack } : {}),
    ...(initialPromptDelivery ? { initialPromptDelivery } : {}),
    ...(promptDelivery ? { promptDelivery } : {})
  };
}

function parseFlowNavigationStack(value: unknown): FlowNavigationCheckpoint[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const checkpoints: FlowNavigationCheckpoint[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return undefined;
    }
    const record = item as Record<string, unknown>;
    if (
      typeof record.stepId !== 'string'
      || !record.stepId.trim()
      || typeof record.priorValuePresent !== 'boolean'
      || (record.priorValuePresent && !Object.prototype.hasOwnProperty.call(record, 'priorValue'))
    ) {
      return undefined;
    }
    checkpoints.push({
      stepId: record.stepId,
      ...(typeof record.inputToken === 'string' ? { inputToken: record.inputToken } : {}),
      ...(record.automatic === true ? { automatic: true } : {}),
      priorValuePresent: record.priorValuePresent,
      ...(record.priorValuePresent ? { priorValue: record.priorValue } : {})
    });
  }
  return checkpoints;
}

function withInitialPromptDelivery(state: FlowState): FlowState {
  const delivery = currentStepPromptDelivery(state);
  if (!delivery) {
    throw new Error('An initial flow prompt requires durable step delivery state.');
  }
  return {
    ...state,
    initialPromptDelivery: {
      deliveryKey: delivery.deliveryKey,
      stepId: delivery.stepId,
      status: 'pending',
      updatedAt: delivery.updatedAt
    }
  };
}

function withInitialPromptDeliveryStatus(
  state: FlowState,
  status: FlowInitialPromptDelivery['status']
): FlowState {
  const initial = state.initialPromptDelivery;
  if (!initial || initial.status === status) {
    return state;
  }
  return {
    ...state,
    initialPromptDelivery: {
      ...initial,
      status,
      updatedAt: new Date().toISOString()
    }
  };
}

const templateMentionsSchema = z.object({
  inlineMentions: z.boolean().optional(), mentionedWids: z.array(z.string().min(1)).optional(), mentionAll: z.boolean().optional(),
  groupMentions: z.array(z.object({ groupJid: z.string().min(1), groupSubject: z.string().min(1) }).strict()).optional()
}).strict();
const resolvedTemplateMessageSchema = templateMentionsSchema.extend({ text: z.string() });
const textReplyChoicesSchema = z.array(z.object({ label: z.string().trim().min(1), input: z.string().trim().min(1).max(2048) }));

function withNewPromptDelivery(
  state: FlowState,
  status: FlowStepPromptDelivery['status'],
  prefaceText?: string | undefined,
  prefaceMentions?: TemplateMessageMentions | undefined
): FlowState {
  return {
    ...state,
    promptDelivery: {
      deliveryKey: `flow-step:${randomUUID()}`,
      stepId: state.currentStepId,
      status,
      ...(prefaceText ? { prefaceText, ...(prefaceMentions ? { prefaceMentions } : {}) } : {}),
      updatedAt: new Date().toISOString()
    }
  };
}

function withPromptDeliveryStatus(
  state: FlowState,
  status: FlowStepPromptDelivery['status'],
  attemptId?: string | undefined
): FlowState {
  const current = currentStepPromptDelivery(state);
  if (!current) {
    return withNewPromptDelivery(state, status);
  }
  return {
    ...state,
    promptDelivery: {
      deliveryKey: current.deliveryKey,
      stepId: current.stepId,
      status,
      ...(current.prefaceText ? { prefaceText: current.prefaceText,
        ...(current.prefaceMentions ? { prefaceMentions: current.prefaceMentions } : {}) } : {}),
      ...(current.introduction !== undefined ? { introduction: current.introduction } : {}),
      ...(current.confirmationMode ? { confirmationMode: current.confirmationMode } : {}),
      ...(current.resolvedMessage ? { resolvedMessage: current.resolvedMessage } : {}),
      ...(current.menuPage !== undefined ? { menuPage: current.menuPage } : {}),
      ...(current.replyChoices ? { replyChoices: current.replyChoices } : {}),
      ...(current.prefaceDeliveredAt
        ? { prefaceDeliveredAt: current.prefaceDeliveredAt }
        : {}),
      ...(current.prefaceMessageId ? { prefaceMessageId: current.prefaceMessageId } : {}),
      ...(attemptId ? { attemptId } : {}),
      updatedAt: new Date().toISOString()
    }
  };
}

function withPromptPrefaceReceipt(state: FlowState, messageId?: string | undefined): FlowState {
  const current = currentStepPromptDelivery(state);
  if (!current) {
    throw new Error('A flow prompt preface receipt requires current delivery state.');
  }
  return {
    ...state,
    promptDelivery: {
      ...current,
      prefaceDeliveredAt: new Date().toISOString(),
      ...(messageId ? { prefaceMessageId: messageId } : {}),
      updatedAt: new Date().toISOString()
    }
  };
}

function withDeliveredStepPromptState(state: FlowState): FlowState {
  const current = currentStepPromptDelivery(state);
  const delivered = withPromptDeliveryStatus(state, 'delivered');
  const initial = state.initialPromptDelivery;
  return current
    && initial?.status === 'pending'
    && initial.deliveryKey === current.deliveryKey
    && initial.stepId === current.stepId
    ? withInitialPromptDeliveryStatus(delivered, 'delivered')
    : delivered;
}

function currentStepPromptDelivery(state: FlowState): FlowStepPromptDelivery | undefined {
  return state.promptDelivery?.stepId === state.currentStepId
    ? state.promptDelivery
    : undefined;
}

function initialPromptDeliveryAcknowledgesStep(
  state: FlowState,
  deliveryKey: string,
  stepId: string
): boolean {
  const initial = state.initialPromptDelivery;
  if (!initial || initial.status !== 'delivered') {
    return false;
  }
  if (initial.deliveryKey === deliveryKey) {
    return initial.stepId === stepId;
  }
  // A different delivery key is valid only after the original step has
  // already been consumed. This covers later steps and explicit loops without
  // accepting a mismatched key for an unadvanced initial prompt.
  return state.history.length > 0 || rejectedNavigationDeliveries(state).includes(initial.deliveryKey);
}

function rejectedNavigationDeliveries(state: FlowState): string[] {
  const value = state.data.__coreRejectedNavigationDeliveries;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function flowStateConsumedPromptLock(
  state: FlowState,
  stepId: string,
  deliveryKey: string
): boolean {
  if (!initialPromptDeliveryAcknowledgesStep(state, deliveryKey, stepId)) {
    return false;
  }
  if (currentStepPromptDelivery(state)?.deliveryKey === deliveryKey) {
    return false;
  }
  return state.history.includes(stepId);
}

function parseFlowStepPromptDelivery(value: unknown): FlowStepPromptDelivery | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const status = String(record.status ?? '');
  if (
    !['preparing', 'preparation-failed', 'pending', 'dispatching', 'delivered'].includes(status)
    || typeof record.deliveryKey !== 'string'
    || !record.deliveryKey.trim()
    || typeof record.stepId !== 'string'
    || !record.stepId.trim()
    || typeof record.updatedAt !== 'string'
    || !record.updatedAt.trim()
  ) {
    return undefined;
  }
  return {
    deliveryKey: record.deliveryKey,
    stepId: record.stepId,
    status: status as FlowStepPromptDelivery['status'],
    ...(record.prefaceMentions ? { prefaceMentions: templateMentionsSchema.parse(record.prefaceMentions) } : {}),
    ...(record.introduction !== undefined ? { introduction: flowOutputSchema.nullable().parse(record.introduction) } : {}),
    ...(record.confirmationMode === 'tap' || record.confirmationMode === 'typed' ? { confirmationMode: record.confirmationMode } : {}),
    ...(record.resolvedMessage ? { resolvedMessage: resolvedTemplateMessageSchema.parse(record.resolvedMessage) } : {}),
    ...(typeof record.menuPage === 'number' ? { menuPage: record.menuPage } : {}),
    ...(record.replyChoices ? { replyChoices: textReplyChoicesSchema.parse(record.replyChoices) } : {}),
    ...(typeof record.prefaceText === 'string' && record.prefaceText.trim()
      ? { prefaceText: record.prefaceText }
      : {}),
    ...(typeof record.prefaceDeliveredAt === 'string' && record.prefaceDeliveredAt.trim()
      ? { prefaceDeliveredAt: record.prefaceDeliveredAt }
      : {}),
    ...(typeof record.prefaceMessageId === 'string' && record.prefaceMessageId.trim()
      ? { prefaceMessageId: record.prefaceMessageId }
      : {}),
    ...(typeof record.attemptId === 'string' && record.attemptId.trim()
      ? { attemptId: record.attemptId }
      : {}),
    updatedAt: record.updatedAt
  };
}

function parseFlowInitialPromptDelivery(value: unknown): FlowInitialPromptDelivery | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const status = String(record.status ?? '');
  if (
    (status !== 'pending' && status !== 'delivered')
    || typeof record.deliveryKey !== 'string'
    || !record.deliveryKey.trim()
    || typeof record.stepId !== 'string'
    || !record.stepId.trim()
    || typeof record.updatedAt !== 'string'
    || !record.updatedAt.trim()
  ) {
    return undefined;
  }
  return {
    deliveryKey: record.deliveryKey,
    stepId: record.stepId,
    status,
    updatedAt: record.updatedAt
  };
}

function nonBlankExactText(value: string | undefined): string | undefined {
  return value && value.trim() ? value : undefined;
}

function flowStepPromptPurpose(flowType: string, stepId: string): string {
  return `flow.${flowType}.${stepId}`;
}

function hasBackControlMarker(option: FlowPromptLock['selectedOptions'][number]): boolean {
  return option.id === FLOW_PROMPT_BACK_OPTION_ID
    || (option as FlowPromptLock['selectedOptions'][number] & { control?: unknown }).control === 'back';
}

function isBackControlOption(option: FlowPromptLock['selectedOptions'][number]): boolean {
  const control = option as FlowPromptLock['selectedOptions'][number] & {
    control?: unknown;
    exclusive?: unknown;
    suppressLockNotice?: unknown;
  };
  return option.id === FLOW_PROMPT_BACK_OPTION_ID
    && Number.isSafeInteger(option.number) && option.number > 0
    && control.control === 'back'
    && control.exclusive === true
    && control.suppressLockNotice === true;
}

function persistedPromptHasExactBackControl(options: unknown, lockedOptionIds: unknown, selectedNumber: number | undefined): boolean {
  if (
    !Array.isArray(lockedOptionIds)
    || lockedOptionIds.length !== 1
    || lockedOptionIds[0] !== FLOW_PROMPT_BACK_OPTION_ID
    || !Array.isArray(options)
  ) {
    return false;
  }
  const controls = options.filter((option) => option && typeof option === 'object'
    && !Array.isArray(option) && hasBackControlMarker(option));
  if (controls.length !== 1) return false;
  const option = controls[0];
  const index = options.indexOf(option);
  return (index === 0 || index === options.length - 1)
    && option.number === index + 1
    && option.number === selectedNumber
    && isBackControlOption(option);
}

/** Whether a step may be delivered as a FlowPrompt; the engine sends every confirmation it can as a tap. */
function usesManagedPrompt(step: FlowStep): boolean {
  return step.kind === 'choice' || step.kind === 'form' || step.kind === 'confirmation';
}

/**
 * A submitted form WhatsApp let through with fields empty or unreadable: keep every valid answer and continue
 * the same form as typed questions from the first field still needing one. The person never has to resend it.
 */
function continueIncompleteNativeForm(
  definition: FlowDefinition,
  state: FlowState,
  step: FlowStep,
  raw: FlowFormAnswers,
  deliveryKey: string | undefined
): FlowInputResolution {
  const draft = state.formDraft!;
  const answers: FlowFormAnswers = {};
  let cursor = -1;
  for (const [index, field] of draft.fields.entries()) {
    const checked = validateFlowForm([field], Object.hasOwn(raw, field.id) ? { [field.id]: raw[field.id] } : {});
    const answer = checked?.[field.id];
    if (answer !== undefined) answers[field.id] = answer;
    else if (cursor < 0 && !checked) cursor = index;
  }
  if (cursor < 0) {
    const complete = resolveFlowFormSubmission(definition, state, step, answers);
    if (complete.status !== 'error') return complete;
    cursor = 0;
  }
  // The submission was used although the step stays: its delivery is recorded like a rejected Keep or Skip, so the
  // lock is acknowledged rather than retried.
  const data = deliveryKey
    ? { ...state.data, __coreRejectedNavigationDeliveries: [...rejectedNavigationDeliveries(state), deliveryKey] }
    : state.data;
  return { status: 'continue', nextStep: step, state: { ...state, data, formDraft: { ...draft, mode: 'text', cursor, answers } } };
}

/** Whether this delivery is a FlowPrompt: a form or tap confirmation that went typed is plain text with no prompt to close. */
function deliveryUsesManagedPrompt(step: FlowStep, state: FlowState): boolean {
  if (step.kind === 'choice' || step.kind === 'text' && currentStepPromptDelivery(state)?.replyChoices?.length) return true;
  if (step.kind === 'form') return state.formDraft?.stepId === step.id && state.formDraft.mode === 'native';
  return step.kind === 'confirmation' && currentStepPromptDelivery(state)?.confirmationMode === 'tap';
}

const NEXT_PAGE = 'core-flow-page-next';
const PREVIOUS_PAGE = 'core-flow-page-previous';
function isPageOption(id: string) { return id === NEXT_PAGE || id === PREVIOUS_PAGE; }
type MenuOption = Exclude<FlowPromptOptionInput, string>;
function menuOptions(step: FlowStep, state: FlowState, t: TranslateFn): MenuOption[] {
  const replies = currentStepPromptDelivery(state)?.replyChoices;
  if (step.kind !== 'text' || !replies) return flowPromptOptionsForStep(step, state, t);
  return [...replies.map((choice, index) => ({
    id: textReplyChoiceId(index + 1), label: choice.label, flowValue: choice.input
  })), ...navigationControlOptions(step, state, t), ...(canNavigateBack(state) ? [backFlowPromptOption(t)] : [])];
}

/** The controls of a text step without reply choices: offered as native buttons, never as text. */
function textControlOptions(step: FlowStep, state: FlowState, t: TranslateFn): MenuOption[] {
  return [...navigationControlOptions(step, state, t), ...(canNavigateBack(state) ? [backFlowPromptOption(t)] : [])];
}

/** Keep (when editing a saved answer) and Skip (when the step can be skipped), as menu controls. */
function navigationControlOptions(step: FlowStep, state: FlowState, t: TranslateFn) {
  const saved = flowSavedAnswer(step, state);
  return [
    ...(saved ? [{ id: FLOW_NAVIGATION_OPTION_IDS.keep, label: t('core.flow.keepChoice', { current: saved.label }), control: 'keep' as const, replyAliases: ['/keep', '='], exclusive: true as const, suppressLockNotice: true as const }] : []),
    ...(step.navigation?.skip ? [{ id: FLOW_NAVIGATION_OPTION_IDS.skip, label: t('core.flow.skipChoice'), control: 'skip' as const, replyAliases: ['/skip'], exclusive: true as const, suppressLockNotice: true as const }] : [])
  ];
}

function pageOptions(step: FlowStep, state: FlowState, t: TranslateFn, options: MenuOption[], authoredPrompt = false) {
  const index = currentStepPromptDelivery(state)?.menuPage;
  if (index === undefined) return { options, suffix: '' };
  const controls = options.filter(option => option.control);
  const items = options.filter(option => !option.control);
  const page = flowMenuPage(items.length, controls.length, index);
  const shown = items.slice(page.start, page.end);
  if (page.index > 0) shown.push({ id: PREVIOUS_PAGE, label: t('core.subscriptions.previous'), suppressLockNotice: true });
  if (page.index + 1 < page.pages) shown.push({ id: NEXT_PAGE, label: t('core.subscriptions.next'), suppressLockNotice: true });
  for (const control of controls) {
    if (control.control === 'back' && step.kind === 'choice' && step.backOptionPosition !== 'last') shown.unshift(control);
    else shown.push(control);
  }
  return { options: shown, suffix: authoredPrompt ? '' : '\n' + t('core.help.pageLabel', { page: page.index + 1, pages: page.pages }) };
}

function flowPromptOptionsForStep(
  step: FlowStep,
  state: FlowState,
  t: TranslateFn
) {
  const businessOptions = (step.options ?? []).map((option, index) => ({
    id: option.id ?? `option-${index + 1}`,
    label: option.label, flowValue: option.value,
    ...(option.description ? { description: option.description } : {}),
    ...(option.replyAliases?.length ? { replyAliases: option.replyAliases } : {}),
    ...(option.exclusive ? { exclusive: true as const } : {})
  }));
  const controls = navigationControlOptions(step, state, t);
  if (step.kind !== 'choice' || !canNavigateBack(state)) return [...businessOptions, ...controls];
  const backOption = backFlowPromptOption(t);
  return step.backOptionPosition === 'last'
    ? [...businessOptions, ...controls, backOption]
    : [backOption, ...businessOptions, ...controls];
}

function formBundleQuestion(t: TranslateFn, state: FlowState, authoredLabel?: string): string {
  if (authoredLabel !== undefined) return authoredLabel;
  const question = t('core.flow.native.formBody');
  return canNavigateBack(state) ? `${question}\n\n${t('core.flow.backChoice')} · /back` : question;
}

function backFlowPromptOption(t: TranslateFn) {
  return {
    id: FLOW_PROMPT_BACK_OPTION_ID,
    label: t('core.flow.backChoice'),
    control: 'back' as const,
    exclusive: true as const,
    suppressLockNotice: true as const
  };
}

/**
 * A choice whose every option has an image can be shown as a carousel, one card per option. Navigation controls have
 * no image, so a step that offers them keeps its ordinary presentation.
 */
function optionImageCards(step: FlowStep, t: TranslateFn, state: FlowState) {
  const options = step.options ?? [];
  if (options.length < 2 || options.length > 10 || options.some((option) => !option.imageId)) return undefined;
  const offered = flowPromptOptionsForStep(step, state, t);
  if (offered.length !== options.length) return undefined;
  return options.map((option, index) => ({
    imageId: option.imageId!,
    description: option.description || option.label,
    optionIds: [offered[index]!.id]
  }));
}

function businessFlowOptionIndex(optionId: string): number | undefined {
  const match = /^option-([1-9][0-9]*)$/.exec(optionId);
  if (!match) {
    return undefined;
  }
  const oneBased = Number(match[1]);
  return Number.isSafeInteger(oneBased) ? oneBased - 1 : undefined;
}

const FLOW_PROMPT_LOCK_DECISIONS_KEY = '__promptLockDecisions';

function normalizePromptLockRedactionPromptId(value: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('A FlowPrompt id is required to redact locked session data.');
  }
  return value.trim();
}

function normalizePromptLockRedactionDataKeys(values: readonly string[]): string[] {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('At least one FlowSession data key is required for prompt-lock redaction.');
  }
  const normalized: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim() || value !== value.trim()) {
      throw new Error('FlowSession data keys for prompt-lock redaction must be non-blank trimmed strings.');
    }
    if (value === FLOW_PROMPT_LOCK_DECISIONS_KEY) {
      throw new Error(`${FLOW_PROMPT_LOCK_DECISIONS_KEY} is managed by prompt-lock redaction.`);
    }
    if (!normalized.includes(value)) {
      normalized.push(value);
    }
  }
  return normalized;
}

function redactPromptLockStateData(
  state: FlowState,
  flowPromptId: string,
  dataKeys: readonly string[]
): FlowState | undefined {
  const nextData = { ...state.data };
  let changed = false;
  for (const dataKey of dataKeys) {
    if (Object.prototype.hasOwnProperty.call(nextData, dataKey)) {
      delete nextData[dataKey];
      changed = true;
    }
  }

  const rawDecisions = state.data[FLOW_PROMPT_LOCK_DECISIONS_KEY];
  if (
    typeof rawDecisions === 'object'
    && rawDecisions !== null
    && !Array.isArray(rawDecisions)
    && Object.prototype.hasOwnProperty.call(rawDecisions, flowPromptId)
  ) {
    const nextDecisions = { ...rawDecisions as Record<string, unknown> };
    delete nextDecisions[flowPromptId];
    nextData[FLOW_PROMPT_LOCK_DECISIONS_KEY] = nextDecisions;
    changed = true;
  }

  return changed ? { ...state, data: nextData } : undefined;
}

function promptLockDecisionMap(state: FlowState): Record<string, unknown> {
  const raw = state.data[FLOW_PROMPT_LOCK_DECISIONS_KEY];
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
}

function promptLockDecision(state: FlowState, flowPromptId: string): unknown | undefined {
  const decisions = promptLockDecisionMap(state);
  return Object.prototype.hasOwnProperty.call(decisions, flowPromptId)
    ? decisions[flowPromptId]
    : undefined;
}

function canonicalPromptLockDecision(decision: unknown): Prisma.InputJsonValue {
  const encoded = JSON.stringify(decision);
  if (encoded === undefined) {
    throw new Error('A FlowPrompt lock decision must be JSON serializable.');
  }
  try {
    return JSON.parse(encoded) as Prisma.InputJsonValue;
  } catch {
    throw new Error('A FlowPrompt lock decision must be JSON serializable.');
  }
}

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
  if (state.data.__commandConversationId) return undefined;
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

function flowSendTextOptions(
  state: FlowState,
  mentionedWids: string[] = [],
  idempotencyKey?: string | undefined
): SendTextOptions | undefined {
  const fallback = flowPrivateDeliveryFallback(state);
  const options: SendTextOptions = {
    ...(mentionedWids.length ? { mentionedWids } : {}),
    ...(fallback ? { privateDeliveryFallback: fallback } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {})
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

function requireIdentityId(identityId: string): string {
  const normalized = identityId.trim();
  if (!normalized) {
    throw new Error('An authoritative identity id is required to start a private flow.');
  }
  return normalized;
}

function requireExternalFlowIdempotencyKey(key: string): string {
  const normalized = key.trim();
  if (!normalized || normalized.length > 512) {
    throw new Error('A non-empty external flow idempotency key of at most 512 characters is required.');
  }
  return normalized;
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function flowSessionSnapshot(session: {
  ownerPluginId?: string | null | undefined;
  id: string;
  flowType: string;
  status: FlowSessionStatus;
  chatId: string;
  originChatId: string | null;
  conversationChatId: string | null;
  identityId: string;
  unitId: string | null;
  stateJson: unknown;
  expiresAt: Date;
}): FlowSessionSnapshot {
  return {
    id: session.id,
    flowType: session.flowType,
    ...(session.ownerPluginId ? { ownerPluginId: session.ownerPluginId } : {}),
    status: session.status,
    chatId: session.chatId,
    ...(session.originChatId ? { originChatId: session.originChatId } : {}),
    ...(session.conversationChatId ? { conversationChatId: session.conversationChatId } : {}),
    identityId: session.identityId,
    ...(session.unitId ? { unitId: session.unitId } : {}),
    state: parseFlowState(session.stateJson),
    expiresAt: session.expiresAt
  };
}

function uniqueFlowWids(values: Array<string | undefined | null>): string[] {
  return [...new Set(values.map((value) => value?.trim() ?? '').filter(Boolean))];
}
