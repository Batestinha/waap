import { runWithNativeOperationClock } from './nativeRequestPacer';
import type {
  AddParticipantsWithHistoryResult,
  GroupControlReadOptions,
  NormalizedMessage,
  PollVoteReadback,
  PollVoteUpdate,
  TransportAdapter,
  TransportEventHandlers,
  TransportProviderRole,
  TransportProviderRuntimeId,
  TransportProviderStatus,
  TransportQrCode,
  TransportReadyInfo,
  TransportRuntimeMode,
  TransportStatusSnapshot,
  TransportFile
} from './transportTypes';
import { mergePollVoteRevision } from './pollVoteOrdering';
import {
  OPTIONAL_TRANSPORT_METHOD_NAME_SET,
  TRANSPORT_METHOD_NAME_SET,
  sortedTransportMethodNames,
  transportMethodOwnerProviderId,
  transportFeatureMethodNames,
  type RoutedTransportMethodName,
  type TransportMethodName,
  type TransportProviderId
} from './capabilities';
import {
  compareTransportProvidersForRuntimeOrder,
  isLinkableTransportProviderId,
  isPrimaryEligibleTransportProviderId,
  transportProviderDefaultOrder,
  transportProviderKind,
  transportProviderLabel,
  type TransportProviderKind,
  type TransportProviderMetadata
} from './providerRegistry';
import {
  isTransportProviderUnavailableError,
  normalizeStructuredTransportRateLimitError,
  TransportProviderUnavailableError
} from './transportErrors';
import { logger } from '../logging/logger';
import { acknowledgedPairingCodeValue } from './pairingCode';
import type { TransportProviderMethodPolicy } from './methodPolicy';
import {
  loadTransportFileBuffer,
  OUTBOUND_DOCUMENT_MAX_BYTES
} from './transportFileLoader';
import type { GroupControlGovernorRuntime } from './groupControlGovernor';
import { isGroupMessageOperation, privateSendTargetChatId, type PrivateMessageSafety, HOST_AUTHENTICATION_CODE_SEND, CREW_RESERVED_PRIVATE_SEND } from './privateMessageSafety';

export const TRANSPORT_PROVIDER_STATUS_TIMEOUT_MS = 2_000;

const PRIVATE_ADDRESS_FIRST_ARGUMENT_METHODS = new Set<TransportMethodName>([
  'operateContact', 'operateChat', 'operateNativeContact', 'operateNativeChatSettings', 'getBusinessCatalog',
  'deleteChat',
  'sendText',
  'sendNativeAlbumPart',
  'canRenderNativeCarousel',
  'sendNativeWebMessage',
  'sendNativePrompt',
  'sendPoll',
  'sendMedia',
  'sendStickerPack',
  'sendDocument',
  'sendScheduledEvent',
  'syncChatHistory',
  'prepareChatHistoryForArchive',
  'getChatMessages',
  'downloadProfilePicture',
  'isKnownContact',
  'saveContactToAddressBook'
]);
const GROUP_PARTICIPANT_ADDRESS_SECOND_ARGUMENT_METHODS = new Set<TransportMethodName>([
  'addParticipant',
  'removeParticipant',
  'promoteParticipant',
  'demoteParticipant',
  'approveMembershipRequest',
  'rejectMembershipRequest'
]);
const GROUP_PARTICIPANT_ADDRESS_ARRAY_SECOND_ARGUMENT_METHODS = new Set<TransportMethodName>([
  'createGroup',
  'addParticipantsWithHistory',
  'sendGroupHistoryBundle'
]);
const GROUP_CONTROL_READ_OPTION_METHODS = new Set<TransportMethodName>([
  'getGroupMetadataSnapshot',
  'getGroupParticipants',
  'getGroupParticipantSnapshot',
  'getGroupCapabilities'
]);
const STARTING_PROVIDER_SAFE_METHODS = new Set<TransportMethodName>([
  // Pairing-code generation runs against the login page while a provider's
  // start promise is intentionally waiting for authentication to finish.
  'requestPairingCode'
]);

export type TransportProviderEventMode = 'full' | 'silent';

export interface TransportProviderBinding {
  id: TransportProviderId;
  adapter: TransportAdapter & {
    groupHistoryWithoutWeb?(
      chatId: string,
      participantWids?: string[],
      postJoin?: boolean
    ): false | AddParticipantsWithHistoryResult | undefined;
  };
  capabilities: ReadonlySet<TransportMethodName>;
  label?: string | undefined;
  kind?: TransportProviderKind | undefined;
  primaryEligible?: boolean | undefined;
  linkable?: boolean | undefined;
  defaultOrder?: number | undefined;
  eventMode?: TransportProviderEventMode | undefined;
  eagerStart?: boolean | undefined;
}

// These operations only consult the runtime journal, local identity or archive state.
const LOCAL_PROVIDER_METHODS = new Set<TransportMethodName>([
  'getCurrentBotWid', 'getPollSendReceipt', 'releasePollSendReceipt', 'releasePollSendReceiptsByOwner',
  'reactivatePollSendHistoryOwner', 'getPendingObjectStateUpdates', 'acknowledgeObjectStateUpdates',
  'deleteArchiveShadows', 'pruneArchiveShadows'
]);

export interface TransportRouterOptions {
  groupControlGovernor: GroupControlGovernorRuntime;
  /** Account-wide limits on private messages, applied to every sender before any provider is called. */
  privateMessageSafety?: PrivateMessageSafety | undefined;
  acquireNativeRequestSlot?: (() => Promise<void>) | undefined;
  closeNativeGroupMutationPacer?: (() => void) | undefined;
  mode?: TransportRuntimeMode | undefined;
  primaryProviderId?: TransportProviderId | undefined;
  lazyProviderIdleTimeoutMs?: number | undefined;
  methodPolicy?: TransportProviderMethodPolicy | undefined;
  identityAddresses?: {
    resolveDeliveryAddress(wid: string, providerId: TransportProviderRuntimeId): Promise<string>;
    resolveGroupParticipantAddress(wid: string, providerId: TransportProviderRuntimeId): Promise<string>;
    resolveMentionAddress(wid: string, providerId: TransportProviderRuntimeId): Promise<string>;
  } | undefined;
}

export class TransportCapabilityError extends Error {
  constructor(
    readonly methodName: TransportMethodName,
    readonly providerIds: readonly TransportProviderId[]
  ) {
    super(`No configured WhatsApp transport provider supports ${methodName}.`);
    this.name = 'TransportCapabilityError';
  }
}

export function createTransportRouter(
  providers: readonly TransportProviderBinding[],
  options: TransportRouterOptions
): TransportAdapter {
  const core = new TransportRouterCore(providers, options);
  return new Proxy(core, {
    get(target, property, receiver) {
      if (typeof property !== 'string') {
        return Reflect.get(target, property, receiver);
      }
      if (property in target) {
        return Reflect.get(target, property, receiver);
      }
      if (!TRANSPORT_METHOD_NAME_SET.has(property as TransportMethodName)) {
        return undefined;
      }
      const methodName = property as RoutedTransportMethodName;
      if (OPTIONAL_TRANSPORT_METHOD_NAME_SET.has(methodName) && !target.hasProviderFor(methodName)) {
        return undefined;
      }
      return (...args: unknown[]) => Promise.resolve().then(() => target.invoke(methodName, args));
    }
  }) as unknown as TransportAdapter;
}

function readyInfoForProvider(providerId: TransportProviderRuntimeId, info?: TransportReadyInfo | undefined): TransportReadyInfo | undefined {
  const displayName = info?.displayName?.trim();
  const routedProviderId = info?.providerId ?? providerId;
  return {
    ...(displayName ? { displayName } : {}),
    providerId: routedProviderId
  };
}

function sendAddressOptionsIndex(methodName: TransportMethodName): number | undefined {
  if (methodName === 'sendPoll') return 3;
  if (methodName === 'sendText' || methodName === 'sendMedia' || methodName === 'sendStickerPack' || methodName === 'sendDocument') return 2;
  return undefined;
}

function requiredProviderIdForInvocation(
  methodName: TransportMethodName,
  args: readonly unknown[]
): TransportProviderRuntimeId | undefined {
  if (
    methodName !== 'sendText'
    && methodName !== 'sendPoll'
    && methodName !== 'getPollSendReceipt'
    && methodName !== 'releasePollSendReceipt'
    && methodName !== 'releasePollSendReceiptsByOwner'
    && methodName !== 'reactivatePollSendHistoryOwner'
    && methodName !== 'getGroupMetadataSnapshot'
    && methodName !== 'getGroupParticipants'
    && methodName !== 'getGroupParticipantSnapshot'
    && methodName !== 'getGroupCapabilities'
    && methodName !== 'getChatMessages'
    && methodName !== 'isKnownContact'
  ) {
    return undefined;
  }
  const optionsIndex = methodName === 'sendPoll' || methodName === 'releasePollSendReceipt'
    ? 3
    : methodName === 'getChatMessages' || methodName === 'isKnownContact'
      || GROUP_CONTROL_READ_OPTION_METHODS.has(methodName)
      || methodName === 'releasePollSendReceiptsByOwner'
      || methodName === 'reactivatePollSendHistoryOwner'
      ? 1
      : 2;
  const options = args[optionsIndex];
  if (!isRecord(options)) {
    return undefined;
  }
  const providerId = typeof options.requiredProviderId === 'string'
    ? options.requiredProviderId.trim()
    : '';
  return providerId || undefined;
}

function groupControlGovernorRunOptions(
  methodName: TransportMethodName,
  args: readonly unknown[]
): { priority?: 'interactive' | undefined; signal?: AbortSignal | undefined } | undefined {
  if (!GROUP_CONTROL_READ_OPTION_METHODS.has(methodName) || !isRecord(args[1])) {
    return undefined;
  }
  const options = args[1] as GroupControlReadOptions;
  const signal = isAbortSignal(options.signal) ? options.signal : undefined;
  if (options.governorPriority !== 'interactive' && !signal) {
    return undefined;
  }
  return {
    ...(options.governorPriority === 'interactive' ? { priority: 'interactive' as const } : {}),
    ...(signal ? { signal } : {})
  };
}

function transportMethodRequiresIdentityAddresses(methodName: TransportMethodName): boolean {
  return PRIVATE_ADDRESS_FIRST_ARGUMENT_METHODS.has(methodName)
    || GROUP_PARTICIPANT_ADDRESS_SECOND_ARGUMENT_METHODS.has(methodName)
    || GROUP_PARTICIPANT_ADDRESS_ARRAY_SECOND_ARGUMENT_METHODS.has(methodName);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return typeof value === 'object'
    && value !== null
    && 'aborted' in value
    && typeof (value as AbortSignal).addEventListener === 'function'
    && typeof (value as AbortSignal).removeEventListener === 'function';
}

class TransportRouterCore {
  private readonly providers: readonly TransportProviderBinding[];
  private readonly mode: TransportRuntimeMode;
  private primaryProviderId: TransportProviderId | undefined;
  private readonly lazyProviderIdleTimeoutMs: number;
  private readonly disabledProviderMethods: Map<TransportProviderId, Set<TransportMethodName>>;
  private readonly methodProviderPreferences: Map<TransportMethodName, Map<TransportProviderId, number>>;
  private readonly identityAddresses: TransportRouterOptions['identityAddresses'];
  private readonly groupControlGovernor: GroupControlGovernorRuntime;
  private readonly privateMessageSafety: PrivateMessageSafety | undefined;
  private readonly acquireNativeRequestSlot: (() => Promise<void>) | undefined;
  private readonly closeNativeGroupMutationPacer: (() => void) | undefined;
  private startedProviders: TransportProviderBinding[] = [];
  private readonly startingProviders = new Map<TransportProviderBinding, Promise<void>>();
  private readonly stoppingProviders = new Map<TransportProviderBinding, Promise<void>>();
  private readonly activeProviderInvocations = new Map<TransportProviderBinding, number>();
  private readonly lazyProviderIdleTimers = new Map<TransportProviderBinding, ReturnType<typeof setTimeout>>();
  private readonly failedIdleStops = new Set<TransportProviderBinding>();
  private shuttingDown = false;
  private readonly providerStartErrors = new Map<TransportProviderBinding, string>();
  private handlers: TransportEventHandlers = {};

  constructor(providers: readonly TransportProviderBinding[], options: TransportRouterOptions) {
    if (providers.length === 0) {
      throw new Error('At least one WhatsApp transport provider is required.');
    }
    this.providers = providers;
    this.mode = options.mode ?? inferTransportRuntimeMode(providers);
    this.primaryProviderId = this.mode === 'hybrid'
      ? normalizePrimaryProviderId(providers, options.primaryProviderId)
      : undefined;
    this.lazyProviderIdleTimeoutMs = Math.max(0, options.lazyProviderIdleTimeoutMs ?? 0);
    this.disabledProviderMethods = normalizeDisabledProviderMethods(options.methodPolicy);
    this.methodProviderPreferences = normalizeMethodProviderPreferences(options.methodPolicy);
    this.identityAddresses = options.identityAddresses;
    this.groupControlGovernor = options.groupControlGovernor;
    this.privateMessageSafety = options.privateMessageSafety;
    this.closeNativeGroupMutationPacer = options.closeNativeGroupMutationPacer;
    this.acquireNativeRequestSlot = options.acquireNativeRequestSlot;
  }

  async start(handlers: TransportEventHandlers): Promise<void> {
    this.shuttingDown = false;
    this.handlers = handlers;
    const started: TransportProviderBinding[] = [];
    try {
      for (const { provider, index } of this.orderedProviderEntries()) {
        if (!provider.capabilities.has('start')) {
          continue;
        }
        if (this.shouldStartLazily(provider, index)) {
          continue;
        }
        try {
          await provider.adapter.start(this.handlersForProvider(provider, index, handlers));
          this.providerStartErrors.delete(provider);
          started.push(provider);
        } catch (error) {
          if (this.isIsolatedEagerFeature(provider, index)) {
            const message = error instanceof Error ? error.message : String(error);
            this.providerStartErrors.set(provider, message);
            logger.warn(
              { error, providerId: provider.id },
              'Unable to start isolated WhatsApp feature provider; primary transport remains available'
            );
            continue;
          }
          throw error;
        }
      }
      this.startedProviders = started;
    } catch (error) {
      await this.stopStartedProviders(started);
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.shuttingDown = true;
    this.clearAllLazyProviderIdleTimers();
    const failures: unknown[] = [];
    try {
      this.closeNativeGroupMutationPacer?.();
    } catch (error) {
      failures.push(error);
    }
    // close() fences admission synchronously. Provider shutdown starts without
    // waiting for the drain because stopping a socket may be what releases an
    // in-flight transport operation.
    const results = await Promise.allSettled([
      this.groupControlGovernor.close(),
      this.stopProvidersForShutdown(),
      ...(this.privateMessageSafety ? [this.privateMessageSafety.close()] : [])
    ]);
    this.startedProviders = [];
    this.providerStartErrors.clear();
    this.failedIdleStops.clear();
    this.handlers = {};
    failures.push(...results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []));
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, 'The group-control governor and WhatsApp providers failed to stop.');
    }
  }

  hasProviderFor(methodName: TransportMethodName): boolean {
    return this.providersFor(methodName).length > 0;
  }

  getPrimaryProviderId(): TransportProviderRuntimeId | undefined {
    return this.primaryProviderId;
  }

  async setPrimaryProviderId(providerId: TransportProviderRuntimeId): Promise<void> {
    if (this.mode !== 'hybrid') {
      throw new Error('Primary transport provider can only be changed in hybrid mode.');
    }
    const nextPrimaryProviderId = normalizePrimaryProviderId(this.providers, providerId as TransportProviderId);
    if (nextPrimaryProviderId === this.primaryProviderId) {
      return;
    }
    const previousPrimaryProviderId = this.primaryProviderId;
    const previousProvider = previousPrimaryProviderId
      ? this.providers.find((entry) => entry.id === previousPrimaryProviderId)
      : undefined;
    const previousIndex = previousProvider ? this.providers.indexOf(previousProvider) : -1;
    const nextProvider = this.providers.find((entry) => entry.id === nextPrimaryProviderId);
    if (!nextProvider) {
      throw new Error(`Primary transport provider ${nextPrimaryProviderId} is not configured.`);
    }
    const nextIndex = this.providers.indexOf(nextProvider);
    const routerStarted = this.startedProviders.length > 0 || this.startingProviders.size > 0;

    this.primaryProviderId = nextPrimaryProviderId;
    this.clearLazyProviderIdleTimer(nextProvider);
    try {
      if (!routerStarted) {
        return;
      }
      if (
        previousProvider &&
        previousProvider !== nextProvider &&
        this.startedProviders.includes(previousProvider) &&
        this.shouldStartLazily(previousProvider, previousIndex)
      ) {
        await this.stopProviderForRestart(previousProvider);
      }
      if (!nextProvider.capabilities.has('start')) {
        return;
      }
      if (this.startedProviders.includes(nextProvider)) {
        await this.restartProviderWithHandlers(nextProvider, nextIndex, this.handlers, false);
      } else {
        await this.startProviderWithHandlers(nextProvider, nextIndex, this.handlers, false);
      }
    } catch (error) {
      this.primaryProviderId = previousPrimaryProviderId;
      logger.warn(
        { error, previousProviderId: previousPrimaryProviderId, requestedProviderId: nextPrimaryProviderId },
        'Unable to switch primary WhatsApp transport provider'
      );
      if (previousProvider && routerStarted && !this.startedProviders.includes(previousProvider) && !this.shouldStartLazily(previousProvider, previousIndex)) {
        await this.startProviderWithHandlers(previousProvider, previousIndex, this.handlers, false).catch((restoreError) => {
          logger.warn(
            { error: restoreError, providerId: previousPrimaryProviderId },
            'Unable to restore previous primary WhatsApp transport provider after failed switch'
          );
        });
      }
      throw error;
    }
  }

  async getTransportStatus(): Promise<TransportStatusSnapshot> {
    const catalogs = this.providerStatusCatalogs();
    const unorderedComponents = await Promise.all(
      this.providers.map((provider, index) => this.providerStatus(provider, index, catalogs.get(provider)))
    );
    const components = unorderedComponents
      .map((component, index) => ({ component, provider: this.providers[index]!, index }))
      .sort((left, right) => this.compareProviderEntries(left, right))
      .map(({ component }) => component);
    const activeProvider = this.mode === 'hybrid'
      ? components.find((component) => component.role === 'primary' && component.ready)
      : components.find((component) => component.ready);
    return {
      mode: this.mode,
      ...(activeProvider ? { activeProviderId: activeProvider.providerId } : {}),
      fallbackActive: false,
      components,
    };
  }

  async requestProviderPairingCode(
    providerId: TransportProviderRuntimeId,
    phoneNumber?: string,
    showNotification?: boolean,
    intervalMs?: number
  ): Promise<string | void> {
    const provider = this.providers.find((entry) => entry.id === providerId);
    if (!provider || typeof provider.adapter.requestPairingCode !== 'function') {
      throw new TransportCapabilityError('requestPairingCode', this.providers.map((entry) => entry.id));
    }
    const index = this.providers.indexOf(provider);
    const result = await this.invokeProviderMethod(provider, index, 'requestPairingCode', [phoneNumber, showNotification, intervalMs]);
    return acknowledgedPairingCodeValue(provider.id, result);
  }

  async requestProviderQrCode(providerId: TransportProviderRuntimeId): Promise<void> {
    const provider = this.providers.find((entry) => entry.id === providerId);
    if (!provider || !provider.capabilities.has('start')) {
      throw new TransportCapabilityError('start', this.providers.map((entry) => entry.id));
    }
    const index = this.providers.indexOf(provider);
    if (this.providerRole(provider, index) === 'primary') {
      throw new Error('Provider-specific QR setup is only supported for non-primary providers. Use the account linker for the primary provider.');
    }
    const lazy = this.shouldStartLazily(provider, index);
    this.clearLazyProviderIdleTimer(provider);
    if (lazy) {
      this.noteProviderInvocationStarted(provider);
    }
    try {
      await this.restartProviderWithHandlers(provider, index, this.handlers, true, { prepareLink: true });
    } finally {
      if (lazy) {
        this.noteProviderInvocationFinished(provider);
      }
    }
  }

  async requestProviderUnpair(providerId: TransportProviderRuntimeId): Promise<void> {
    const provider = this.providers.find((entry) => entry.id === providerId);
    if (!provider || typeof provider.adapter.unpair !== 'function') {
      throw new TransportCapabilityError('unpair', this.providers.map((entry) => entry.id));
    }
    const index = this.providers.indexOf(provider);
    await this.invokeProviderMethod(provider, index, 'unpair', []);
  }

  async invoke(methodName: RoutedTransportMethodName, args: readonly unknown[]): Promise<unknown> {
    if (methodName === 'start') {
      return this.start(args[0] as TransportEventHandlers);
    }
    if (methodName === 'stop') {
      return this.stop();
    }
    // Every private message passes the account's private message safety first, whoever sends it.
    const privateChatId = this.privateMessageSafety ? privateSendTargetChatId(methodName, args) : undefined;
    const sendOptions = privateChatId && methodName === 'sendText' ? args[2] as Record<PropertyKey, unknown> | undefined : undefined;
    // A crew-reserved send already counted against this account's budget when its employer chose it.
    if (privateChatId && sendOptions?.[CREW_RESERVED_PRIVATE_SEND] !== true) {
      await this.privateMessageSafety!.admit(privateChatId, {
        hostAuthenticationCode: sendOptions?.[HOST_AUTHENTICATION_CODE_SEND] === true
      });
    }
    // Human pace (Core API 0.3.61): group messages and message operations have their own spacing and budgets.
    if (this.privateMessageSafety && !privateChatId && isGroupMessageOperation(methodName, args)) {
      await this.privateMessageSafety.admitGroupMessage();
    }
    try {
      return await this.groupControlGovernor.run(
        methodName,
        () => this.invokeRouted(methodName, args),
        groupControlGovernorRunOptions(methodName, args)
      );
    } catch (error) {
      if (privateChatId) await this.privateMessageSafety!.noteSendFailure(error);
      throw error;
    }
  }

  private async invokeRouted(methodName: TransportMethodName, args: readonly unknown[]): Promise<unknown> {
    const requiredProviderId = requiredProviderIdForInvocation(methodName, args);
    const providers = requiredProviderId
      ? this.providersFor(methodName).filter((provider) => provider.id === requiredProviderId)
      : this.providersFor(methodName);
    if (providers.length === 0) {
      if (requiredProviderId) {
        throw new TransportProviderUnavailableError(
          requiredProviderId,
          `Required WhatsApp transport provider ${requiredProviderId} is unavailable for ${methodName}.`
        );
      }
      throw new TransportCapabilityError(methodName, this.providers.map((entry) => entry.id));
    }
    if (methodName === 'sendDocument') {
      args = await preflightDocumentArguments(args);
    }
    if (methodName === 'getPollVotes') {
      return this.collectPollVotes(args);
    }
    if (methodName === 'getChatMessages') {
      return this.getChatMessagesWithPrivateReadback(args, providers);
    }
    if (methodName === 'createGroup') {
      return this.createGroupWithSocketFallback(args);
    }
    let unavailableError: unknown;
    for (const provider of providers) {
      const index = this.providers.indexOf(provider);
      try {
        return await this.invokeProviderMethod(provider, index, methodName, args);
      } catch (error) {
        if (!isTransportProviderUnavailableError(error)) {
          throw error;
        }
        unavailableError = error;
      }
    }
    if (unavailableError) {
      throw unavailableError;
    }
    throw new TransportCapabilityError(methodName, this.providers.map((entry) => entry.id));
  }

  private async collectPollVotes(args: readonly unknown[]): Promise<PollVoteReadback> {
    const providers = this.pollVoteReadbackProviders();
    const votesByVoter = new Map<string, PollVoteUpdate>();
    const requestedPollWaMsgId = String(args[0] ?? '');
    let lastReadback: PollVoteReadback | undefined;
    for (const provider of providers) {
      const index = this.providers.indexOf(provider);
      try {
        const readback = await this.invokeProviderMethod<PollVoteReadback>(provider, index, 'getPollVotes', args);
        if (!readback || !Array.isArray(readback.votes)) {
          logger.warn({ providerId: provider.id }, 'WhatsApp transport returned an invalid poll readback');
          continue;
        }
        lastReadback = readback;
        for (const vote of readback.votes) {
          const existing = votesByVoter.get(vote.voterWid);
          votesByVoter.set(vote.voterWid, mergePollVoteRevision(existing, vote));
        }
        if (readback.coverage === 'complete') {
          return readback;
        }
      } catch (error) {
        if (isTransportProviderUnavailableError(error)) {
          continue;
        }
        logger.warn({ error, providerId: provider.id }, 'Unable to read poll votes from WhatsApp transport provider');
      }
    }
    if (lastReadback) {
      return {
        pollWaMsgId: lastReadback.pollWaMsgId || requestedPollWaMsgId,
        coverage: 'incomplete',
        source: lastReadback.source,
        votes: [...votesByVoter.values()],
        reason: lastReadback.reason ?? 'no_provider_established_complete_readback'
      };
    }
    return {
      pollWaMsgId: requestedPollWaMsgId,
      coverage: 'incomplete',
      source: 'transport-router',
      votes: [],
      reason: 'all_poll_readback_providers_unavailable'
    };
  }

  private async getChatMessagesWithPrivateReadback(
    args: readonly unknown[], providers: readonly TransportProviderBinding[]
  ): Promise<NormalizedMessage[]> {
    const chatId = String(args[0] ?? '');
    let unavailableError: unknown;
    let emptyPrimaryPrivateResult: NormalizedMessage[] | undefined;
    for (const provider of providers) {
      const index = this.providers.indexOf(provider);
      if (emptyPrimaryPrivateResult && !this.privateChatReadbackProvider(provider, index)) {
        continue;
      }
      try {
        const messages = await this.invokeProviderMethod<NormalizedMessage[]>(
          provider,
          index,
          'getChatMessages',
          args
        );
        if (
          this.mode === 'hybrid' &&
          this.providerRole(provider, index) === 'primary' &&
          !isGroupChatId(chatId) &&
          Array.isArray(messages) &&
          messages.length === 0 &&
          this.hasPrivateChatReadbackProvider(providers)
        ) {
          emptyPrimaryPrivateResult = messages;
          continue;
        }
        return messages;
      } catch (error) {
        if (!isTransportProviderUnavailableError(error)) {
          throw error;
        }
        unavailableError = error;
      }
    }
    if (emptyPrimaryPrivateResult) {
      return emptyPrimaryPrivateResult;
    }
    if (unavailableError) {
      throw unavailableError;
    }
    throw new TransportCapabilityError('getChatMessages', this.providers.map((entry) => entry.id));
  }

  private hasPrivateChatReadbackProvider(providers: readonly TransportProviderBinding[]): boolean {
    return providers.some((provider) => {
      const index = this.providers.indexOf(provider);
      return this.providerRole(provider, index) !== 'primary' && this.privateChatReadbackProvider(provider, index);
    });
  }

  private privateChatReadbackProvider(provider: TransportProviderBinding, index: number): boolean {
    return (provider.kind ?? transportProviderKind(provider.id)) === 'web' || this.startedProviders.includes(provider);
  }

  private async createGroupWithSocketFallback(args: readonly unknown[]): Promise<unknown> {
    const providers = this.mode === 'hybrid'
      ? this.providersFor('createGroup').filter((provider) => providerPrimaryEligible(provider))
      : this.providersFor('createGroup');
    let unavailableError: unknown;
    for (const provider of providers) {
      const index = this.providers.indexOf(provider);
      try {
        return await this.invokeProviderMethod(provider, index, 'createGroup', args);
      } catch (error) {
        if (isTransportProviderUnavailableError(error)) {
          unavailableError = error;
          continue;
        }
        // A create failure after provider dispatch may have lost a successful
        // response. Never submit the same logical creation through another
        // socket unless the provider proved it was unavailable before dispatch.
        throw error;
      }
    }
    if (unavailableError) {
      throw unavailableError;
    }
    throw new TransportCapabilityError('createGroup', this.providers.map((entry) => entry.id));
  }

  private pollVoteReadbackProviders(): TransportProviderBinding[] {
    return this.providersFor('getPollVotes');
  }

  private providersFor(methodName: TransportMethodName): TransportProviderBinding[] {
    const ownerProviderId = transportMethodOwnerProviderId(methodName);
    const capable = this.providers.map((provider, index) => ({ provider, index })).filter(({ provider }) => {
      if (ownerProviderId && provider.id !== ownerProviderId) {
        return false;
      }
      if (!ownerProviderId && this.methodDisabled(provider.id, methodName)) {
        return false;
      }
      if (!provider.capabilities.has(methodName)) {
        return false;
      }
      if (methodName === 'start' || methodName === 'stop') {
        return true;
      }
      return typeof provider.adapter[methodName] === 'function';
    });
    if (this.mode !== 'hybrid') {
      return capable.map(({ provider }) => provider);
    }
    return capable
      .sort((left, right) => this.compareProviderEntriesForMethod(methodName, left, right))
      .map(({ provider }) => provider);
  }

  private methodDisabled(providerId: TransportProviderId, methodName: TransportMethodName): boolean {
    if (methodName === 'start' || methodName === 'stop') {
      return false;
    }
    return this.disabledProviderMethods.get(providerId)?.has(methodName) === true;
  }

  private async providerStatus(
    provider: TransportProviderBinding,
    index: number,
    catalog: Pick<TransportProviderStatus, 'capabilities' | 'features' | 'effectiveFeatures' | 'coveredByHigherPriorityFeatures'> | undefined
  ): Promise<TransportProviderStatus> {
    const role = this.providerRole(provider, index);
    const providerCatalog = catalog ?? {
      capabilities: sortedTransportMethodNames(provider.capabilities),
      features: transportFeatureMethodNames(provider.capabilities),
      effectiveFeatures: transportFeatureMethodNames(provider.capabilities)
    };
    const startError = this.providerStartErrors.get(provider);
    if (startError && !this.startedProviders.includes(provider)) {
      return {
        providerId: provider.id as TransportProviderRuntimeId,
        role,
        ready: false,
        connected: false,
        state: 'unavailable',
        ...providerCatalog,
        message: startError
      };
    }
    if (this.startingProviders.has(provider)) {
      return {
        providerId: provider.id as TransportProviderRuntimeId,
        role,
        ready: false,
        connected: false,
        state: 'starting',
        ...providerCatalog,
        message: role === 'primary'
          ? `${provider.id} primary provider is starting.`
          : `${provider.id} secondary provider is starting on demand.`
      };
    }
    if (this.shouldStartLazily(provider, index) && !this.startedProviders.includes(provider)) {
      return {
        providerId: provider.id as TransportProviderRuntimeId,
        role,
        ready: false,
        connected: false,
        state: 'idle',
        ...providerCatalog,
        message: `${provider.id} secondary provider is idle and starts on demand.`
      };
    }
    try {
      const status = provider.adapter.getTransportStatus?.();
      const snapshot = status
        ? await withProviderStatusTimeout(status, provider.id)
        : undefined;
      const component = snapshot?.components.find((entry) => entry.providerId === provider.id) ?? snapshot?.components[0];
      if (component) {
        return {
          ...component,
          providerId: provider.id as TransportProviderRuntimeId,
          role,
          ...providerCatalog
        };
      }
    } catch (error) {
      return {
        providerId: provider.id as TransportProviderRuntimeId,
        role,
        ready: false,
        connected: false,
        state: 'unavailable',
        ...providerCatalog,
        message: error instanceof Error ? error.message : String(error)
      };
    }
    return {
      providerId: provider.id as TransportProviderRuntimeId,
      role,
      ready: false,
      connected: this.startedProviders.includes(provider),
      state: this.startedProviders.includes(provider) ? 'starting' : 'disconnected',
      ...providerCatalog,
      message: `${provider.id} transport status is not available.`
    };
  }

  private providerStatusCatalogs(): Map<
    TransportProviderBinding,
    Pick<TransportProviderStatus, 'capabilities' | 'features' | 'effectiveFeatures' | 'coveredByHigherPriorityFeatures'>
  > {
    const catalogs = new Map<
      TransportProviderBinding,
      Pick<TransportProviderStatus, 'capabilities' | 'features' | 'effectiveFeatures' | 'coveredByHigherPriorityFeatures'>
    >();
    if (this.mode !== 'hybrid') {
      for (const provider of this.providers) {
        const capabilities = sortedTransportMethodNames(provider.capabilities);
        const features = transportFeatureMethodNames(capabilities);
        catalogs.set(provider, {
          capabilities,
          features,
          effectiveFeatures: features
        });
      }
      return catalogs;
    }
    const coveredFeatures = new Set<TransportMethodName>();
    for (const { provider, index } of this.orderedProviderEntries()) {
      const role = this.providerRole(provider, index);
      const capabilities = sortedTransportMethodNames(provider.capabilities);
      const features = transportFeatureMethodNames(capabilities);
      if (role === 'primary') {
        catalogs.set(provider, {
          capabilities,
          features,
          effectiveFeatures: features
        });
      } else {
        const effectiveFeatures = features.filter((methodName) => !coveredFeatures.has(methodName));
        const effectiveSet = new Set(effectiveFeatures);
        const coveredByHigherPriorityFeatures = features.filter((methodName) => !effectiveSet.has(methodName));
        catalogs.set(provider, {
          capabilities,
          features,
          effectiveFeatures,
          coveredByHigherPriorityFeatures
        });
      }
      for (const methodName of features) {
        coveredFeatures.add(methodName);
      }
    }
    return catalogs;
  }

  private providerRole(provider: TransportProviderBinding, index: number): TransportProviderRole {
    if (this.mode === 'hybrid') {
      if (provider.id === this.primaryProviderId) {
        return 'primary';
      }
      return 'feature';
    }
    return index === 0 ? 'primary' : 'fallback';
  }

  private async stopStartedProviders(providers: readonly TransportProviderBinding[]): Promise<void> {
    const results = await Promise.allSettled(providers.map(async (provider) => {
      this.clearLazyProviderIdleTimer(provider);
      if (!provider.capabilities.has('stop')) {
        return;
      }
      await provider.adapter.stop();
    }));
    const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, 'Multiple WhatsApp transport providers failed to stop.');
    }
  }

  private async stopProvidersForShutdown(): Promise<void> {
    const alreadyStopping = new Set(this.stoppingProviders.keys());
    const providers = (this.startedProviders.length > 0
      ? [...this.startedProviders].reverse()
      : [...this.providers].reverse())
      .filter((provider) => !alreadyStopping.has(provider));
    const results = await Promise.allSettled([
      ...this.stoppingProviders.values(),
      this.stopStartedProviders(providers)
    ]);
    const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, 'Multiple WhatsApp transport providers failed to stop.');
    }
  }

  private handlersForProvider(
    provider: TransportProviderBinding,
    index: number,
    handlers: TransportEventHandlers,
    forceFullEvents = false
  ): TransportEventHandlers {
    const providerId = provider.id as TransportProviderRuntimeId;
    if (forceFullEvents) {
      const routedLinkHandlers: TransportEventHandlers = {};
      if (handlers.onQrCode) {
        routedLinkHandlers.onQrCode = (qr: TransportQrCode) => handlers.onQrCode?.({ ...qr, providerId });
      }
      if (handlers.onPairingCode) {
        routedLinkHandlers.onPairingCode = (code: string) => handlers.onPairingCode?.(code, providerId);
      }
      if (handlers.onPairingCodeError) {
        routedLinkHandlers.onPairingCodeError = (message: string) => handlers.onPairingCodeError?.(message);
      }
      if (handlers.onReady) {
        routedLinkHandlers.onReady = (botWid, info) => {
          const readyInfo = readyInfoForProvider(providerId, info);
          return readyInfo ? handlers.onReady?.(botWid, readyInfo) : handlers.onReady?.(botWid);
        };
      }
      if (handlers.onDisconnected) {
        routedLinkHandlers.onDisconnected = (reason) => handlers.onDisconnected?.(reason);
      }
      return routedLinkHandlers;
    }
    if (!forceFullEvents && (provider.eventMode === 'silent' || (this.providerRole(provider, index) !== 'primary' && provider.eventMode !== 'full'))) {
      return {};
    }
    const routedHandlers: TransportEventHandlers = { ...handlers };
    if (handlers.onQrCode) {
      routedHandlers.onQrCode = (qr: TransportQrCode) => handlers.onQrCode?.({ ...qr, providerId });
    }
    if (handlers.onPairingCode) {
      routedHandlers.onPairingCode = (code: string) => handlers.onPairingCode?.(code, providerId);
    }
    if (handlers.onReady) {
      routedHandlers.onReady = (botWid, info) => {
        const readyInfo = readyInfoForProvider(providerId, info);
        return readyInfo ? handlers.onReady?.(botWid, readyInfo) : handlers.onReady?.(botWid);
      };
    }
    return routedHandlers;
  }

  private shouldStartLazily(provider: TransportProviderBinding, index: number): boolean {
    return this.mode === 'hybrid' &&
      this.providerRole(provider, index) === 'feature' &&
      provider.eagerStart !== true &&
      provider.eventMode !== 'full';
  }

  private isIsolatedEagerFeature(provider: TransportProviderBinding, index: number): boolean {
    return this.mode === 'hybrid' &&
      this.providerRole(provider, index) === 'feature' &&
      provider.eagerStart === true;
  }

  private async ensureProviderStarted(provider: TransportProviderBinding): Promise<void> {
    const stopping = this.stoppingProviders.get(provider);
    if (stopping) {
      await stopping;
    }
    if (this.failedIdleStops.has(provider)) {
      await this.stopProviderForRestart(provider);
    }
    if (!provider.capabilities.has('start') || this.startedProviders.includes(provider)) {
      return;
    }
    const existing = this.startingProviders.get(provider);
    if (existing) {
      await existing;
      return;
    }
    const started = provider.adapter.start({});
    this.startingProviders.set(provider, started);
    try {
      await started;
      this.providerStartErrors.delete(provider);
      if (!this.startedProviders.includes(provider)) {
        this.startedProviders = [...this.startedProviders, provider];
      }
    } catch (error) {
      this.providerStartErrors.set(provider, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.startingProviders.delete(provider);
    }
  }

  private async restartProviderWithHandlers(
    provider: TransportProviderBinding,
    index: number,
    handlers: TransportEventHandlers,
    forceFullEvents: boolean,
    options: { prepareLink?: boolean | undefined } = {}
  ): Promise<void> {
    await this.stopProviderForRestart(provider);
    if (options.prepareLink && provider.adapter.prepareLink) {
      await provider.adapter.prepareLink();
    }
    await this.startProviderWithHandlers(provider, index, handlers, forceFullEvents);
  }

  private async stopProviderForRestart(provider: TransportProviderBinding): Promise<void> {
    const starting = this.startingProviders.get(provider);
    if (starting) {
      await starting;
    }
    const stopping = this.stoppingProviders.get(provider);
    if (stopping) {
      await stopping;
    }
    if (!this.startedProviders.includes(provider)) {
      return;
    }
    if (!provider.capabilities.has('stop')) {
      throw new TransportCapabilityError('stop', this.providers.map((entry) => entry.id));
    }
    this.startedProviders = this.startedProviders.filter((entry) => entry !== provider);
    const stopped = Promise.resolve().then(() => provider.adapter.stop());
    this.stoppingProviders.set(provider, stopped);
    try {
      await stopped;
      this.failedIdleStops.delete(provider);
    } catch (error) {
      if (!this.startedProviders.includes(provider)) {
        this.startedProviders = [...this.startedProviders, provider];
      }
      throw error;
    } finally {
      this.stoppingProviders.delete(provider);
    }
  }

  private async startProviderWithHandlers(
    provider: TransportProviderBinding,
    index: number,
    handlers: TransportEventHandlers,
    forceFullEvents = false
  ): Promise<void> {
    if (!provider.capabilities.has('start') || this.startedProviders.includes(provider)) {
      return;
    }
    const existing = this.startingProviders.get(provider);
    if (existing) {
      await existing;
      return;
    }
    const started = provider.adapter.start(this.handlersForProvider(provider, index, handlers, forceFullEvents));
    this.startingProviders.set(provider, started);
    try {
      await started;
      this.providerStartErrors.delete(provider);
      if (!this.startedProviders.includes(provider)) {
        this.startedProviders = [...this.startedProviders, provider];
      }
    } catch (error) {
      this.providerStartErrors.set(provider, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.startingProviders.delete(provider);
    }
  }

  private async invokeProviderMethod<T>(
    provider: TransportProviderBinding,
    index: number,
    methodName: TransportMethodName,
    args: readonly unknown[]
  ): Promise<T> {
    const method = provider.adapter[methodName];
    if (typeof method !== 'function') {
      throw new TransportCapabilityError(methodName, this.providers.map((entry) => entry.id));
    }
    // Ordinary health reads are passive. Only an explicitly requested live check wakes Web.
    const passiveSnapshot = methodName === 'getPrivateProbeStatuses' &&
      !(isRecord(args[0]) && args[0].startIfIdle === true);
    const startsLazyProvider = this.shouldStartLazily(provider, index) && !passiveSnapshot;
    const canUseStartingProvider = STARTING_PROVIDER_SAFE_METHODS.has(methodName) &&
      this.startingProviders.has(provider);
    if (startsLazyProvider) {
      if (provider.id === 'web' && typeof args[0] === 'string' &&
          (methodName === 'canSendGroupHistoryBundle' ||
            (methodName === 'addParticipantsWithHistory' && Array.isArray(args[1])))) {
        const cached = provider.adapter.groupHistoryWithoutWeb?.(
          args[0],
          methodName === 'addParticipantsWithHistory' ? args[1] as string[] : undefined
        );
        if (cached !== undefined) {
          return cached as T;
        }
      }
      this.clearLazyProviderIdleTimer(provider);
      this.noteProviderInvocationStarted(provider);
    }
    try {
      if (startsLazyProvider && !canUseStartingProvider) {
        await this.ensureProviderStarted(provider);
      }
      const resolvedArgs = await this.resolveIdentityAddressArguments(provider, methodName, args);
      try {
        const invoke = async () => await Reflect.apply(method, provider.adapter, resolvedArgs) as T;
        if (passiveSnapshot || LOCAL_PROVIDER_METHODS.has(methodName) || !this.acquireNativeRequestSlot) return await invoke();
        await this.acquireNativeRequestSlot();
        return await runWithNativeOperationClock(this.acquireNativeRequestSlot, invoke);
      } catch (error) {
        throw normalizeStructuredTransportRateLimitError(error, {
          providerId: provider.id,
          method: methodName,
          outcome: 'unknown'
        });
      }
    } finally {
      if (startsLazyProvider) {
        this.noteProviderInvocationFinished(provider);
      }
    }
  }

  private async resolveIdentityAddressArguments(
    provider: TransportProviderBinding,
    methodName: TransportMethodName,
    args: readonly unknown[]
  ): Promise<readonly unknown[]> {
    if (!this.identityAddresses) {
      if (transportMethodRequiresIdentityAddresses(methodName)) {
        throw new Error(`Transport method ${methodName} requires IdentityAddressService.`);
      }
      return args;
    }
    const providerId = provider.id as TransportProviderRuntimeId;
    let resolvedArgs = [...args];
    if (PRIVATE_ADDRESS_FIRST_ARGUMENT_METHODS.has(methodName)) {
      const wid = String(args[0] ?? '');
      resolvedArgs[0] = await this.identityAddresses.resolveDeliveryAddress(wid, providerId);
    }
    if (GROUP_PARTICIPANT_ADDRESS_SECOND_ARGUMENT_METHODS.has(methodName)) {
      const wid = String(args[1] ?? '');
      resolvedArgs[1] = await this.identityAddresses.resolveGroupParticipantAddress(wid, providerId);
    }
    if (GROUP_PARTICIPANT_ADDRESS_ARRAY_SECOND_ARGUMENT_METHODS.has(methodName)) {
      const wids = Array.isArray(args[1]) ? args[1].map(String) : [];
      resolvedArgs[1] = await Promise.all(
        wids.map((wid) => this.identityAddresses!.resolveGroupParticipantAddress(wid, providerId))
      );
    }
    const sendOptionsIndex = sendAddressOptionsIndex(methodName);
    if (sendOptionsIndex !== undefined && args[sendOptionsIndex]) {
      resolvedArgs[sendOptionsIndex] = await this.resolveSendAddressOptions(
        args[sendOptionsIndex],
        providerId
      );
    }
    return resolvedArgs;
  }

  private async resolveSendAddressOptions(
    value: unknown,
    providerId: TransportProviderRuntimeId
  ): Promise<unknown> {
    if (!this.identityAddresses || !isRecord(value)) return value;
    const mentionedWids = Array.isArray(value.mentionedWids)
      ? await Promise.all(value.mentionedWids.map((wid) =>
          this.identityAddresses!.resolveMentionAddress(String(wid), providerId)))
      : undefined;
    const requiredRemoteChatId = typeof value.requiredRemoteChatId === 'string'
      ? await this.identityAddresses.resolveDeliveryAddress(value.requiredRemoteChatId, providerId)
      : undefined;
    const privateDeliveryFallback = isRecord(value.privateDeliveryFallback)
      ? {
          ...value.privateDeliveryFallback,
          ...(Array.isArray(value.privateDeliveryFallback.mentionedWids)
            ? {
                mentionedWids: await Promise.all(value.privateDeliveryFallback.mentionedWids.map((wid) =>
                  this.identityAddresses!.resolveMentionAddress(String(wid), providerId)))
              }
            : {})
        }
      : undefined;
    return {
      ...value,
      ...(mentionedWids ? { mentionedWids } : {}),
      ...(requiredRemoteChatId ? { requiredRemoteChatId } : {}),
      ...(privateDeliveryFallback ? { privateDeliveryFallback } : {})
    };
  }

  private noteProviderInvocationStarted(provider: TransportProviderBinding): void {
    this.activeProviderInvocations.set(provider, (this.activeProviderInvocations.get(provider) ?? 0) + 1);
  }

  private noteProviderInvocationFinished(provider: TransportProviderBinding): void {
    const current = this.activeProviderInvocations.get(provider) ?? 0;
    if (current <= 1) {
      this.activeProviderInvocations.delete(provider);
    } else {
      this.activeProviderInvocations.set(provider, current - 1);
    }
    this.scheduleLazyProviderIdleStop(provider);
  }

  private scheduleLazyProviderIdleStop(provider: TransportProviderBinding): void {
    this.clearLazyProviderIdleTimer(provider);
    if (this.shuttingDown || this.lazyProviderIdleTimeoutMs <= 0 ||
        !provider.capabilities.has('stop') || !this.shouldStartLazily(provider, this.providers.indexOf(provider)) ||
        !this.startedProviders.includes(provider)) {
      return;
    }
    if ((this.activeProviderInvocations.get(provider) ?? 0) > 0) {
      return;
    }
    const timer = setTimeout(() => {
      void this.stopIdleProvider(provider).catch((error) => {
        logger.warn({ error, providerId: provider.id }, 'Unable to stop idle WhatsApp transport provider');
      });
    }, this.lazyProviderIdleTimeoutMs);
    if (typeof timer === 'object' && typeof timer.unref === 'function') {
      timer.unref();
    }
    this.lazyProviderIdleTimers.set(provider, timer);
  }

  private async stopIdleProvider(provider: TransportProviderBinding): Promise<void> {
    this.clearLazyProviderIdleTimer(provider);
    if (this.shuttingDown || !this.shouldStartLazily(provider, this.providers.indexOf(provider))) {
      return;
    }
    if ((this.activeProviderInvocations.get(provider) ?? 0) > 0 || !this.startedProviders.includes(provider)) {
      this.scheduleLazyProviderIdleStop(provider);
      return;
    }
    try {
      await this.stopProviderForRestart(provider);
    } catch (error) {
      this.failedIdleStops.add(provider);
      this.scheduleLazyProviderIdleStop(provider);
      throw error;
    }
  }

  private clearLazyProviderIdleTimer(provider: TransportProviderBinding): void {
    const timer = this.lazyProviderIdleTimers.get(provider);
    if (!timer) {
      return;
    }
    clearTimeout(timer);
    this.lazyProviderIdleTimers.delete(provider);
  }

  private clearAllLazyProviderIdleTimers(): void {
    for (const provider of this.providers) {
      this.clearLazyProviderIdleTimer(provider);
    }
  }

  private orderedProviderEntries(): Array<{ provider: TransportProviderBinding; index: number }> {
    return this.providers
      .map((provider, index) => ({ provider, index }))
      .sort((left, right) => this.compareProviderEntries(left, right));
  }

  private compareProviderEntries(
    left: { provider: TransportProviderBinding; index: number },
    right: { provider: TransportProviderBinding; index: number }
  ): number {
    const primaryProviderId = this.primaryProviderId ?? this.providers.find((provider) => providerPrimaryEligible(provider))?.id ?? '';
    return compareTransportProvidersForRuntimeOrder(
      primaryProviderId,
      providerMetadataForBinding(left.provider),
      providerMetadataForBinding(right.provider)
    ) || left.index - right.index;
  }

  private compareProviderEntriesForMethod(
    methodName: TransportMethodName,
    left: { provider: TransportProviderBinding; index: number },
    right: { provider: TransportProviderBinding; index: number }
  ): number {
    const preferences = this.methodProviderPreferences.get(methodName);
    if (preferences) {
      const leftRank = preferences.get(left.provider.id) ?? Number.MAX_SAFE_INTEGER;
      const rightRank = preferences.get(right.provider.id) ?? Number.MAX_SAFE_INTEGER;
      if (leftRank !== rightRank) {
        return leftRank - rightRank;
      }
    }
    return this.compareProviderEntries(left, right);
  }
}

async function preflightDocumentArguments(args: readonly unknown[]): Promise<readonly unknown[]> {
  const file = args[1] as TransportFile | undefined;
  if (!file || typeof file !== 'object') {
    return args;
  }
  const buffer = await loadTransportFileBuffer(file, {
    operation: 'sendDocument',
    maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES
  });
  const preflightedArgs = [...args];
  preflightedArgs[1] = { ...file, buffer };
  return preflightedArgs;
}

function normalizeDisabledProviderMethods(
  policy: TransportProviderMethodPolicy | undefined
): Map<TransportProviderId, Set<TransportMethodName>> {
  const disabled = new Map<TransportProviderId, Set<TransportMethodName>>();
  for (const [providerId, methods] of Object.entries(policy?.disabled ?? {})) {
    const methodSet = new Set<TransportMethodName>();
    for (const method of methods ?? []) {
      if (TRANSPORT_METHOD_NAME_SET.has(method)) {
        methodSet.add(method);
      }
    }
    if (methodSet.size > 0) {
      disabled.set(providerId, methodSet);
    }
  }
  return disabled;
}

function normalizeMethodProviderPreferences(
  policy: TransportProviderMethodPolicy | undefined
): Map<TransportMethodName, Map<TransportProviderId, number>> {
  const preferences = new Map<TransportMethodName, Map<TransportProviderId, number>>();
  for (const [methodName, providerIds] of Object.entries(policy?.preferences ?? {})) {
    if (!TRANSPORT_METHOD_NAME_SET.has(methodName as TransportMethodName)) {
      continue;
    }
    const ranks = new Map<TransportProviderId, number>();
    for (const [index, providerId] of (providerIds ?? []).entries()) {
      if (!providerId || ranks.has(providerId)) {
        continue;
      }
      ranks.set(providerId, index);
    }
    if (ranks.size > 0) {
      preferences.set(methodName as TransportMethodName, ranks);
    }
  }
  return preferences;
}

function inferTransportRuntimeMode(providers: readonly TransportProviderBinding[]): TransportRuntimeMode {
  if (providers.some((provider) => providerPrimaryEligible(provider))) {
    return 'hybrid';
  }
  throw new Error('At least one socket WhatsApp transport provider is required.');
}

function normalizePrimaryProviderId(
  providers: readonly TransportProviderBinding[],
  requested: TransportProviderId | undefined
): TransportProviderId {
  if (requested) {
    const provider = providers.find((entry) => entry.id === requested);
    if (!provider) {
      throw new Error(`Primary transport provider ${requested} is not configured.`);
    }
    if (!providerPrimaryEligible(provider)) {
      throw new Error(`Primary transport provider ${requested} is not primary-eligible.`);
    }
    return requested;
  }
  const provider = providers.find((entry) => providerPrimaryEligible(entry));
  if (!provider) {
    throw new Error('A non-Web socket transport provider is required as primary.');
  }
  return provider.id;
}

function providerPrimaryEligible(provider: TransportProviderBinding): boolean {
  if (provider.primaryEligible !== undefined) {
    return provider.primaryEligible;
  }
  if (provider.kind) {
    return provider.kind === 'socket';
  }
  return isPrimaryEligibleTransportProviderId(provider.id);
}

function providerMetadataForBinding(provider: TransportProviderBinding): TransportProviderMetadata {
  const kind = provider.kind ?? transportProviderKind(provider.id);
  return {
    id: provider.id,
    label: provider.label ?? transportProviderLabel(provider.id),
    kind,
    primaryEligible: providerPrimaryEligible(provider),
    linkable: provider.linkable ?? isLinkableTransportProviderId(provider.id),
    defaultOrder: provider.defaultOrder ?? transportProviderDefaultOrder(provider.id),
    capabilities: sortedTransportMethodNames(provider.capabilities)
  };
}

async function withProviderStatusTimeout<T>(
  status: Promise<T>,
  providerId: TransportProviderId
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      status,
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(
            `${providerId} transport status timed out after ${TRANSPORT_PROVIDER_STATUS_TIMEOUT_MS}ms.`
          ));
        }, TRANSPORT_PROVIDER_STATUS_TIMEOUT_MS);
        if (typeof timeout === 'object' && typeof timeout.unref === 'function') {
          timeout.unref();
        }
      })
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

function isGroupChatId(chatId: string): boolean {
  return chatId.trim().toLowerCase().endsWith('@g.us');
}
