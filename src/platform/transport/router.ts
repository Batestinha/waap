import type {
  CommunityLinkedGroup,
  GroupMetadataSnapshot,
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
import {
  OPTIONAL_TRANSPORT_METHOD_NAME_SET,
  TRANSPORT_METHOD_NAME_SET,
  sortedTransportMethodNames,
  transportMethodOwnerProviderId,
  transportFeatureMethodNames,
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
import { isTransportProviderUnavailableError } from './transportErrors';
import { logger } from '../logging/logger';
import { acknowledgedPairingCodeValue } from './pairingCode';
import type { TransportProviderMethodPolicy } from './methodPolicy';
import {
  loadTransportFileBuffer,
  OUTBOUND_DOCUMENT_MAX_BYTES
} from './transportFileLoader';

const PRIVATE_ADDRESS_FIRST_ARGUMENT_METHODS = new Set<TransportMethodName>([
  'sendText',
  'sendPoll',
  'sendMedia',
  'sendDocument',
  'sendScheduledEvent',
  'syncChatHistory',
  'prepareChatHistoryForArchive',
  'getChatMessages',
  'downloadProfilePicture',
  'isKnownContact',
  'saveContactToAddressBook'
]);
const PRIVATE_ADDRESS_SECOND_ARGUMENT_METHODS = new Set<TransportMethodName>([
  'addParticipant',
  'removeParticipant',
  'promoteParticipant',
  'demoteParticipant',
  'approveMembershipRequest',
  'rejectMembershipRequest'
]);
const PRIVATE_ADDRESS_ARRAY_SECOND_ARGUMENT_METHODS = new Set<TransportMethodName>([
  'createGroup',
  'addParticipantsWithHistory'
]);

export type TransportProviderEventMode = 'full' | 'silent';

export interface TransportProviderBinding {
  id: TransportProviderId;
  adapter: TransportAdapter;
  capabilities: ReadonlySet<TransportMethodName>;
  label?: string | undefined;
  kind?: TransportProviderKind | undefined;
  primaryEligible?: boolean | undefined;
  linkable?: boolean | undefined;
  defaultOrder?: number | undefined;
  eventMode?: TransportProviderEventMode | undefined;
}

export interface TransportRouterOptions {
  mode?: TransportRuntimeMode | undefined;
  primaryProviderId?: TransportProviderId | undefined;
  lazyProviderIdleTimeoutMs?: number | undefined;
  methodPolicy?: TransportProviderMethodPolicy | undefined;
  identityAddresses?: {
    resolveDeliveryAddress(wid: string, providerId: TransportProviderRuntimeId): Promise<string>;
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

export type CommunityLinkVerificationObservedState = 'linked' | 'unlinked' | 'unavailable';

export interface CommunityLinkVerificationReadEvidence {
  source: 'group_metadata' | 'parent_linked_groups';
  state: CommunityLinkVerificationObservedState;
  providerId: TransportProviderId | null;
  attemptedProviderIds: readonly TransportProviderId[];
  failedProviderIds: readonly TransportProviderId[];
}

export interface CommunityLinkVerificationAttemptEvidence {
  attempt: number;
  metadata: CommunityLinkVerificationReadEvidence;
  parentList: CommunityLinkVerificationReadEvidence;
}

export interface TransportCommunityLinkVerificationPendingDetails {
  methodName: 'linkCommunityGroup' | 'unlinkCommunityGroup';
  providerId: TransportProviderId;
  childGroupJid: string;
  parentCommunityJid: string;
  expectedLinked: boolean;
  elapsedMs: number;
  attempts: readonly CommunityLinkVerificationAttemptEvidence[];
}

/**
 * The mutation-owning provider accepted a community link mutation, but the
 * authoritative read paths did not observe its result within the bounded
 * verification window. The mutation may still converge asynchronously, so
 * callers must not treat this as proof that WhatsApp rejected it or blindly
 * reissue the mutation.
 */
export class TransportCommunityLinkVerificationPendingError extends Error {
  readonly code = 'community_link_verification_pending';
  readonly providerAcknowledged = true;
  readonly methodName: 'linkCommunityGroup' | 'unlinkCommunityGroup';
  readonly providerId: TransportProviderId;
  readonly childGroupJid: string;
  readonly parentCommunityJid: string;
  readonly expectedLinked: boolean;
  readonly elapsedMs: number;
  readonly attempts: readonly CommunityLinkVerificationAttemptEvidence[];

  constructor(details: TransportCommunityLinkVerificationPendingDetails) {
    super(communityLinkVerificationPendingMessage(
      details.childGroupJid,
      details.parentCommunityJid,
      details.expectedLinked,
      details.providerId
    ));
    this.name = 'TransportCommunityLinkVerificationPendingError';
    this.methodName = details.methodName;
    this.providerId = details.providerId;
    this.childGroupJid = details.childGroupJid;
    this.parentCommunityJid = details.parentCommunityJid;
    this.expectedLinked = details.expectedLinked;
    this.elapsedMs = details.elapsedMs;
    this.attempts = details.attempts;
  }
}

export function createTransportRouter(providers: readonly TransportProviderBinding[], options: TransportRouterOptions = {}): TransportAdapter {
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
      const methodName = property as TransportMethodName;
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
  if (methodName === 'sendText' || methodName === 'sendMedia' || methodName === 'sendDocument') return 2;
  return undefined;
}

function transportMethodRequiresIdentityAddresses(methodName: TransportMethodName): boolean {
  return PRIVATE_ADDRESS_FIRST_ARGUMENT_METHODS.has(methodName)
    || PRIVATE_ADDRESS_SECOND_ARGUMENT_METHODS.has(methodName)
    || PRIVATE_ADDRESS_ARRAY_SECOND_ARGUMENT_METHODS.has(methodName);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class TransportRouterCore {
  private readonly providers: readonly TransportProviderBinding[];
  private readonly mode: TransportRuntimeMode;
  private primaryProviderId: TransportProviderId | undefined;
  private readonly lazyProviderIdleTimeoutMs: number;
  private readonly disabledProviderMethods: Map<TransportProviderId, Set<TransportMethodName>>;
  private readonly methodProviderPreferences: Map<TransportMethodName, Map<TransportProviderId, number>>;
  private readonly identityAddresses: TransportRouterOptions['identityAddresses'];
  private startedProviders: TransportProviderBinding[] = [];
  private readonly startingProviders = new Map<TransportProviderBinding, Promise<void>>();
  private readonly stoppingProviders = new Map<TransportProviderBinding, Promise<void>>();
  private readonly activeProviderInvocations = new Map<TransportProviderBinding, number>();
  private readonly lazyProviderIdleTimers = new Map<TransportProviderBinding, ReturnType<typeof setTimeout>>();
  private communityLinkMutationTail: Promise<void> = Promise.resolve();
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
  }

  async start(handlers: TransportEventHandlers): Promise<void> {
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
        await provider.adapter.start(this.handlersForProvider(provider, index, handlers));
        started.push(provider);
      }
      this.startedProviders = started;
    } catch (error) {
      await this.stopStartedProviders(started);
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.clearAllLazyProviderIdleTimers();
    if (this.stoppingProviders.size > 0) {
      await Promise.all([...this.stoppingProviders.values()]);
    }
    const providers = this.startedProviders.length > 0
      ? [...this.startedProviders].reverse()
      : [...this.providers].reverse();
    await this.stopStartedProviders(providers);
    this.startedProviders = [];
    this.handlers = {};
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
      components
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

  async invoke(methodName: TransportMethodName, args: readonly unknown[]): Promise<unknown> {
    if (methodName === 'start') {
      return this.start(args[0] as TransportEventHandlers);
    }
    if (methodName === 'stop') {
      return this.stop();
    }
    const providers = this.providersFor(methodName);
    if (providers.length === 0) {
      throw new TransportCapabilityError(methodName, this.providers.map((entry) => entry.id));
    }
    if (methodName === 'sendDocument') {
      args = await preflightDocumentArguments(args);
    }
    if (methodName === 'getPollVotes') {
      return this.collectPollVotes(args);
    }
    if (methodName === 'getChatMessages') {
      return this.getChatMessagesWithPrivateReadback(args);
    }
    if (methodName === 'createGroup') {
      return this.createGroupWithSocketFallback(args);
    }
    if (methodName === 'linkCommunityGroup') {
      return this.communityLinkWithOwnedProvider(methodName, args, true);
    }
    if (methodName === 'unlinkCommunityGroup') {
      return this.communityLinkWithOwnedProvider(methodName, args, false);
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
          votesByVoter.set(vote.voterWid, vote);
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

  private async getChatMessagesWithPrivateReadback(args: readonly unknown[]): Promise<NormalizedMessage[]> {
    const chatId = String(args[0] ?? '');
    const providers = this.providersFor('getChatMessages');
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
    let operationError: unknown;
    for (const provider of providers) {
      const index = this.providers.indexOf(provider);
      try {
        return await this.invokeProviderMethod(provider, index, 'createGroup', args);
      } catch (error) {
        if (isTransportProviderUnavailableError(error)) {
          unavailableError = error;
          continue;
        }
        if (this.shouldFallbackCreateGroupProvider(provider, error)) {
          operationError = error;
          logger.warn({ error, providerId: provider.id }, 'WhatsApp createGroup failed on provider; trying next socket provider');
          continue;
        }
        throw error;
      }
    }
    if (operationError) {
      throw operationError;
    }
    if (unavailableError) {
      throw unavailableError;
    }
    throw new TransportCapabilityError('createGroup', this.providers.map((entry) => entry.id));
  }

  private shouldFallbackCreateGroupProvider(provider: TransportProviderBinding, error: unknown): boolean {
    if (this.mode !== 'hybrid' || !providerPrimaryEligible(provider)) {
      return false;
    }
    const message = error instanceof Error ? error.message : String(error);
    return /\bcreateGroup\b/i.test(message) ||
      /info query returned status (?:400|429): (?:bad-request|rate-overlimit)/i.test(message) ||
      /CreateGroupError/i.test(message) ||
      /account_reachout_restricted/i.test(message);
  }

  private async communityLinkWithOwnedProvider(
    methodName: 'linkCommunityGroup' | 'unlinkCommunityGroup',
    args: readonly unknown[],
    shouldBeLinked: boolean
  ): Promise<void> {
    return this.serializeCommunityLinkMutation(async () => {
      await this.executeCommunityLinkWithOwnedProvider(methodName, args, shouldBeLinked);
    });
  }

  private async executeCommunityLinkWithOwnedProvider(
    methodName: 'linkCommunityGroup' | 'unlinkCommunityGroup',
    args: readonly unknown[],
    shouldBeLinked: boolean
  ): Promise<void> {
    const provider = this.providersFor(methodName)[0];
    if (!provider) {
      throw new TransportCapabilityError(methodName, this.providers.map((entry) => entry.id));
    }
    const childGroupJid = String(args[0] ?? '');
    const parentCommunityJid = String(args[1] ?? '');
    const verificationStartedAt = Date.now();
    let operationError: unknown;
    try {
      await this.invokeProviderMethod<void>(
        provider,
        this.providers.indexOf(provider),
        methodName,
        args.slice(0, 2)
      );
    } catch (error) {
      operationError = error;
      logger.warn(
        { error, providerId: provider.id, childGroupJid, parentCommunityJid },
        'WhatsApp community link owner returned an error; verifying the resulting state'
      );
    }
    const verification = await this.verifyCommunityLinkState(
      childGroupJid,
      parentCommunityJid,
      shouldBeLinked
    );
    if (verification.confirmed) {
      return;
    }
    if (operationError) {
      logger.warn(
        {
          error: operationError,
          providerId: provider.id,
          methodName,
          childGroupJid,
          parentCommunityJid,
          expectedLinked: shouldBeLinked,
          elapsedMs: Math.max(0, Date.now() - verificationStartedAt),
          verificationAttempts: verification.attempts
        },
        'WhatsApp community link owner error remained unconfirmed by authoritative readback'
      );
      throw operationError;
    }
    const pendingError = new TransportCommunityLinkVerificationPendingError({
      methodName,
      providerId: provider.id,
      childGroupJid,
      parentCommunityJid,
      expectedLinked: shouldBeLinked,
      elapsedMs: Math.max(0, Date.now() - verificationStartedAt),
      attempts: verification.attempts
    });
    logger.warn(
      {
        errorCode: pendingError.code,
        providerAcknowledged: pendingError.providerAcknowledged,
        providerId: pendingError.providerId,
        methodName: pendingError.methodName,
        childGroupJid: pendingError.childGroupJid,
        parentCommunityJid: pendingError.parentCommunityJid,
        expectedLinked: pendingError.expectedLinked,
        elapsedMs: pendingError.elapsedMs,
        verificationAttempts: pendingError.attempts
      },
      'WhatsApp community link mutation was acknowledged but authoritative verification remains pending'
    );
    throw pendingError;
  }

  private serializeCommunityLinkMutation(operation: () => Promise<void>): Promise<void> {
    const current = this.communityLinkMutationTail.then(operation, operation);
    this.communityLinkMutationTail = current.then(
      () => undefined,
      () => undefined
    );
    return current;
  }

  private async verifyCommunityLinkState(
    childGroupJid: string,
    parentCommunityJid: string,
    shouldBeLinked: boolean
  ): Promise<{
    confirmed: boolean;
    attempts: readonly CommunityLinkVerificationAttemptEvidence[];
  }> {
    const attempts: CommunityLinkVerificationAttemptEvidence[] = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (attempt > 0) {
        await sleep(500);
      }
      const metadataLinked = await this.readCommunityLinkStateFromMetadata(
        childGroupJid,
        parentCommunityJid
      );
      if (observedCommunityLinkState(metadataLinked.state) === shouldBeLinked) {
        attempts.push({
          attempt: attempt + 1,
          metadata: metadataLinked,
          parentList: unreadCommunityLinkEvidence('parent_linked_groups')
        });
        return { confirmed: true, attempts };
      }
      const parentListLinked = await this.readCommunityLinkStateFromParent(
        parentCommunityJid,
        childGroupJid
      );
      attempts.push({
        attempt: attempt + 1,
        metadata: metadataLinked,
        parentList: parentListLinked
      });
      if (observedCommunityLinkState(parentListLinked.state) === shouldBeLinked) {
        return { confirmed: true, attempts };
      }
    }
    return { confirmed: false, attempts };
  }

  private async readCommunityLinkStateFromMetadata(
    childGroupJid: string,
    parentCommunityJid: string
  ): Promise<CommunityLinkVerificationReadEvidence> {
    const attemptedProviderIds: TransportProviderId[] = [];
    const failedProviderIds: TransportProviderId[] = [];
    for (const provider of this.communityLinkReadProviders('getGroupMetadataSnapshot')) {
      attemptedProviderIds.push(provider.id);
      try {
        const metadata = await this.invokeProviderMethod<GroupMetadataSnapshot>(
          provider,
          this.providers.indexOf(provider),
          'getGroupMetadataSnapshot',
          [childGroupJid]
        );
        return {
          source: 'group_metadata',
          state: metadata.linkedParent === parentCommunityJid ? 'linked' : 'unlinked',
          providerId: provider.id,
          attemptedProviderIds,
          failedProviderIds
        };
      } catch (error) {
        failedProviderIds.push(provider.id);
        if (!isTransportProviderUnavailableError(error)) {
          logger.warn({ error, providerId: provider.id, childGroupJid }, 'Unable to verify WhatsApp community link from group metadata');
        }
      }
    }
    return {
      source: 'group_metadata',
      state: 'unavailable',
      providerId: null,
      attemptedProviderIds,
      failedProviderIds
    };
  }

  private async readCommunityLinkStateFromParent(
    parentCommunityJid: string,
    childGroupJid: string
  ): Promise<CommunityLinkVerificationReadEvidence> {
    const attemptedProviderIds: TransportProviderId[] = [];
    const failedProviderIds: TransportProviderId[] = [];
    for (const provider of this.communityLinkReadProviders('getCommunityLinkedGroups')) {
      attemptedProviderIds.push(provider.id);
      try {
        const linkedGroups = await this.invokeProviderMethod<CommunityLinkedGroup[]>(
          provider,
          this.providers.indexOf(provider),
          'getCommunityLinkedGroups',
          [parentCommunityJid]
        );
        return {
          source: 'parent_linked_groups',
          state: linkedGroups.some((group) => group.chatId === childGroupJid) ? 'linked' : 'unlinked',
          providerId: provider.id,
          attemptedProviderIds,
          failedProviderIds
        };
      } catch (error) {
        failedProviderIds.push(provider.id);
        if (!isTransportProviderUnavailableError(error)) {
          logger.warn({ error, providerId: provider.id, parentCommunityJid }, 'Unable to verify WhatsApp community link from parent linked-group list');
        }
      }
    }
    return {
      source: 'parent_linked_groups',
      state: 'unavailable',
      providerId: null,
      attemptedProviderIds,
      failedProviderIds
    };
  }

  private communityLinkReadProviders(
    methodName: 'getGroupMetadataSnapshot' | 'getCommunityLinkedGroups'
  ): TransportProviderBinding[] {
    const providers = this.providersFor(methodName);
    const stableReader = providers.find((provider) => provider.id === 'whatsmeow');
    const socketReaders = providers.filter((provider) =>
      provider !== stableReader && providerPrimaryEligible(provider)
    );
    return stableReader ? [stableReader, ...socketReaders] : socketReaders;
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
      const snapshot = await provider.adapter.getTransportStatus?.();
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
      provider.eventMode !== 'full';
  }

  private async ensureProviderStarted(provider: TransportProviderBinding): Promise<void> {
    const stopping = this.stoppingProviders.get(provider);
    if (stopping) {
      try {
        await stopping;
      } catch (error) {
        if (this.startedProviders.includes(provider)) {
          return;
        }
        throw error;
      }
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
      if (!this.startedProviders.includes(provider)) {
        this.startedProviders = [...this.startedProviders, provider];
      }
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
    const stopped = provider.adapter.stop();
    this.stoppingProviders.set(provider, stopped);
    try {
      await stopped;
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
      if (!this.startedProviders.includes(provider)) {
        this.startedProviders = [...this.startedProviders, provider];
      }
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
    const lazy = this.shouldStartLazily(provider, index);
    if (lazy) {
      this.clearLazyProviderIdleTimer(provider);
      await this.ensureProviderStarted(provider);
      this.noteProviderInvocationStarted(provider);
    }
    try {
      const resolvedArgs = await this.resolveIdentityAddressArguments(provider, methodName, args);
      return await Reflect.apply(method, provider.adapter, resolvedArgs) as T;
    } finally {
      if (lazy) {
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
    if (PRIVATE_ADDRESS_SECOND_ARGUMENT_METHODS.has(methodName)) {
      const wid = String(args[1] ?? '');
      resolvedArgs[1] = await this.identityAddresses.resolveDeliveryAddress(wid, providerId);
    }
    if (PRIVATE_ADDRESS_ARRAY_SECOND_ARGUMENT_METHODS.has(methodName)) {
      const wids = Array.isArray(args[1]) ? args[1].map(String) : [];
      resolvedArgs[1] = await Promise.all(
        wids.map((wid) => this.identityAddresses!.resolveDeliveryAddress(wid, providerId))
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
    if (this.lazyProviderIdleTimeoutMs <= 0 || !this.startedProviders.includes(provider)) {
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
    if ((this.activeProviderInvocations.get(provider) ?? 0) > 0 || !this.startedProviders.includes(provider)) {
      this.scheduleLazyProviderIdleStop(provider);
      return;
    }
    this.startedProviders = this.startedProviders.filter((entry) => entry !== provider);
    const stopping = provider.adapter.stop();
    this.stoppingProviders.set(provider, stopping);
    try {
      await stopping;
    } catch (error) {
      if (!this.startedProviders.includes(provider)) {
        this.startedProviders = [...this.startedProviders, provider];
      }
      throw error;
    } finally {
      this.stoppingProviders.delete(provider);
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

function communityLinkVerificationPendingMessage(
  childGroupJid: string,
  parentCommunityJid: string,
  shouldBeLinked: boolean,
  providerId: TransportProviderId
): string {
  return shouldBeLinked
    ? `WhatsApp community link is pending verification after ${providerId} acknowledged the mutation: ${childGroupJid} has not yet been observed as linked to ${parentCommunityJid}.`
    : `WhatsApp community unlink is pending verification after ${providerId} acknowledged the mutation: ${childGroupJid} has not yet been observed as unlinked from ${parentCommunityJid}.`;
}

function observedCommunityLinkState(state: CommunityLinkVerificationObservedState): boolean | undefined {
  if (state === 'linked') return true;
  if (state === 'unlinked') return false;
  return undefined;
}

function unreadCommunityLinkEvidence(
  source: CommunityLinkVerificationReadEvidence['source']
): CommunityLinkVerificationReadEvidence {
  return {
    source,
    state: 'unavailable',
    providerId: null,
    attemptedProviderIds: [],
    failedProviderIds: []
  };
}

function isGroupChatId(chatId: string): boolean {
  return chatId.trim().toLowerCase().endsWith('@g.us');
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
