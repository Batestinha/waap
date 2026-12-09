import type {
  GroupControlReadOptions,
  PollVoteReadback,
  PollVoteUpdate,
  TransportAdapter,
  TransportEventHandlers,
  TransportProviderRuntimeId,
  TransportProviderStatus,
  TransportQrCode,
  TransportReadyInfo,
  TransportStatusSnapshot,
  TransportFile
} from './transportTypes';
import { mergePollVoteRevision } from './pollVoteOrdering';
import {
  OPTIONAL_TRANSPORT_METHOD_NAME_SET,
  TRANSPORT_METHOD_NAME_SET,
  sortedTransportMethodNames,
  transportFeatureMethodNames,
  type RoutedTransportMethodName,
  type TransportMethodName,
  type TransportProviderId
} from './capabilities';
import {
  isTransportProviderUnavailableError,
  normalizeStructuredTransportRateLimitError,
  TransportProviderUnavailableError
} from './transportErrors';
import { logger } from '../logging/logger';
import {
  loadTransportFileBuffer,
  OUTBOUND_DOCUMENT_MAX_BYTES
} from './transportFileLoader';
import type { GroupControlGovernorRuntime } from './groupControlGovernor';
import { groupMessageTargetChatId, isGroupMessageOperation, privateSendTargetChatId, type PrivateMessageSafety, HOST_AUTHENTICATION_CODE_SEND, CREW_RESERVED_PRIVATE_SEND } from './privateMessageSafety';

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
  'sendContacts',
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

/**
 * The one WhatsApp transport a process runs on (whatsmeow since 12-09): its adapter and the methods it serves. There
 * is no other provider to fall back to, prefer or switch to.
 */
export interface TransportProviderBinding {
  id: TransportProviderId;
  adapter: TransportAdapter;
  capabilities: ReadonlySet<TransportMethodName>;
}

export interface TransportRouterOptions {
  groupControlGovernor: GroupControlGovernorRuntime;
  /** Account-wide limits on private messages, applied to every sender before any provider is called. */
  privateMessageSafety?: PrivateMessageSafety | undefined;
  closeNativeGroupMutationPacer?: (() => void) | undefined;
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

/**
 * The transport over its one provider: resolves addresses, tags events with the provider, reports its status, and
 * leaves unserved optional methods absent.
 */
export function createTransportRouter(
  provider: TransportProviderBinding,
  options: TransportRouterOptions
): TransportAdapter {
  const core = new TransportRouterCore(provider, options);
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
  if (methodName === 'sendText' || methodName === 'sendMedia' || methodName === 'sendStickerPack' || methodName === 'sendContacts' || methodName === 'sendDocument') return 2;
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
  private readonly provider: TransportProviderBinding;
  private readonly identityAddresses: TransportRouterOptions['identityAddresses'];
  private readonly groupControlGovernor: GroupControlGovernorRuntime;
  private readonly privateMessageSafety: PrivateMessageSafety | undefined;
  private readonly closeNativeGroupMutationPacer: (() => void) | undefined;
  private started = false;

  constructor(provider: TransportProviderBinding, options: TransportRouterOptions) {
    this.provider = provider;
    this.identityAddresses = options.identityAddresses;
    this.groupControlGovernor = options.groupControlGovernor;
    this.privateMessageSafety = options.privateMessageSafety;
    this.closeNativeGroupMutationPacer = options.closeNativeGroupMutationPacer;
  }

  async start(handlers: TransportEventHandlers): Promise<void> {
    if (!this.provider.capabilities.has('start')) {
      return;
    }
    await this.provider.adapter.start(this.routedHandlers(handlers));
    this.started = true;
  }

  async stop(): Promise<void> {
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
      this.stopProviderForShutdown(),
      ...(this.privateMessageSafety ? [this.privateMessageSafety.close()] : [])
    ]);
    this.started = false;
    failures.push(...results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []));
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, 'The group-control governor and the WhatsApp provider failed to stop.');
    }
  }

  private async stopProviderForShutdown(): Promise<void> {
    if (this.provider.capabilities.has('stop')) {
      await this.provider.adapter.stop();
    }
  }

  /** Whether the provider serves the method; the router leaves an unserved optional method absent. */
  hasProviderFor(methodName: TransportMethodName): boolean {
    if (!this.provider.capabilities.has(methodName)) {
      return false;
    }
    if (methodName === 'start' || methodName === 'stop') {
      return true;
    }
    return typeof this.provider.adapter[methodName] === 'function';
  }

  async getTransportStatus(): Promise<TransportStatusSnapshot> {
    const component = await this.providerStatus();
    return {
      mode: 'hybrid',
      ...(component.ready ? { activeProviderId: component.providerId } : {}),
      fallbackActive: false,
      components: [component]
    };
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
      await this.privateMessageSafety.admitGroupMessage(groupMessageTargetChatId(args));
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
    if (!this.hasProviderFor(methodName) || (requiredProviderId && requiredProviderId !== this.provider.id)) {
      if (requiredProviderId) {
        throw new TransportProviderUnavailableError(
          requiredProviderId,
          `Required WhatsApp transport provider ${requiredProviderId} is unavailable for ${methodName}.`
        );
      }
      throw new TransportCapabilityError(methodName, [this.provider.id]);
    }
    if (methodName === 'sendDocument') {
      args = await preflightDocumentArguments(args);
    }
    if (methodName === 'getPollVotes') {
      return this.readPollVotes(args);
    }
    return this.invokeProviderMethod(methodName, args);
  }

  /** A poll's votes, never failing: a provider that cannot read them answers an incomplete readback. */
  private async readPollVotes(args: readonly unknown[]): Promise<PollVoteReadback> {
    const requestedPollWaMsgId = String(args[0] ?? '');
    try {
      const readback = await this.invokeProviderMethod<PollVoteReadback>('getPollVotes', args);
      if (!readback || !Array.isArray(readback.votes)) {
        logger.warn({ providerId: this.provider.id }, 'WhatsApp transport returned an invalid poll readback');
      } else {
        if (readback.coverage === 'complete') {
          return readback;
        }
        const votesByVoter = new Map<string, PollVoteUpdate>();
        for (const vote of readback.votes) {
          votesByVoter.set(vote.voterWid, mergePollVoteRevision(votesByVoter.get(vote.voterWid), vote));
        }
        return {
          pollWaMsgId: readback.pollWaMsgId || requestedPollWaMsgId,
          coverage: 'incomplete',
          source: readback.source,
          votes: [...votesByVoter.values()],
          reason: readback.reason ?? 'no_provider_established_complete_readback'
        };
      }
    } catch (error) {
      if (!isTransportProviderUnavailableError(error)) {
        logger.warn({ error, providerId: this.provider.id }, 'Unable to read poll votes from WhatsApp transport provider');
      }
    }
    return {
      pollWaMsgId: requestedPollWaMsgId,
      coverage: 'incomplete',
      source: 'transport-router',
      votes: [],
      reason: 'all_poll_readback_providers_unavailable'
    };
  }

  private async providerStatus(): Promise<TransportProviderStatus> {
    const provider = this.provider;
    const providerId = provider.id as TransportProviderRuntimeId;
    const capabilities = sortedTransportMethodNames(provider.capabilities);
    const features = transportFeatureMethodNames(capabilities);
    const catalog = { capabilities, features, effectiveFeatures: features };
    try {
      const status = provider.adapter.getTransportStatus?.();
      const snapshot = status
        ? await withProviderStatusTimeout(status, provider.id)
        : undefined;
      const component = snapshot?.components.find((entry) => entry.providerId === provider.id) ?? snapshot?.components[0];
      if (component) {
        return {
          ...component,
          providerId,
          role: 'primary',
          ...catalog
        };
      }
    } catch (error) {
      return {
        providerId,
        role: 'primary',
        ready: false,
        connected: false,
        state: 'unavailable',
        ...catalog,
        message: error instanceof Error ? error.message : String(error)
      };
    }
    return {
      providerId,
      role: 'primary',
      ready: false,
      connected: this.started,
      state: this.started ? 'starting' : 'disconnected',
      ...catalog,
      message: `${provider.id} transport status is not available.`
    };
  }

  /** The handlers the provider gets: QR codes, pairing codes and readiness carry its id. */
  private routedHandlers(handlers: TransportEventHandlers): TransportEventHandlers {
    const providerId = this.provider.id as TransportProviderRuntimeId;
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

  private async invokeProviderMethod<T>(
    methodName: TransportMethodName,
    args: readonly unknown[]
  ): Promise<T> {
    const provider = this.provider;
    const method = provider.adapter[methodName];
    if (typeof method !== 'function') {
      throw new TransportCapabilityError(methodName, [provider.id]);
    }
    const resolvedArgs = await this.resolveIdentityAddressArguments(methodName, args);
    try {
      return await Reflect.apply(method, provider.adapter, resolvedArgs) as T;
    } catch (error) {
      throw normalizeStructuredTransportRateLimitError(error, {
        providerId: provider.id,
        method: methodName,
        outcome: 'unknown'
      });
    }
  }

  private async resolveIdentityAddressArguments(
    methodName: TransportMethodName,
    args: readonly unknown[]
  ): Promise<readonly unknown[]> {
    if (!this.identityAddresses) {
      if (transportMethodRequiresIdentityAddresses(methodName)) {
        throw new Error(`Transport method ${methodName} requires IdentityAddressService.`);
      }
      return args;
    }
    const providerId = this.provider.id as TransportProviderRuntimeId;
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
