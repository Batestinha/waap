import type { ChatOperation, ContactOperation } from '../../../packages/plugin-sdk/src/operator-whatsapp';
import type { Client as OperatorWebClient } from 'whatsapp-web.js';
import { Location as WebLocation, ScheduledEvent as WebScheduledEvent } from 'whatsapp-web.js';
import { splitTemplateTransportText } from '../templates/resolvedMessage';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppConfig } from '../config/runtimeConfig';
import type { GroupParticipantIdentityEvidence } from '../identity/groupParticipantIdentityEvidence';
import { logger } from '../logging/logger';
import { cleanupStaleChromiumProfileLocks, isChromiumProfileLockError } from './chromiumProfileLock';
import { createWhatsappClient, normalizePairingPhoneNumber } from './clientFactory';
import {
  equivalentWhatsAppMessageIds,
  normalizeWhatsAppMessageId,
  whatsAppMessageIdAliases
} from './messageIds';
import { normalizeWhatsappWebMessage } from './whatsappWebNormalizer';
import { downloadProfilePictureUrl } from './profilePicture';
import { whatsappWebLibrary } from './whatsappWebLibrary';
import { normalizePollVote, normalizePollVoteEvent } from './pollVoteNormalizer';
import { mergePollVoteRevision } from './pollVoteOrdering';
import { acceptedPairingCode } from './pairingCode';
import { qrCodeMatrix } from './qrCodeMatrix';
import { preparePollContent } from './pollContract';
import { recordTransportRawError } from './rawErrorLog';
import { assertStickerSendable, whatsappOutboundMimeType } from './mediaMimeType';
import {
  loadTransportFileBuffer,
  NODE_BASE64_MAX_INPUT_BYTES,
  OUTBOUND_DOCUMENT_MAX_BYTES
} from './transportFileLoader';
import {
  findTransportRateLimitError,
  isDefinitelyNotSentTransportError,
  isPrivateAddressUnavailableTransportError,
  isTransportProviderUnavailableError,
  normalizeStructuredTransportRateLimitError,
  TransportDeliveryError,
  TransportProviderUnavailableError,
  TransportRateLimitError
} from './transportErrors';
import {
  quotedMessageIdFromQuotePolicy,
  quotePolicyFromQuotedMessageId
} from './transportTypes';
import {
  formatPrivateDeliveryFallbackText,
  normalizePrivateDeliveryFallback
} from './privateDeliveryFallback';
import { NativeGroupMutationPacer } from './nativeGroupMutationPacer';
import {
  groupHistoryMessageCount,
  type PrepareAddedGroupHistory,
  type SendGroupHistoryBundleResult
} from './groupHistoryBundle';
import {
  observeCreatedGroupParticipantRateLimit,
  observeTransportRateLimit
} from './transportRateLimitObservation';
import {
  executePrivateProbe,
  getPrivateProbeHealthReport,
  installedWhatsappWebJsVersion,
  type PrivateProbeCommunityLinkedGroup,
  type PrivateProbeCreatedCommunity,
  type PrivateProbeCreatedGroup,
  type PrivateProbeHistoryBundleCheckResult,
  type PrivateProbeId,
  type PrivateProbeQuoteInspectResult,
  type PrivateProbeState
} from './privateProbes';
import type {
  AddParticipantWithHistoryResult,
  AddParticipantsWithHistoryOptions,
  AddParticipantsWithHistoryResult,
  AddParticipantResult,
  RequiredGroupCreatorAddResult,
  RequiredGroupCreatorAddClaim,
  ChatHistoryPreparationOptions,
  ChatHistoryPreparationResult,
  ChatMessageFetchOptions,
  CommunityLinkedGroup,
  CommunityPendingInviteV4ClearResult,
  CommunityGroupSuggestion,
  CommunityGroupSuggestionRejectionResult,
  CommunitySubgroupLinkProbe,
  CommunitySubgroupLinkRearmResult,
  CreateCommunityOptions,
  CreateGroupOptions,
  CreatedCommunity,
  CreatedCommunitySubgroupCandidate,
  CreatedGroup,
  CreatedGroupParticipantResult,
  DownloadedMedia,
  GroupCapabilities,
  GroupMetadataSnapshot,
  GroupParticipant,
  GroupHistoryShareMode,
  GroupSettingsPatch,
  GroupSettingsReconciliationResult,
  JsonValue,
  KnownChat,
  KnownContact,
  KnownGroup,
  NormalizedMessage,
  NormalizedParticipantChangeEvent,
  OutboundAddressMode,
  OutboundSendAttempt,
  OutboundSendResult,
  PendingInviteV4ProviderEvidence,
  PollVoteReadback,
  PollVoteReadbackOptions,
  PollVoteUpdate,
  PrivateDeliveryFallback,
  QuotePolicy,
  QuotedMessageChainOptions,
  ScheduledEventInput,
  SendDocumentOptions,
  SendMediaOptions,
  SendPollConfig,
  SendTextOptions,
  TransportAdapter,
  WhatsAppUserProfileNames,
  TransportEventHandlers,
  TransportFile,
  TransportPairingCode,
  TransportPrivateProbeHealthReport,
  TransportQrCode,
  TransportStatusSnapshot
} from './transportTypes';
import { WEB_LOGGED_OUT_REASONS, webLoggedOutMessage } from './providerLogout';

type WhatsappClientLike = {
  initialize(): Promise<void>;
  destroy(): Promise<void>;
  logout?(): Promise<void>;
  on(event: string, listener: (...args: any[]) => void): void;
  removeAllListeners?(): void;
  setDisplayName?(displayName: string): Promise<boolean>;
  sendMessage(chatId: string, content: unknown, options?: Record<string, unknown>): Promise<any>;
  createGroup?(title: string, participants?: string[], options?: CreateGroupOptions): Promise<any>;
  getChats(): Promise<any[]>;
  getContacts?(): Promise<any[]>;
  getContactLidAndPhone?(userIds: string | string[]): Promise<Array<{ lid?: string; pn?: string }>>;
  getChatById(chatId: string): Promise<any>;
  getContactById?(contactId: string): Promise<any>;
  getProfilePicUrl?(contactId: string): Promise<string>;
  getPollVotes?(messageId: string): Promise<any[]>;
  getMessageById?(messageId: string): Promise<any | null>;
  syncHistory?(chatId: string): Promise<boolean>;
  attachEventListeners?(): Promise<void>;
  pupPage?: {
    evaluate<T>(pageFunction: (...args: any[]) => T | Promise<T>, ...args: any[]): Promise<T>;
  };
  info?: {
    wid?: {
      _serialized?: string;
      user?: string;
    };
    pushname?: string;
    platform?: string;
  };
};

const DEFAULT_MESSAGE_CACHE_LIMIT = 500;
const DEFAULT_HISTORY_PREPARATION_WAIT_MS = 4_000;
const MAX_HISTORY_PREPARATION_WAIT_MS = 30_000;
const READY_FALLBACK_POLL_INTERVAL_MS = 1_000;
const READY_FALLBACK_MAX_POLLS = 120;
const DEFAULT_WEB_FEATURE_START_TIMEOUT_MS = 120_000;
const ACK_ERROR = -1;
const ACK_SERVER = 1;
const DEFAULT_DELIVERY_ACK_TIMEOUT_MS = 30_000;
const MAX_RECENT_ACKS = 1_000;

interface AckWaiter {
  resolve: (ack: number) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PrivateOutboundCandidate {
  addressMode: OutboundAddressMode;
  chatId: string;
  usePrivatePageSend: boolean;
}

interface PrivateSendRequest {
  targetChatId: string;
  content: string;
  options: Record<string, unknown>;
}

interface WhatsappWebJsAdapterOptions {
  prepareAddedGroupHistory?: PrepareAddedGroupHistory;
  messageCacheLimit?: number | undefined;
  createClient?: ((config: AppConfig) => WhatsappClientLike) | undefined;
  nativeGroupMutationPacer?: NativeGroupMutationPacer | undefined;
}

interface WebClientStartAttempt {
  id: number;
  active: boolean;
  clients: Set<WhatsappClientLike>;
}

class WebFeatureStartTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`WhatsApp Web feature provider startup timed out after ${timeoutMs}ms.`);
    this.name = 'WebFeatureStartTimeoutError';
  }
}

class WebFeatureStartSupersededError extends Error {
  constructor() {
    super('WhatsApp Web feature provider startup was superseded.');
    this.name = 'WebFeatureStartSupersededError';
  }
}

const GROUP_HISTORY_GATE_TTL_MS = 10 * 60_000;
const GROUP_HISTORY_GATE_MAX_ENTRIES = 256;

export class WhatsappWebJsAdapter implements TransportAdapter {
  private client: WhatsappClientLike | undefined;
  private clientPendingDestroy: WhatsappClientLike | undefined;
  private disabledHistoryGroups = new Map<string, number>();
  private historyGateAccount: string | undefined;
  private handlers: TransportEventHandlers = {};
  private readonly messageCache = new Map<string, any>();
  private readonly deliveredMessageIds = new Set<string>();
  private readonly messageCacheLimit: number;
  private readonly createClient: (config: AppConfig) => WhatsappClientLike;
  private readonly prepareAddedGroupHistory: PrepareAddedGroupHistory | undefined;
  private readonly nativeGroupMutations: NativeGroupMutationPacer;
  private pairingCodeRequest: Promise<TransportPairingCode> | undefined;
  private lastPairingCodeRequestAt = 0;
  private readonly privateProbeState = new Map<string, PrivateProbeState>();
  private readyDelivered = false;
  /** Set when WhatsApp removed this linked device (see providerLogout.ts); cleared by the next ready. */
  private loggedOutMessage: string | undefined;
  private readyDeliveryInFlight: Promise<void> | undefined;
  private readyFallbackTimer: ReturnType<typeof setInterval> | undefined;
  private readyFallbackPolls = 0;
  private readyFallbackEventListenersAttached = false;
  private readonly ackWaiters = new Map<string, AckWaiter[]>();
  private readonly recentAcks = new Map<string, number>();
  private nextStartAttemptId = 0;
  private startAttempt: WebClientStartAttempt | undefined;

  constructor(
    private readonly config: AppConfig,
    options: WhatsappWebJsAdapterOptions = {}
  ) {
    this.prepareAddedGroupHistory = options.prepareAddedGroupHistory;
    this.messageCacheLimit = normalizeMessageCacheLimit(options.messageCacheLimit);
    this.createClient = options.createClient ?? ((config) => createWhatsappClient(config) as WhatsappClientLike);
    this.nativeGroupMutations = options.nativeGroupMutationPacer ?? new NativeGroupMutationPacer();
  }

  async start(handlers: TransportEventHandlers): Promise<void> {
    if (this.startAttempt?.active) {
      throw new TransportProviderUnavailableError('web', 'WhatsApp Web feature provider is already starting or running.');
    }
    if (this.clientPendingDestroy) {
      await this.stop();
    }
    const attempt: WebClientStartAttempt = {
      id: ++this.nextStartAttemptId,
      active: true,
      clients: new Set()
    };
    this.startAttempt = attempt;
    this.handlers = handlers;
    this.readyDelivered = false;
    this.stopReadyFallbackPoll();
    const client = this.createRegisteredClient(attempt);
    this.client = client;
    const initialization = this.initializeClientWithRetry(attempt, client);
    void initialization.then(
      () => this.cleanupLateStartAttempt(attempt),
      () => this.cleanupLateStartAttempt(attempt)
    );
    try {
      await withWebFeatureStartTimeout(
        initialization,
        webFeatureStartTimeoutMs(this.config.WA_WEB_FEATURE_START_TIMEOUT_MS)
      );
    } catch (error) {
      attempt.active = false;
      this.cleanupStartAttempt(attempt, 'client.startFailed');
      if (error instanceof WebFeatureStartTimeoutError) {
        throw new TransportProviderUnavailableError('web', error.message);
      }
      throw error;
    }
  }

  private createRegisteredClient(attempt: WebClientStartAttempt): WhatsappClientLike {
    this.readyFallbackEventListenersAttached = false;
    const client = this.createClient(this.config);
    attempt.clients.add(client);
    this.registerClientEventHandlers(client, attempt);
    return client;
  }

  private registerClientEventHandlers(client: WhatsappClientLike, attempt: WebClientStartAttempt): void {
    const on = (event: string, listener: (...args: any[]) => unknown): void => {
      client.on(event, (...args: any[]) => {
        if (!attempt.active || this.startAttempt !== attempt || this.client !== client) {
          return undefined;
        }
        return listener(...args);
      });
    };

    on('qr', (qr: string) => {
      this.clearGroupHistoryGate();
      return this.runEventHandler('qr', async () => {
        logger.info('WhatsApp QR received. Scan it with the dedicated WhatsApp session.');
        await this.handlers.onQrCode?.(transportQrCode(qr));
      });
    });

    on('code', (code: string) => {
      this.clearGroupHistoryGate();
      return this.runEventHandler('code', async () => {
        logger.info('WhatsApp pairing code received. Enter it from the dedicated WhatsApp session linked-devices screen.');
        await this.handlers.onPairingCode?.(code);
      });
    });

    on('authenticated', () => {
      logger.info('WhatsApp client authenticated');
      this.startReadyFallbackPoll();
    });

    on('ready', () => {
      return this.emitReadyOnce('ready-event');
    });

    on('disconnected', (reason: string) => {
      this.clearGroupHistoryGate();
      this.readyDelivered = false;
      this.stopReadyFallbackPoll();
      if (WEB_LOGGED_OUT_REASONS.includes(reason)) {
        this.loggedOutMessage = webLoggedOutMessage(reason);
      }
      return this.runEventHandler('disconnected', async () => {
        logger.warn({ reason }, 'WhatsApp client disconnected');
        await this.handlers.onDisconnected?.(reason);
      });
    });

    on('message', (message: any) => {
      return this.runEventHandler('message', async () => {
        const normalized = await this.normalizeMessage(message);
        this.cacheMessage(normalized.id, message);
        if (this.skipDeliveredMessage(normalized.id)) {
          return;
        }
        await this.handlers.onMessage?.({
          sourceEventId: normalized.id,
          kind: 'content',
          message: normalized
        });
      });
    });

    on('message_create', (message: any) => {
      return this.runEventHandler('message_create', async () => {
        const normalized = await this.normalizeMessage(message);
        this.cacheMessage(normalized.id, message);
        if (normalized.fromMe) {
          if (this.skipDeliveredMessage(normalized.id)) {
            return;
          }
          await this.handlers.onMessage?.({
            sourceEventId: normalized.id,
            kind: 'content',
            message: normalized
          });
        }
      });
    });

    on('message_ack', (message: any, ack: number) => {
      this.rememberAck(rawMessageId(message), ack);
    });

    on('vote_update', (vote: any) => {
      return this.runEventHandler('vote_update', async () => {
        const normalizedVote = normalizePollVoteEvent(vote);
        if (normalizedVote) {
          await this.handlers.onPollVote?.(normalizedVote);
        } else {
          logger.debug('Skipping WhatsApp Web poll update without a real update-message ID');
        }
      });
    });

    for (const eventName of ['group_join', 'group_leave', 'group_admin_changed', 'group_membership_request']) {
      on(eventName, (event: any) => {
        return this.runEventHandler(eventName, async () => {
          const normalized = normalizeParticipantChangeEvent(eventName, event);
          if (!normalized) {
            logger.debug({ eventName, event }, 'Skipping malformed WhatsApp participant lifecycle event');
            return;
          }
          await this.handlers.onParticipantChange?.(normalized);
        });
      });
    }
  }

  private async initializeClientWithRetry(
    attempt: WebClientStartAttempt,
    client: WhatsappClientLike
  ): Promise<void> {
    try {
      await client.initialize();
      this.assertStartAttemptActive(attempt, client);
      return;
    } catch (error) {
      if (!attempt.active) {
        throw error;
      }
      this.recordRawError('client.initialize', error, {
        authStrategy: this.config.WA_AUTH_STRATEGY,
        whatsAppSessionId: this.config.WHATSAPP_SESSION_ID
      });
      if (!this.shouldRetryAfterStaleProfileLock(error)) {
        throw error;
      }

      const cleanup = await cleanupStaleChromiumProfileLocks(this.config);
      this.assertStartAttemptActive(attempt, client);
      if (cleanup.skippedReason) {
        logger.warn({
          error: describeError(error),
          profileDir: cleanup.profileDir,
          activeProcessPids: cleanup.activeProcessPids,
          skippedReason: cleanup.skippedReason
        }, 'Skipping Chromium profile lock cleanup');
        throw error;
      }

      logger.warn({
        error: describeError(error),
        profileDir: cleanup.profileDir,
        removedFiles: cleanup.removedFiles
      }, 'Removed stale Chromium profile locks; retrying WhatsApp initialization');
      await this.destroyFailedClientBeforeRetry(attempt, client);
      this.assertStartAttemptActive(attempt);
      const retryClient = this.createRegisteredClient(attempt);
      this.client = retryClient;
      await retryClient.initialize();
      this.assertStartAttemptActive(attempt, retryClient);
    }
  }

  async requestPairingCode(phoneNumberInput?: string, showNotification?: boolean, intervalMs?: number): Promise<TransportPairingCode> {
    if (this.pairingCodeRequest) {
      return this.pairingCodeRequest;
    }

    const phoneNumber = normalizePairingPhoneNumber(phoneNumberInput ?? this.config.WA_PAIRING_PHONE_NUMBER);
    if (!phoneNumber) {
      return this.failPairingCodeRequest(
        new Error('A pairing number is required before requesting a WhatsApp pairing code.')
      );
    }

    const cooldownMs = pairingCodeCooldownMs(intervalMs ?? this.config.WA_PAIRING_CODE_INTERVAL_MS);
    const nextAllowedAt = this.lastPairingCodeRequestAt + cooldownMs;
    const now = Date.now();
    if (this.lastPairingCodeRequestAt > 0 && now < nextAllowedAt) {
      return this.failPairingCodeRequest(
        new Error(`A WhatsApp pairing code was already requested. Wait ${Math.ceil((nextAllowedAt - now) / 1000)} seconds before requesting another code.`)
      );
    }

    this.clearGroupHistoryGate();
    this.pairingCodeRequest = this.requestPairingCodeOnce(phoneNumber, showNotification ?? this.config.WA_PAIRING_CODE_SHOW_NOTIFICATION)
      .finally(() => {
        this.pairingCodeRequest = undefined;
      });
    return this.pairingCodeRequest;
  }

  private async requestPairingCodeOnce(phoneNumber: string, showNotification: boolean): Promise<TransportPairingCode> {
    try {
      const code = await this.requestWebPairingCode(phoneNumber, showNotification);
      this.lastPairingCodeRequestAt = Date.now();
      logger.info('WhatsApp pairing code received. Enter it from the dedicated WhatsApp session linked-devices screen.');
      await this.handlers.onPairingCode?.(code);
      return acceptedPairingCode(code, 'wa-js:conn.genLinkDeviceCodeForPhoneNumber');
    } catch (error) {
      if (isPairingCodeRateLimitError(error)) {
        this.lastPairingCodeRequestAt = Date.now();
      }
      this.recordRawError('wa-js.pairingCode', error, {
        phoneNumber,
        source: 'wa-js'
      });
      return this.failPairingCodeRequest(error);
    }
  }

  private async requestWebPairingCode(phoneNumber: string, showNotification: boolean): Promise<string> {
    const deadline = Date.now() + 35000;
    // A linker accepts commands while Chromium is still launching. Wait for
    // its page before spending the bounded navigation-retry attempts.
    const client = this.requireClient();
    while (!client.pupPage?.evaluate) {
      if (this.client !== client || Date.now() + 100 >= deadline) {
        throw new Error('WhatsApp page runtime did not become ready for primary device linking.');
      }
      await sleep(100);
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const readinessTimeoutMs = Math.max(1000, deadline - Date.now());
        return await whatsappWebLibrary.pairingCode(client.pupPage, phoneNumber, showNotification, readinessTimeoutMs);
      } catch (error) {
        if (!isTransientPageContextError(error) || attempt === 3 || Date.now() + 250 >= deadline) {
          throw error;
        }
        await sleep(250);
      }
    }
    throw new Error('WhatsApp pairing code request did not complete.');
  }

  private async failPairingCodeRequest(error: unknown): Promise<never> {
    logger.warn({ error: describeError(error) }, 'WhatsApp pairing code request failed');
    await this.handlers.onPairingCodeError?.(errorMessage(error));
    throw error instanceof Error ? error : new Error(String(error));
  }

  private shouldRetryAfterStaleProfileLock(error: unknown): boolean {
    return this.config.WA_AUTH_STRATEGY === 'local' && isChromiumProfileLockError(error);
  }

  private async destroyFailedClientBeforeRetry(
    attempt: WebClientStartAttempt,
    client: WhatsappClientLike
  ): Promise<void> {
    if (this.client === client) {
      this.client = undefined;
    }
    client.removeAllListeners?.();
    try {
      await client.destroy();
    } catch (error) {
      this.recordRawError('client.destroyFailedBeforeRetry', error, undefined, 'debug');
      logger.debug({ error }, 'Unable to destroy failed WhatsApp client before retry');
    } finally {
      attempt.clients.delete(client);
      this.resetClientRuntimeState({ clearHandlers: false });
      this.releaseClientRuntimeMemory('client.destroyFailedBeforeRetry');
    }
  }

  private assertStartAttemptActive(
    attempt: WebClientStartAttempt,
    client?: WhatsappClientLike | undefined
  ): void {
    if (
      !attempt.active ||
      this.startAttempt !== attempt ||
      (client !== undefined && this.client !== client)
    ) {
      throw new WebFeatureStartSupersededError();
    }
  }

  private cleanupStartAttempt(attempt: WebClientStartAttempt, operation: string): void {
    for (const client of attempt.clients) {
      client.removeAllListeners?.();
    }
    if (this.startAttempt === attempt) {
      this.startAttempt = undefined;
      if (this.client && attempt.clients.has(this.client)) {
        this.client = undefined;
      }
      this.resetClientRuntimeState({ clearHandlers: true });
    }
    void this.destroyStartAttemptClients(attempt, operation);
    this.releaseClientRuntimeMemory(operation);
  }

  private cleanupLateStartAttempt(attempt: WebClientStartAttempt): void {
    if (attempt.active) {
      return;
    }
    for (const client of attempt.clients) {
      client.removeAllListeners?.();
    }
    void this.destroyStartAttemptClients(attempt, 'client.startLateCompletion');
  }

  private async destroyStartAttemptClients(
    attempt: WebClientStartAttempt,
    operation: string
  ): Promise<void> {
    const results = await Promise.allSettled(
      [...attempt.clients].map((client) => Promise.resolve().then(() => client.destroy()))
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        this.recordRawError(operation, result.reason, undefined, 'debug');
        logger.debug({ error: result.reason }, 'Unable to destroy a failed WhatsApp Web startup client');
      }
    }
  }

  async stop(): Promise<void> {
    this.rejectAckWaiters(new Error('WhatsApp transport stopped before message delivery was acknowledged.'));
    const attempt = this.startAttempt;
    if (attempt) {
      attempt.active = false;
      this.startAttempt = undefined;
    }
    const client = this.client ?? this.clientPendingDestroy;
    this.client = undefined;
    this.clientPendingDestroy = client;
    client?.removeAllListeners?.();
    try {
      await client?.destroy();
      this.clientPendingDestroy = undefined;
    } finally {
      this.resetClientRuntimeState({ clearHandlers: true });
      this.releaseClientRuntimeMemory('client.stop');
    }
  }

  async getTransportStatus(): Promise<TransportStatusSnapshot> {
    const component = {
      providerId: 'web' as const,
      role: 'feature' as const,
      ready: this.readyDelivered,
      connected: Boolean(this.client),
      state: this.readyDelivered
        ? 'ready' as const
        : this.loggedOutMessage
          ? 'unavailable' as const
          : this.client
            ? 'starting' as const
            : 'disconnected' as const,
      ...(!this.readyDelivered && this.loggedOutMessage ? { message: this.loggedOutMessage } : {}),
      ...(this.readyDelivered ? { userWid: await this.getCurrentBotWid().catch(() => undefined) } : {}),
      ...(this.readyDelivered && this.client?.info?.platform ? {
        accountFeatures: { chatLabels: ['smba', 'smbi'].includes(this.client.info.platform) }
      } : {})
    };
    return {
      mode: 'hybrid',
      fallbackActive: false,
      components: [component]
    };
  }

  async unpair(): Promise<void> {
    this.clearGroupHistoryGate();
    const client = this.requireClient();
    if (!client.logout) {
      throw new Error('Installed whatsapp-web.js version does not expose logout.');
    }
    this.stopReadyFallbackPoll();
    this.rejectAckWaiters(new Error('WhatsApp transport unpaired before message delivery was acknowledged.'));
    try {
      await client.logout();
    } finally {
      this.clearGroupHistoryGate();
      if (this.startAttempt) {
        this.startAttempt.active = false;
        this.startAttempt = undefined;
      }
      this.client = undefined;
      client.removeAllListeners?.();
      this.resetClientRuntimeState({ clearHandlers: true });
      this.releaseClientRuntimeMemory('client.unpair');
    }
  }

  async prepareLink(): Promise<void> {
    this.clearGroupHistoryGate();
    if (this.config.WA_AUTH_STRATEGY !== 'local') {
      return;
    }
    if (!this.config.WA_LOCAL_AUTH_PATH || !this.config.WHATSAPP_SESSION_ID) {
      return;
    }
    await rm(join(this.config.WA_LOCAL_AUTH_PATH, `session-${this.config.WHATSAPP_SESSION_ID}`), {
      recursive: true,
      force: true
    });
    await mkdir(this.config.WA_LOCAL_AUTH_PATH, { recursive: true });
  }

  async sendText(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult> {
    let result: OutboundSendResult | undefined;
    const chunks = splitTemplateTransportText(text, options);
    for (const chunk of chunks) {
      result = await this.sendTextChunk(chatId, chunk.text, chunk.options);
    }
    return result ?? {};
  }

  private async sendTextChunk(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult> {
    return this.sendMessageWithPrivateDeliveryFallback({
      operation: 'sendText',
      requestedChatId: chatId,
      content: text,
      sendOptions: {
        ...quoteSendOptions(options),
        ...webTemplateMentionOptions(options),
        ...(options?.mentionedWids?.length ? { mentions: options.mentionedWids } : {})
      },
      verifyOptions: options,
      fallbackContent: (fallback) => formatPrivateDeliveryFallbackText(text, fallback.mentionedWids),
      fallbackSendOptions: (fallback) => ({
        ...webTemplateMentionOptions(options),
        mentions: [...new Set([...(options?.mentionedWids ?? []), ...fallback.mentionedWids])]
      })
    });
  }

  private async sendMessageWithPrivateDeliveryFallback(input: {
    operation: string;
    requestedChatId: string;
    content: string;
    sendOptions: Record<string, unknown>;
    verifyOptions?: SendTextOptions | undefined;
    fallbackContent: (fallback: PrivateDeliveryFallback) => string;
    fallbackSendOptions: (fallback: PrivateDeliveryFallback) => Record<string, unknown>;
    fallbackNoticeText?: (fallback: PrivateDeliveryFallback) => string | undefined;
  }): Promise<OutboundSendResult> {
    try {
      return await this.sendMessageWithPrivateAddressing(input.operation, input.requestedChatId, input.content, input.sendOptions, input.verifyOptions);
    } catch (error) {
      if (!isPrivateAddressUnavailableTransportError(error)) {
        throw error;
      }
      const fallback = normalizePrivateDeliveryFallback(input.verifyOptions?.privateDeliveryFallback);
      if (!fallback || !isPrivateWid(input.requestedChatId)) {
        throw error;
      }
      const fallbackVerifyOptions: SendTextOptions = {
        waitForServerAck: input.verifyOptions?.waitForServerAck ?? true,
        ...(input.verifyOptions?.deliveryAckTimeoutMs ? { deliveryAckTimeoutMs: input.verifyOptions.deliveryAckTimeoutMs } : {})
      };
      const noticeText = input.fallbackNoticeText?.(fallback)?.trim();
      if (noticeText) {
        await this.sendMessageWithPrivateAddressing(`${input.operation}.fallbackNotice`, fallback.chatId, noticeText, {
          ...(fallback.mentionedWids.length ? { mentions: fallback.mentionedWids } : {}),
          ...quoteSendOptions(fallback)
        }, fallbackVerifyOptions);
      }
      const fallbackResult = await this.sendMessageWithPrivateAddressing(input.operation, fallback.chatId, input.fallbackContent(fallback), {
        ...input.fallbackSendOptions(fallback),
        ...quoteSendOptions(fallback)
      }, fallbackVerifyOptions);
      return {
        ...fallbackResult,
        privateDeliveryFallback: {
          ...fallback,
          reason: errorMessage(error)
        }
      };
    }
  }

  async sendPoll(chatId: string, question: string, options: string[], config?: SendPollConfig): Promise<OutboundSendResult> {
    if (config?.requiredRemoteChatId && config.requiredRemoteChatId !== chatId) {
      throw new TransportDeliveryError(
        `Pinned outbound address ${config.requiredRemoteChatId} does not match requested address ${chatId}.`,
        'not_sent',
        'private_address_unavailable'
      );
    }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const wwebjs = require('whatsapp-web.js') as { Poll?: new (...args: any[]) => unknown };
    const content = preparePollContent(question, options);
    const pollContent = wwebjs.Poll
      ? new wwebjs.Poll(content.question, content.options, {
          allowMultipleAnswers: config?.allowMultipleAnswers
        })
      : `${content.question}\n\n${content.options.join('\n')}`;
    const sent = await this.requireClient().sendMessage(chatId, pollContent);
    return this.verifiedOutboundSendResult('sendPoll', chatId, sent, config);
  }

  async getPrivateProbeStatuses(): Promise<TransportPrivateProbeHealthReport> {
    const client = this.client;
    return getPrivateProbeHealthReport({
      page: client?.pupPage,
      sessionReadyState: this.privateProbeSessionReadyState(),
      whatsappWebJsVersion: installedWhatsappWebJsVersion(),
      probeState: this.privateProbeState
    });
  }

  async getPollVotes(
    pollWaMsgId: string,
    options?: PollVoteReadbackOptions
  ): Promise<PollVoteReadback> {
    if (options?.asOf) {
      return {
        pollWaMsgId,
        coverage: 'incomplete',
        source: 'whatsapp-web.js',
        votes: [],
        reason: 'historical_poll_readback_unsupported'
      };
    }
    const client = this.requireClient();
    const candidatePollWaMsgIds = whatsAppMessageIdAliases(pollWaMsgId);
    const votesByVoter = new Map<string, PollVoteUpdate>();
    let readError = false;
    const collect = (votes: any[]) => {
      let complete = true;
      for (const vote of votes) {
        const normalized = normalizePollVote(vote);
        if (!normalized) { complete = false; continue; }
        votesByVoter.set(normalized.voterWid, mergePollVoteRevision(votesByVoter.get(normalized.voterWid), normalized));
      }
      return complete;
    };
    let publicComplete = false;
    for (const id of candidatePollWaMsgIds) {
      try {
        const votes = client.getPollVotes ? await client.getPollVotes(id) : await this.messageCache.get(id)?.getPollVotes?.();
        if (Array.isArray(votes) && votes.length && collect(votes)) publicComplete = true;
      } catch { readError = true; }
    }
    if (publicComplete) return { pollWaMsgId, coverage: 'complete', source: 'whatsapp-web.js', votes: [...votesByVoter.values()] };
    let found = false;
    let unreadableVote = false;
    if (client.pupPage) {
      for (const id of candidatePollWaMsgIds) {
        try {
          // WA-JS verifies that the parent exists and is a poll before returning an empty list.
          if (collect(await whatsappWebLibrary.pollVotes(client.pupPage, id))) found = true;
          else unreadableVote = true;
        } catch { readError = true; }
      }
    }
    if (found) return { pollWaMsgId, coverage: 'complete', source: 'wa-js', votes: [...votesByVoter.values()] };
    return { pollWaMsgId, coverage: 'incomplete', source: unreadableVote ? 'wa-js' : 'whatsapp-web.js', votes: [...votesByVoter.values()],
      reason: unreadableVote ? 'poll_readback_incomplete' : readError ? 'poll_readback_unavailable' : 'poll_not_found' };
  }

  async syncChatHistory(chatId: string): Promise<boolean> {
    const client = this.requireClient();
    if (typeof client.syncHistory === 'function') {
      const started = Boolean(await client.syncHistory(chatId));
      if (started) {
        return true;
      }
    }
    const chat = await client.getChatById(chatId);
    if (typeof chat?.syncHistory === 'function') {
      const started = Boolean(await chat.syncHistory());
      if (started) {
        return true;
      }
    }
    return this.executePrivateProbe<boolean>('chat.historySync.request', { chatId })
      .catch((error) => {
        this.recordRawError('chat.historySync.request', error, { chatId }, 'debug');
        logger.debug({ error, chatId }, 'Unable to request WhatsApp peer history sync');
        return false;
      });
  }

  async prepareChatHistoryForArchive(
    chatId: string,
    options: ChatHistoryPreparationOptions = {}
  ): Promise<ChatHistoryPreparationResult> {
    let historySync: ChatHistoryPreparationResult['historySync'];
    if (options.syncHistory !== false) {
      try {
        const started = await this.syncChatHistory(chatId);
        historySync = { requested: true, started };
        if (started) {
          await sleep(normalizeHistoryPreparationWaitMs(options.syncWaitMs));
        }
      } catch (error) {
        this.recordRawError('chat.history.prepare.sync', error, { chatId }, 'debug');
        historySync = {
          requested: true,
          started: false,
          error: errorMessage(error)
        };
      }
    }

    return {
      chatId,
      ...(historySync ? { historySync } : {})
    };
  }

  async sendDocument(chatId: string, file: TransportFile, options?: SendDocumentOptions): Promise<OutboundSendResult> {
    const media = await this.messageMediaFromTransportFile(
      file,
      'sendDocument',
      Math.min(OUTBOUND_DOCUMENT_MAX_BYTES, NODE_BASE64_MAX_INPUT_BYTES)
    );
    return this.sendMessageWithPrivateDeliveryFallback({
      operation: 'sendDocument',
      requestedChatId: chatId,
      content: '',
      sendOptions: {
        media,
        ...(options?.caption ? { caption: options.caption } : {}),
        sendMediaAsDocument: true,
        ...quoteSendOptions(options),
        ...webTemplateMentionOptions(options),
        ...(options?.mentionedWids?.length ? { mentions: options.mentionedWids } : {})
      },
      verifyOptions: options,
      fallbackNoticeText: (fallback) => options?.caption ? undefined : formatPrivateDeliveryFallbackText('', fallback.mentionedWids),
      fallbackContent: () => '',
      fallbackSendOptions: (fallback) => ({
        media,
        sendMediaAsDocument: true,
        ...(options?.caption ? { caption: formatPrivateDeliveryFallbackText(options.caption, fallback.mentionedWids) } : {}),
        ...(fallback.mentionedWids.length ? { mentions: fallback.mentionedWids } : {})
      })
    });
  }

  async sendMedia(chatId: string, file: TransportFile, options?: SendMediaOptions): Promise<OutboundSendResult> {
    assertStickerSendable(file, options);
    const media = await this.messageMediaFromTransportFile(file, 'sendMedia');
    return this.sendMessageWithPrivateDeliveryFallback({
      operation: 'sendMedia',
      requestedChatId: chatId,
      content: '',
      sendOptions: {
        media,
        ...(options?.sticker ? { sendMediaAsSticker: true } : {}),
        ...(options?.voice ? { sendAudioAsVoice:true } : {}),
        ...(options?.gif ? { sendVideoAsGif:true } : {}),
        ...(options?.viewOnce ? { isViewOnce:true } : {}),
        ...(options?.caption ? { caption: options.caption } : {}),
        ...quoteSendOptions(options),
        ...webTemplateMentionOptions(options),
        ...(options?.waitUntilMsgSent !== undefined ? { waitUntilMsgSent: options.waitUntilMsgSent } : {})
      },
      verifyOptions: options,
      fallbackNoticeText: (fallback) => options?.caption ? undefined : formatPrivateDeliveryFallbackText('', fallback.mentionedWids),
      fallbackContent: () => '',
      fallbackSendOptions: (fallback) => ({
        media,
        ...(options?.sticker ? { sendMediaAsSticker: true } : {}),
        ...(options?.voice ? { sendAudioAsVoice:true } : {}),
        ...(options?.gif ? { sendVideoAsGif:true } : {}),
        ...(options?.viewOnce ? { isViewOnce:true } : {}),
        ...(options?.caption ? { caption: formatPrivateDeliveryFallbackText(options.caption, fallback.mentionedWids) } : {}),
        ...(options?.waitUntilMsgSent !== undefined ? { waitUntilMsgSent: options.waitUntilMsgSent } : {}),
        ...(fallback.mentionedWids.length ? { mentions: fallback.mentionedWids } : {})
      })
    });
  }

  async downloadMedia(messageId: string): Promise<DownloadedMedia | null> {
    const message = await this.resolveMessage(messageId);
    if (!message?.downloadMedia) {
      return null;
    }
    const media = await message.downloadMedia();
    if (!media?.data || !media.mimetype) {
      return null;
    }
    return {
      filename: media.filename,
      mimeType: media.mimetype,
      buffer: Buffer.from(media.data, 'base64')
    };
  }

  async downloadProfilePicture(wid: string): Promise<DownloadedMedia | null> {
    const client = this.requireClient();
    if (!client.getProfilePicUrl) {
      return null;
    }
    return downloadProfilePictureUrl(await client.getProfilePicUrl(wid).catch(() => undefined));
  }

  async deleteMessage(messageId: string): Promise<import('./transportTypes').MessageDeletionResult> {
    const message = await this.resolveMessage(messageId);
    if (!message) {
      throw new Error(`Transport cannot delete uncached message: ${messageId}`);
    }
    if (typeof message.delete !== 'function') {
      throw new Error('Transport method not supported by current whatsapp-web.js Message');
    }
    await message.delete(true);
    return { status: 'submitted', provider: 'whatsapp-web.js' };
  }

  pinMessage(_messageId: string, _durationSeconds: number): Promise<void> {
    return Promise.reject(new Error('pinMessage is owned by whatsmeow.'));
  }

  unpinMessage(_messageId: string): Promise<void> {
    return Promise.reject(new Error('unpinMessage is owned by whatsmeow.'));
  }

  async getCurrentBotWid(): Promise<string> {
    const wid = this.requireClient().info?.wid;
    return wid?._serialized ?? (wid?.user ? `${wid.user}@c.us` : '');
  }

  async setAccountDisplayName(displayName: string): Promise<void> {
    const normalizedDisplayName = displayName.trim();
    if (!normalizedDisplayName) {
      throw new Error('displayName is required');
    }
    const client = this.requireClient();
    if (typeof client.setDisplayName !== 'function') {
      throw new Error('whatsapp-web.js transport does not support setAccountDisplayName.');
    }
    const updated = await client.setDisplayName(normalizedDisplayName);
    if (updated !== true) {
      throw new Error('WhatsApp rejected the account display name update.');
    }
  }

  async getContactAliases(wid: string): Promise<string[]> {
    const client = this.requireClient();
    if (!client.getContactLidAndPhone) {
      return [wid];
    }
    try {
      const [resolved] = await client.getContactLidAndPhone(wid);
      return unique([wid, resolved?.lid, resolved?.pn]);
    } catch (error) {
      this.recordRawError('contact.aliases.resolve', error, { wid }, 'debug');
      logger.debug({ error, wid }, 'Unable to resolve WhatsApp contact aliases');
      return [wid];
    }
  }

  async getKnownGroups(): Promise<KnownGroup[]> {
    await this.waitForReady('getKnownGroups');
    const chats = await this.requireClient().getChats();
    return chats
      .filter((chat) => Boolean(chat.isGroup))
      .map((chat) => {
        const chatId = chat.id?._serialized ?? chat.id?.id ?? '';
        return {
          chatId,
          displayName: groupDisplayNameFromCandidates(chatId, [
            chat.name,
            chat.groupMetadata?.subject,
            chat.groupMetadata?.name,
            chat.groupMetadata?.title
          ]) ?? chat.name ?? 'Unnamed group'
        };
      })
      .filter((group) => group.chatId.length > 0);
  }

  async getKnownChats(): Promise<KnownChat[]> {
    await this.waitForReady('getKnownChats');
    const client = this.requireClient();
    const chats = await client.getChats().catch(error => {
      this.recordRawError('getChats', error, undefined, 'debug');
      return whatsappWebLibrary.chats(this.requireLibraryPage());
    });
    return chats
      .map((chat) => {
        const chatId = chat.id?._serialized ?? chat.id?.id ?? '';
        const displayName = cleanDisplayName(chat.name) ??
          cleanDisplayName(chat.formattedTitle) ??
          cleanDisplayName(chat.contact?.name) ??
          cleanDisplayName(chat.contact?.pushname) ??
          cleanDisplayName(chat.groupMetadata?.subject);
        const lastMessageAt = timestampDate(chat.timestamp ?? chat.lastMessage?.timestamp);
        return {
          chatId,
          ...(displayName ? { displayName } : {}),
          context: chat.isGroup || chatId.endsWith('@g.us') ? 'group' as const : 'private' as const,
          ...(lastMessageAt ? { lastMessageAt } : {})
        };
      })
      .filter((chat) => chat.chatId.length > 0);
  }

  async getCommunityLinkedGroups(parentCommunityJid: string): Promise<CommunityLinkedGroup[]> {
    assertGroupJid(parentCommunityJid, "parentCommunityJid");
    const result = await this.executePrivateProbe<PrivateProbeCommunityLinkedGroup[]>('community.linkedGroups.list', {
      communityJid: parentCommunityJid
    });
    return result.map((group) => ({
      chatId: group.chatId,
      displayName: group.displayName?.trim() || group.chatId,
      ...(group.participantCount !== undefined ? { participantCount: group.participantCount } : {}),
      ...(group.isCommunityAnnounce !== undefined ? { isCommunityAnnounce: group.isCommunityAnnounce } : {}),
      ...(group.isDefaultSubgroup !== undefined ? { isDefaultSubgroup: group.isDefaultSubgroup } : {}),
      ...(group.isGeneralSubgroup !== undefined ? { isGeneralSubgroup: group.isGeneralSubgroup } : {})
    }));
  }

  listCommunityGroupSuggestions(
    _communityJid: string,
    _joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestion[]> {
    return Promise.reject(new Error('listCommunityGroupSuggestions is owned by baileys.'));
  }

  rejectCommunityGroupSuggestion(
    _suggestion: CommunityGroupSuggestion,
    _joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestionRejectionResult> {
    return Promise.reject(new Error('rejectCommunityGroupSuggestion is owned by baileys.'));
  }

  async operateNativeWebAccount(op: import('../whatsappControls/accountOperations').NativeAccountOperation) {
    await this.waitForReady('operateNativeWebAccount');
    const client=this.requireClient() as unknown as OperatorWebClient;
    let accepted:boolean;
    switch(op.kind) {
      case 'channel.delete': accepted=await client.deleteChannel(op.channel); break;
      case 'channel.inviteAdmin': accepted=await client.sendChannelAdminInvite(op.contact,op.channel); break;
      case 'channel.revokeAdminInvite': accepted=await client.revokeChannelAdminInvite(op.channel,op.contact); break;
      case 'channel.demoteAdmin': accepted=await client.demoteChannelAdmin(op.channel,op.contact); break;
      default: return whatsappWebLibrary.nativeAccount(this.requireLibraryPage(),op);
    }
    if(!accepted) throw new Error('The Channel operation was declined.');
    return {requested:true};
  }

  async canRenderNativeCarousel(chatId: string, imageIds: string[]): Promise<boolean> {
    await this.waitForReady('canRenderNativeCarousel');
    return whatsappWebLibrary.carouselImagesAvailable(this.requireLibraryPage(), chatId, imageIds);
  }
  async sendNativeWebMessage(chatId:string, op:import('../whatsappControls/nativeWebMessages').NativeWebMessage, stanzaId?: string):Promise<OutboundSendResult> {
    await this.waitForReady('sendNativeWebMessage');
    if(op.kind==='carousel') return whatsappWebLibrary.carousel(this.requireLibraryPage(),chatId,op,stanzaId);
    const client=this.requireClient() as unknown as OperatorWebClient;
    const message=await client.getMessageById(op.messageId);
    if (!message || message.id.remote !== chatId || !['event_creation','scheduled_event_creation'].includes(String(message.type)))
      throw new Error('Choose an event message from this conversation.');
    if (op.kind==='event.rsvp') {
      const codes={none:0,going:1,declined:2,maybe:3} as const;
      if (!await client.sendResponseToScheduledEvent(codes[op.response],op.messageId)) throw new Error('Event response was declined.');
      return {messageId:message.id._serialized};
    }
    if(!message.fromMe) throw new Error('Only the event creator can edit it.');
    const data=message.rawData as {eventName?:string;eventStartTime?:number;eventEndTime?:number;eventDescription?:string;eventLocation?:{name?:string};isEventCanceled?:boolean};
    if(data.isEventCanceled) throw new Error('The event is already canceled.');
    const cancel=op.kind==='event.cancel';
    if(cancel && (!data.eventName || !data.eventStartTime))throw new Error('Original event details are unavailable.');
    const event=new WebScheduledEvent(cancel?data.eventName!:op.title,cancel?new Date(data.eventStartTime!*1000):new Date(op.startsAt),{
      messageSecret:undefined,isEventCanceled:cancel,
      ...(!cancel&&op.call?{callType:op.call}:{}),
      ...(!cancel?webEventExtras(op):{}),
      ...((cancel?data.eventEndTime:op.endsAt)?{endTime:cancel?new Date(data.eventEndTime!*1000):new Date(op.endsAt!)}:{}),
      ...((cancel?data.eventDescription:op.description)?{description:(cancel?data.eventDescription:op.description)!}:{}),
      ...((cancel?data.eventLocation?.name:op.location)?{location:(cancel?data.eventLocation?.name:op.location)!}:{})
    });
    // The pinned declaration names the DOM Event; its implementation accepts ScheduledEvent.
    const edited=await message.editScheduledEvent(event as unknown as Parameters<typeof message.editScheduledEvent>[0]);
    if(!edited) throw new Error('The event change was declined.');
    return {messageId:edited.id._serialized};
  }

  async operateContact(wid: string, operation: ContactOperation): Promise<unknown> {
    await this.waitForReady('operateContact');
    const client = this.requireClient() as unknown as OperatorWebClient;
    const contact = await client.getContactById(wid);
    // Web contact.userid can remain a LID even when contact.id is normalized to PN.
    const phoneNumber = async () => {
      const pn = contact.id.server === 'c.us' ? contact.id._serialized
        : (await client.getContactLidAndPhone([wid]))[0]?.pn;
      if (!pn || !/^\d+@(c\.us|s\.whatsapp\.net)$/.test(pn)) throw new Error('A verified WhatsApp number is required for address-book changes.');
      return pn.split('@')[0]!;
    };
    switch(operation.kind) {
      case 'inspect': {
        const fields = ['about', 'commonGroups', 'profilePictureUrl'] as const;
        const details = await Promise.allSettled([contact.getAbout(), contact.getCommonGroups(), contact.getProfilePicUrl()]);
        const values = Object.fromEntries(details.map((result, index) => [fields[index], result.status === 'fulfilled' ? result.value : null]));
        return { name:contact.name || contact.pushname, number:contact.id.server === 'c.us' ? contact.id.user : undefined,
          saved:contact.isMyContact, blocked:contact.isBlocked, ...values,
          unavailableFields:details.flatMap((result,index)=>result.status === 'rejected' ? [fields[index]] : []) };
      }
      case 'common-groups': return await contact.getCommonGroups();
      case 'block': return { completed:await contact.block() };
      case 'unblock': return { completed:await contact.unblock() };
      case 'remove': await client.deleteAddressbookContact(await phoneNumber()); return { completed:true };
      case 'save': await client.saveOrEditAddressbookContact(await phoneNumber(), operation.name, ''); return { completed:true };
    }
  }

  async operateChat(chatId: string, operation: ChatOperation): Promise<unknown> {
    await this.waitForReady('operateChat');
    const client = this.requireClient() as unknown as OperatorWebClient;
    const chat = await client.getChatById(chatId);
    switch(operation.kind) {
      case 'inspect': return { name:chat.name, archived:chat.archived, pinned:chat.pinned, muted:chat.isMuted, readOnly:chat.isReadOnly, unreadCount:chat.unreadCount, labels:await chat.getLabels() };
      case 'archive': await chat.archive(); break;
      case 'unarchive': await chat.unarchive(); break;
      case 'pin': return { completed:await chat.pin() };
      // whatsapp-web.js returns the new pin state, not a success flag.
      case 'unpin': return { completed:!(await chat.unpin()) };
      case 'read': return { completed:await chat.sendSeen() };
      case 'unread': await chat.markUnread(); break;
      case 'mute': await chat.mute(operation.until ? new Date(operation.until) : undefined); break;
      case 'unmute': await chat.unmute(); break;
      case 'clear': return { completed:await chat.clearMessages() };
      case 'delete': return { completed:await chat.delete() };
      case 'typing': await chat.sendStateTyping(); break;
      case 'recording': await chat.sendStateRecording(); break;
      case 'clear-presence': await chat.clearState(); break;
      case 'labels':
        if (!['smba', 'smbi'].includes(this.client?.info?.platform ?? '')) {
          throw new Error('Conversation labels require a connected WhatsApp Business account.');
        }
        await chat.changeLabels(operation.labelIds); break;
      case 'pinned-messages': return (await chat.getPinnedMessages()).map(message => ({ id:message.id._serialized, body:message.body }));
      case 'location': {
        const sent = await chat.sendMessage(new WebLocation(operation.latitude, operation.longitude, { ...(operation.name ? {name:operation.name} : {}), ...(operation.address ? {address:operation.address} : {}) }));
        return { providerMessageId:sent.id._serialized };
      }
      case 'contacts': { let providerMessageId:string|undefined; for(const card of operation.vcards) { const sent = await chat.sendMessage(card,{parseVCards:true}); providerMessageId=sent.id._serialized; } return {providerMessageId}; }
      case 'message': {
        const message = await client.getMessageById(operation.messageId);
        if ((await message.getChat()).id._serialized !== chat.id._serialized) throw new Error('The message does not belong to this conversation.');
        switch(operation.action) {
          case 'react': {
            if (!['😂', '🤣'].includes(operation.emoji.replace(/\uFE0F/gu, ''))) {
              await message.react(operation.emoji);
              break;
            }
            // The console needs the outgoing reaction's provider ID, including when a
            // different device originally sent the text. A cached copy predates react().
            const ownReaction = async () => {
              const current = await message.reload();
              const groups = await current?.getReactions();
              return groups?.flatMap(group => group.senders).find(sender =>
                sender.id?.fromMe && sender.reaction === operation.emoji &&
                equivalentWhatsAppMessageIds(sender.msgId?._serialized, message.id._serialized))?.id._serialized;
            };
            const before = await ownReaction().then(id => ({ id }), () => undefined);
            await message.react(operation.emoji);
            if (before) for (const delay of [0, 100, 300, 600]) {
              if (delay) await new Promise(resolve => setTimeout(resolve, delay));
              const after = await ownReaction().catch(() => undefined);
              if (after && after !== before.id) return { completed: true, reactionMessageId: after };
            }
            return { completed: true };
          }
          case 'forward': await message.forward(operation.destinationChatId); break;
          case 'keep':
          case 'unkeep':
            await whatsappWebLibrary.keepMessage(this.requireLibraryPage(), chat.id._serialized, message.id._serialized, operation.action === 'keep');
            break;
          case 'star': await message.star(); break;
          case 'unstar': await message.unstar(); break;
          case 'info': return message.getInfo();
          case 'reactions': return message.getReactions();
          case 'delete-local': await message.delete(false); break;
          case 'vote': await message.vote(operation.options); break;
        }
        break;
      }
    }
    return { completed:true };
  }

  async getKnownContacts(): Promise<KnownContact[]> {
    await this.waitForReady('getKnownContacts');
    if (!this.requireClient().getContacts) {
      return [];
    }
    const contacts = await this.requireClient().getContacts?.();
    if (!contacts) {
      return [];
    }
    return contacts
      .filter((contact) => Boolean(contact.isMyContact || contact.isMe))
      .map((contact) => ({
        wid: contact.id?._serialized ?? contact.id?.user ?? '',
        displayName: contact.name ?? contact.pushname
      }))
      .filter((contact) => contact.wid.length > 0);
  }

  async isKnownContact(wid: string): Promise<boolean> {
    if (!this.requireClient().getContactById) {
      return false;
    }
    try {
      const contact = await this.requireClient().getContactById?.(wid);
      return Boolean(contact?.isMyContact || contact?.isMe);
    } catch (error) {
      this.recordRawError('contact.resolve', error, { wid }, 'debug');
      logger.debug({ error, wid }, 'Unable to resolve WhatsApp contact');
      return false;
    }
  }

  async getUserProfileNames(_wids: string[]): Promise<WhatsAppUserProfileNames[]> {
    throw new Error('whatsapp-web.js transport does not support getUserProfileNames.');
  }

  async saveContactToAddressBook(_wid: string, _contactName: string): Promise<void> {
    throw new Error('whatsapp-web.js transport does not support saveContactToAddressBook.');
  }

  async createGroup(
    title: string,
    participantWids: string[],
    options: CreateGroupOptions = {}
  ): Promise<CreatedGroup> {
    const client = this.requireClient();
    const createGroup = typeof client.createGroup === 'function'
      ? client.createGroup.bind(client)
      : undefined;
    const resolvedParticipantWids = unique(participantWids);
    const rawErrorContext = {
      titleLength: title.length,
      participantWids,
      resolvedParticipantWids,
      options
    };
    const attemptCreateGroup = async (
      attemptedParticipantWids: string[],
      attempt: 'authoritative'
    ): Promise<CreatedGroup> => {
      const attemptContext = {
        ...rawErrorContext,
        attempt,
        resolvedParticipantWids: attemptedParticipantWids
      };
      try {
        const privateResult = await this.executePrivateProbe<PrivateProbeCreatedGroup>('group.create', {
          title,
          participantWids: attemptedParticipantWids,
          options
        });
        const created = {
          chatId: privateResult.chatId,
          title: privateResult.title?.trim() || title,
          participants: normalizeCreateGroupParticipants(privateResult.participants)
        };
        const observation = privateResult.rateLimitObservation;
        if (observation !== undefined) {
          if (
            observation.code !== 'rate_overlimit'
            || observation.outcome !== 'unknown'
            || (observation.message !== undefined && typeof observation.message !== 'string')
          ) {
            throw new Error('WhatsApp private createGroup returned an invalid rate-limit observation.');
          }
          return observeTransportRateLimit(created, new TransportRateLimitError({
            providerId: 'web',
            method: 'createGroup',
            source: 'provider',
            outcome: 'unknown',
            ...(observation.message ? { message: observation.message } : {}),
            cause: observation
          }));
        }
        return observeCreatedGroupParticipantRateLimit(created, 'web', 'createGroup');
      } catch (error) {
        const normalizedError = normalizeStructuredTransportRateLimitError(error, {
          providerId: 'web',
          method: 'createGroup',
          outcome: 'rejected'
        });
        if (findTransportRateLimitError(normalizedError)) {
          throw normalizedError;
        }
        if (!isPrivateGroupCreateUnavailable(error)) {
          throw new Error(
            `WhatsApp createGroup failed: ${sanitizeWhatsAppFailureDetail(errorMessage(error))}`,
            { cause: error }
          );
        }
      }

      if (!createGroup) {
        throw new Error('Transport method not supported by current whatsapp-web.js Client: createGroup');
      }
      let result: Awaited<ReturnType<NonNullable<WhatsappClientLike['createGroup']>>>;
      try {
        // The public client helper loops invitation sends internally without a
        // pacing hook. Disable that hidden loop so 403 rows remain explicit;
        // only platform-owned, paced boundaries may deliver invite-v4.
        result = await createGroup(title, attemptedParticipantWids, {
          ...options,
          autoSendInviteV4: false
        });
      } catch (error) {
        this.recordRawError('group.create', error, attemptContext, 'error');
        throw error;
      }
      if (typeof result === 'string') {
        this.recordRawError('group.create', result, attemptContext, 'error');
        throw new Error(`WhatsApp createGroup failed: ${sanitizeWhatsAppFailureDetail(result)}`);
      }

      const chatId = normalizeCreatedGroupChatId(result?.gid);
      if (!chatId) {
        this.recordRawError('group.create.invalidResult', result, attemptContext, 'error');
        throw new Error('WhatsApp createGroup did not return a group chat id.');
      }

      return observeCreatedGroupParticipantRateLimit({
        chatId,
        title: typeof result?.title === 'string' ? result.title : title,
        participants: normalizeCreateGroupParticipants(result?.participants)
      }, 'web', 'createGroup');
    };
    return attemptCreateGroup(resolvedParticipantWids, 'authoritative');
  }

  createCommunitySubgroupCandidate(
    _title: string,
    _parentCommunityJid: string,
    _creatorEvidence: GroupParticipantIdentityEvidence
  ): Promise<CreatedCommunitySubgroupCandidate> {
    return Promise.reject(new Error('createCommunitySubgroupCandidate is owned by baileys.'));
  }

  async createCommunity(title: string, options: CreateCommunityOptions = {}): Promise<CreatedCommunity> {
    const result = await this.executePrivateProbe<PrivateProbeCreatedCommunity>('community.create', {
      title,
      options
    });
    this.notePrivateProbeVerified('community.create');
    return {
      chatId: result.chatId,
      title: result.title?.trim() || title,
      ...(result.description ? { description: result.description } : {}),
      ...(result.announcementGroupChatId ? { announcementGroupChatId: result.announcementGroupChatId } : {})
    };
  }

  async deactivateCommunity(chatId: string): Promise<void> {
    assertGroupJid(chatId, 'chatId');
    await this.executePrivateProbe<null>('community.deactivate', { communityJid: chatId });
    if (await this.verifyCommunityDeactivated(chatId)) {
      this.notePrivateProbeVerified('community.deactivate');
      return;
    }
    this.notePrivateProbeError('community.deactivate', 'Community deactivate verification failed.');
    throw new Error('WhatsApp community deactivate verification failed: community state could not be verified as deactivated.');
  }

  async getGroupMetadataSnapshot(chatId: string): Promise<GroupMetadataSnapshot> {
    const snapshots: GroupMetadataSnapshot[] = [];
    const client = this.requireClient();
    const fromChat = await this.readGroupMetadataFromChat(chatId, client);
    if (fromChat) {
      snapshots.push(fromChat);
      if (!needsGroupMetadataFallback(fromChat)) {
        return fromChat;
      }
    }

    const fromChatModel = await this.readGroupMetadataFromChatModel(chatId);
    if (fromChatModel) {
      snapshots.push(fromChatModel);
      const merged = mergeGroupMetadataSnapshots(chatId, snapshots);
      if (!needsGroupMetadataFallback(merged)) {
        return merged;
      }
    }

    const fromCollection = await this.readGroupMetadataFromCollection(chatId);
    if (fromCollection) {
      snapshots.push(fromCollection);
    }
    if (snapshots.length > 0) {
      return mergeGroupMetadataSnapshots(chatId, snapshots);
    }

    return {
      chatId,
      metadataKeys: [],
      source: 'not-found'
    };
  }

  async getChatMessages(chatId: string, options: ChatMessageFetchOptions = {}): Promise<NormalizedMessage[]> {
    await this.waitForReady('getChatMessages');
    let fetched: unknown;
    try {
      const chat = await this.requireClient().getChatById(chatId);
      if (typeof chat?.fetchMessages !== 'function') {
        throw new Error('Transport method not supported by current whatsapp-web.js Chat: fetchMessages');
      }
      fetched = await chat.fetchMessages(chatMessageFetchOptions(options));
    } catch (error) {
      this.recordRawError('fetchMessages', error, { chatId }, 'debug');
      return this.getChatMessagesFromLibrary(chatId, options);
    }
    if (Array.isArray(fetched) && fetched.length === 0 && chatId.endsWith('@g.us')) {
      // A freshly opened group can have an empty chat cache while WA-JS can already read its history.
      try {
        return await this.getChatMessagesFromLibrary(chatId, options);
      } catch (error) {
        this.recordRawError('fetchMessages.emptyGroup', error, { chatId }, 'debug');
      }
    }
    return this.normalizeFetchedMessages(fetched);
  }

  async getQuotedMessageChain(
    message: NormalizedMessage,
    options: QuotedMessageChainOptions = {}
  ): Promise<NormalizedMessage[]> {
    const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? 6));
    if (!message.replyTo?.messageId || maxDepth === 0) {
      return [];
    }

    const rawChain = await this.getQuotedMessageChainFromRaw(message, maxDepth).catch((error) => {
      logger.debug({ error, messageId: message.id, chatId: message.chatId }, 'Unable to resolve quoted chain from raw WhatsApp messages');
      return undefined;
    });
    if (rawChain && rawChain.length > 0) {
      return rawChain;
    }

    let chain = await this.getQuotedMessageChainFromFetchedMessages(message, options);
    if (chain.length === 0 && options.syncIfMissing && this.syncChatHistory) {
      await this.syncChatHistory(message.chatId).catch((error) => {
        logger.debug({ error, chatId: message.chatId }, 'Unable to sync chat history before quoted chain fallback');
        return false;
      });
      chain = await this.getQuotedMessageChainFromFetchedMessages(message, options);
    }
    return chain;
  }

  async getGroupParticipants(chatId: string): Promise<GroupParticipant[]> {
    const chat = await this.requireClient().getChatById(chatId);
    return (chat.participants ?? []).map((participant: any) => ({
      wid: participant.id?._serialized ?? participant.id?.user ?? '',
      displayName: participant.name ?? participant.pushname,
      isAdmin: Boolean(participant.isAdmin),
      isSuperAdmin: Boolean(participant.isSuperAdmin)
    }));
  }

  async getGroupCapabilities(chatId: string): Promise<GroupCapabilities> {
    const botWid = await this.getCurrentBotWid();
    const participants = await this.getGroupParticipants(chatId);
    const botParticipant = participants.find((participant) => participant.wid === botWid);
    const botIsSuperAdmin = Boolean(botParticipant?.isSuperAdmin);
    const botIsAdmin = Boolean(botParticipant?.isAdmin || botIsSuperAdmin);

    return {
      botIsMember: Boolean(botParticipant),
      botIsAdmin,
      botIsSuperAdmin,
      canSend: Boolean(botParticipant),
      canChangeInfo: botIsAdmin,
      canAddMembers: botIsAdmin,
      canRemoveMembers: botIsAdmin,
      canPromoteDemote: botIsAdmin,
      canDeleteMessages: botIsAdmin,
      canApproveMembers: botIsAdmin,
      canManageInvite: botIsAdmin,
      canSetSubject: botIsAdmin,
      canSetDescription: botIsAdmin
    };
  }

  private currentHistoryGateAccount(): string | undefined {
    const wid = this.client?.info?.wid;
    return wid?._serialized ?? (wid?.user ? `${wid.user}@c.us` : undefined);
  }

  private clearGroupHistoryGate(): void {
    // Replace the map so probes from the old link cannot repopulate it.
    this.disabledHistoryGroups = new Map();
    this.historyGateAccount = undefined;
  }

  groupHistoryWithoutWeb(
    chatId: string,
    participantWids?: string[],
    postJoin = false
  ): false | AddParticipantsWithHistoryResult | undefined {
    if (participantWids && uniqueStrings(participantWids).length === 0) {
      return { chatId, participants: [] };
    }
    const account = this.currentHistoryGateAccount();
    if (this.client && account !== this.historyGateAccount) {
      this.clearGroupHistoryGate();
    }
    const key = postJoin ? `post-join:${chatId}` : chatId;
    const expiresAt = this.disabledHistoryGroups.get(key);
    if (expiresAt === undefined || expiresAt <= Date.now()) {
      this.disabledHistoryGroups.delete(key);
      return undefined;
    }
    if (participantWids) {
      this.rejectDisabledHistoryGroup();
    }
    return false;
  }

  private rejectDisabledHistoryGroup(): never {
    const message = 'WhatsApp group-history sender is not enabled for this group.';
    this.notePrivateProbeError('group.historyBundle.check', message);
    throw new Error(message);
  }

  canSendGroupHistoryBundle(chatId: string): Promise<boolean> {
    return this.checkGroupHistoryGate(chatId, false);
  }

  private async checkGroupHistoryGate(chatId: string, postJoin: boolean): Promise<boolean> {
    const key = postJoin ? `post-join:${chatId}` : chatId;
    const account = this.currentHistoryGateAccount();
    if (account !== this.historyGateAccount) {
      this.clearGroupHistoryGate();
      this.historyGateAccount = account;
    }
    const cache = this.disabledHistoryGroups;
    cache.delete(key);
    const result = await this.executePrivateProbe<PrivateProbeHistoryBundleCheckResult>('group.historyBundle.check', {
      groupId: chatId, ...(postJoin ? { postJoin: true } : {})
    });
    if (account && account === this.currentHistoryGateAccount() && cache === this.disabledHistoryGroups) {
      cache.delete(key);
      if (result.enabled === false) {
        if (cache.size >= GROUP_HISTORY_GATE_MAX_ENTRIES) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) {
            cache.delete(oldest);
          }
        }
        cache.set(key, Date.now() + GROUP_HISTORY_GATE_TTL_MS);
      }
    }
    return result.enabled === true;
  }

  async addParticipant(chatId: string, participantWid: string): Promise<AddParticipantResult> {
    const raw = await this.callGroupParticipantMutation(
      chatId,
      participantWid,
      'addParticipants',
      'addParticipant',
      [[participantWid], { autoSendInviteV4: true }]
    );
    const normalized = normalizeAddParticipantsWithHistoryResult(raw, [participantWid])[0]!;
    const statusCode = normalized.code ?? 200;
    if (statusCode !== 200 && !normalized.isInviteV4Sent) {
      throw new Error(normalized.message || `WhatsApp rejected participant ${participantWid} with status ${statusCode}.`);
    }
    return {
      participantWid,
      status: normalized.isInviteV4Sent ? 'invited' : 'added',
      ...(normalized.code !== undefined ? { statusCode: normalized.code } : {}),
      ...(normalized.message ? { message: normalized.message } : {}),
      isInviteV4Sent: normalized.isInviteV4Sent
    };
  }

  claimRequiredGroupCreatorAdd(
    _chatId: string,
    _creatorEvidence: GroupParticipantIdentityEvidence,
    _idempotencyKey: string,
    _mode: 'create_or_rearm' | 'rearm_existing_only'
  ): Promise<RequiredGroupCreatorAddClaim> {
    return Promise.reject(new Error('claimRequiredGroupCreatorAdd is owned by whatsmeow.'));
  }

  addRequiredGroupCreatorOnce(
    _chatId: string,
    _creatorIdentityId: string,
    _providerWid: string,
    _idempotencyKey: string,
    _claimToken: string
  ): Promise<RequiredGroupCreatorAddResult> {
    return Promise.reject(new Error('addRequiredGroupCreatorOnce is owned by whatsmeow.'));
  }

  async addParticipantsWithHistory(
    chatId: string,
    participantWids: string[],
    options: AddParticipantsWithHistoryOptions
  ): Promise<AddParticipantsWithHistoryResult> {
    const uniqueParticipantWids = uniqueStrings(participantWids);
    if (uniqueParticipantWids.length === 0) {
      return { chatId, participants: [] };
    }
    if (await this.canSendGroupHistoryBundle(chatId) !== true) {
      this.rejectDisabledHistoryGroup();
    }
    const count = groupHistoryMessageCount(options.selectedMessageCount);
    if (!this.prepareAddedGroupHistory) throw new TransportProviderUnavailableError('baileys', 'The native history sender is unavailable.');
    // Verify the linked sender before the first membership mutation.
    const share = await this.prepareAddedGroupHistory(await this.getCurrentBotWid());
    const addedAfter = Math.floor(Date.now() / 1000);
    const participants: AddParticipantWithHistoryResult[] = [];
    let rateLimitObservation: TransportRateLimitError | undefined;
    for (const participantWid of uniqueParticipantWids) {
      let row;
      try {
        row = await this.nativeGroupMutations.run(() => whatsappWebLibrary.addParticipant(this.requireLibraryPage(), chatId, participantWid));
      } catch (error) {
        const normalized = normalizeStructuredTransportRateLimitError(error, {
          providerId: 'web',
          method: 'addParticipantsWithHistory',
          outcome: 'unknown'
        });
        const rateLimit = findTransportRateLimitError(normalized);
        if (!rateLimit) {
          throw normalized;
        }
        participants.push({
          participantWid,
          code: 429,
          message: rateLimit.message,
          isInviteV4Sent: false,
          historyRequested: false
        });
        rateLimitObservation = rateLimit;
        break;
      }
      const participantResult: AddParticipantWithHistoryResult = {
        participantWid, code: row.code, message: row.message, isInviteV4Sent: false, historyRequested: false
      };
      if (row.code === 403 && options.autoSendInviteV4 !== false && row.invite_code && row.invite_code_exp) {
        const { invite_code, invite_code_exp } = row;
        try {
          participantResult.isInviteV4Sent = await this.nativeGroupMutations.run(() =>
            whatsappWebLibrary.inviteParticipant(this.requireLibraryPage(), chatId, participantWid, invite_code, invite_code_exp, options.comment));
        } catch (error) {
          const normalized = normalizeStructuredTransportRateLimitError(error, {
            providerId: 'web',
            method: 'addParticipantsWithHistory',
            outcome: 'unknown'
          });
          const rateLimit = findTransportRateLimitError(normalized);
          if (!rateLimit) {
            throw normalized;
          }
          participantResult.code = 429;
          participantResult.message = rateLimit.message;
          participants.push(participantResult);
          rateLimitObservation = rateLimit;
          break;
        }
      }
      participants.push(participantResult);
      if (participantResult.code === 429) {
        rateLimitObservation = new TransportRateLimitError({
          providerId: 'web',
          method: 'addParticipantsWithHistory',
          source: 'provider',
          outcome: 'rejected',
          cause: participantResult
        });
        break;
      }
    }
    for (const participantWid of uniqueParticipantWids.slice(participants.length)) {
      participants.push({
        participantWid,
        isInviteV4Sent: false,
        historyRequested: false
      });
    }
    const addedParticipantWids = participants
      .filter((participant) => participant.code === 200)
      .map((participant) => participant.participantWid);
    let history: SendGroupHistoryBundleResult | undefined;
    let historyFailure: string | undefined;
    if (addedParticipantWids.length && !rateLimitObservation) {
      try {
        await this.verifyParticipantsPresent(chatId, addedParticipantWids);
        const delivered = await share(chatId, addedParticipantWids, count, addedAfter);
        if (!delivered.skippedReason && delivered.historyReceiverCount === addedParticipantWids.length) {
          history = { ...delivered, requestedParticipantWids: addedParticipantWids };
        } else {
          historyFailure = delivered.skippedReason ?? 'incomplete recipient confirmation';
        }
      } catch (error) {
        // The membership change already happened. Return its receipt even if history could not be confirmed.
        const normalized = normalizeStructuredTransportRateLimitError(error, { providerId: 'web', method: 'addParticipantsWithHistory', outcome: 'unknown' });
        rateLimitObservation = findTransportRateLimitError(normalized) ?? undefined;
        historyFailure = errorMessage(error);
      }
    }
    const result: AddParticipantsWithHistoryResult = {
      chatId,
      participants: participants.map((participant) => ({
        ...participant,
        ...(participant.code === 200 && historyFailure ? { message: `Added. History delivery unconfirmed: ${historyFailure}` } : {}),
        historyRequested: history !== undefined
          && addedParticipantWids.includes(participant.participantWid)
      })),
      ...(history ? { history } : {})
    };
    return rateLimitObservation
      ? observeTransportRateLimit(result, rateLimitObservation)
      : result;
  }

  async removeParticipant(chatId: string, participantWid: string): Promise<void> {
    await this.callGroupParticipantMutation(
      chatId,
      participantWid,
      'removeParticipants',
      'removeParticipant',
      [[participantWid]]
    );
  }

  async promoteParticipant(chatId: string, participantWid: string): Promise<void> {
    await this.callGroupParticipantMutation(
      chatId,
      participantWid,
      'promoteParticipants',
      'promoteParticipant',
      [[participantWid]]
    );
  }

  async demoteParticipant(chatId: string, participantWid: string): Promise<void> {
    await this.callGroupParticipantMutation(
      chatId,
      participantWid,
      'demoteParticipants',
      'demoteParticipant',
      [[participantWid]]
    );
  }

  async setGroupMemberTag(chatId: string, tag: string): Promise<void> {
    const normalizedTag = tag.trim();
    if (normalizedTag.length > 30) {
      throw new Error('WhatsApp group member tag must be 30 characters or fewer.');
    }
    const success = await this.executePrivateProbe<boolean>('group.memberTag.set', {
      groupId: chatId,
      tag: normalizedTag
    });
    if (success !== true) {
      throw new Error(`WhatsApp group member tag update was rejected for ${chatId}.`);
    }
    this.notePrivateProbeVerified('group.memberTag.set');
  }

  async approveMembershipRequest(chatId: string, participantWid: string): Promise<void> {
    await this.callGroupMembershipMutation(
      chatId,
      participantWid,
      'approveGroupMembershipRequests',
      'approveMembershipRequest'
    );
  }

  async rejectMembershipRequest(chatId: string, participantWid: string): Promise<void> {
    await this.callGroupMembershipMutation(
      chatId,
      participantWid,
      'rejectGroupMembershipRequests',
      'rejectMembershipRequest'
    );
  }

  async setGroupMessagesAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    await this.callGroupChatMethod(chatId, 'setMessagesAdminsOnly', [enabled]);
  }

  async setGroupInfoAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    await this.callGroupChatMethod(chatId, 'setInfoAdminsOnly', [enabled]);
  }

  async setGroupAddMembersAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    await this.callGroupChatMethod(chatId, 'setAddMembersAdminsOnly', [enabled]);
  }

  setGroupInviteLinkAdminsOnly(_chatId: string, _enabled: boolean): Promise<void> {
    return Promise.reject(new Error('WhatsApp Web transport does not own setGroupInviteLinkAdminsOnly.'));
  }

  async setGroupMembershipApprovalMode(chatId: string, enabled: boolean): Promise<void> {
    await this.setVerifiedGroupProperty(
      'setGroupMembershipApprovalMode',
      chatId,
      ['membership_approval_mode'],
      enabled,
      (raw) => booleanLike(raw.membershipApprovalMode) === enabled
    );
  }

  async setGroupDisappearingMessages(chatId: string, durationSeconds: number): Promise<void> {
    await this.setVerifiedGroupProperty(
      'setGroupDisappearingMessages',
      chatId,
      ['ephemeral'],
      durationSeconds,
      (raw) => Number(raw.ephemeralDuration) === durationSeconds
    );
  }

  reconcileGroupSettings(
    _chatId: string,
    _settings: GroupSettingsPatch
  ): Promise<GroupSettingsReconciliationResult> {
    return Promise.reject(new Error('WhatsApp Web transport does not own reconcileGroupSettings.'));
  }

  async setGroupReportToAdminMode(chatId: string, enabled: boolean): Promise<void> {
    await this.setVerifiedGroupProperty(
      'setGroupReportToAdminMode',
      chatId,
      ['report_to_admin_mode'],
      enabled ? 1 : 0,
      (raw) => booleanLike(raw.reportToAdminMode) === enabled
    );
  }

  async setGroupHistoryShareMode(chatId: string, mode: GroupHistoryShareMode): Promise<void> {
    await this.setVerifiedGroupProperty(
      'setGroupHistoryShareMode',
      chatId,
      ['member_share_group_history_mode'],
      mode,
      (raw) => raw.memberShareGroupHistoryMode === mode
    );
  }

  async setCommunityMemberAddEveryoneAllowed(chatId: string, enabled: boolean): Promise<void> {
    await this.setVerifiedCommunityProperty(
      'setCommunityMemberAddEveryoneAllowed',
      'community.memberAddPermission.set',
      chatId,
      enabled,
      (raw) =>
        raw.memberAddMode === (enabled ? 'all_member_add' : 'admin_add') ||
        booleanLike(raw.memberAddMode) === enabled
    );
  }

  async setCommunityGroupCreateEveryoneAllowed(chatId: string, enabled: boolean): Promise<void> {
    await this.setVerifiedCommunityProperty(
      'setCommunityGroupCreateEveryoneAllowed',
      'community.groupCreatePermission.set',
      chatId,
      enabled,
      (raw) => booleanLike(raw.allowNonAdminSubGroupCreation) === enabled
    );
  }

  async setGroupSubject(chatId: string, subject: string): Promise<void> {
    await this.callGroupChatMethod(chatId, 'setSubject', [subject]);
  }

  async setGroupDescription(chatId: string, description: string): Promise<void> {
    await this.callGroupChatMethod(chatId, 'setDescription', [description]);
  }

  async setGroupPicture(chatId: string, file: TransportFile): Promise<void> {
    const success = await this.executePrivateProbe<boolean>('group.picture.set', {
      groupId: chatId,
      media: await this.messageMediaFromTransportFile(file, 'setGroupPicture')
    });
    if (success !== true) {
      throw new Error('WhatsApp rejected the group/community picture update.');
    }
  }

  async deleteGroupPicture(chatId: string): Promise<void> {
    const success = await this.callGroupChatMethod(chatId, 'deletePicture', []);
    if (success !== true) {
      throw new Error('WhatsApp rejected the group/community picture removal.');
    }
  }

  async getGroupInviteCode(chatId: string): Promise<string | null> {
    const chat = await this.requireClient().getChatById(chatId);
    if (!chat.getInviteCode) {
      return null;
    }
    const inviteCode = await chat.getInviteCode();
    return typeof inviteCode === 'string' && inviteCode.trim() ? inviteCode : null;
  }

  async revokeGroupInvite(chatId: string): Promise<string | null> {
    const before = await this.getGroupInviteCode(chatId).catch(() => null);
    const code = await this.executePrivateProbe<string | null>('group.invite.reset', { groupId: chatId });
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (attempt > 0) {
        await sleep(500);
      }
      const current = await this.getGroupInviteCode(chatId).catch(() => null);
      if (current && code && current === code) {
        this.notePrivateProbeVerified('group.invite.reset');
        return current;
      }
      if (current && before && current !== before) {
        this.notePrivateProbeVerified('group.invite.reset');
        return current;
      }
      if (current && !before && !code) {
        this.notePrivateProbeVerified('group.invite.reset');
        return current;
      }
    }
    this.notePrivateProbeError('group.invite.reset', 'Invite reset verification failed.');
    throw new Error('WhatsApp group invite reset verification failed: invite code did not change or could not be read back.');
  }

  linkCommunityGroup(
    _childGroupJid: string,
    _parentCommunityJid: string,
    _expectedParticipantEvidence?: readonly GroupParticipantIdentityEvidence[],
    _pendingInviteV4ProviderEvidence?: readonly PendingInviteV4ProviderEvidence[]
  ): Promise<void> {
    return Promise.reject(new Error('linkCommunityGroup is owned by baileys.'));
  }

  probeCommunitySubgroupLink(
    _childGroupJid: string,
    _parentCommunityJid: string,
    _expectedParticipantEvidence?: readonly GroupParticipantIdentityEvidence[]
  ): Promise<CommunitySubgroupLinkProbe> {
    return Promise.reject(new Error('probeCommunitySubgroupLink is owned by baileys.'));
  }

  rearmNeverAttemptedCommunitySubgroupLink(
    _childGroupJid: string,
    _parentCommunityJid: string
  ): Promise<CommunitySubgroupLinkRearmResult> {
    return Promise.reject(new Error('rearmNeverAttemptedCommunitySubgroupLink is owned by baileys.'));
  }

  clearCommunityPendingInviteV4Participants(
    _childGroupJid: string,
    _participantEvidence: readonly GroupParticipantIdentityEvidence[]
  ): Promise<CommunityPendingInviteV4ClearResult> {
    return Promise.reject(new Error('clearCommunityPendingInviteV4Participants is owned by baileys.'));
  }

  unlinkCommunityGroup(_childGroupJid: string, _parentCommunityJid: string): Promise<void> {
    return Promise.reject(new Error('unlinkCommunityGroup is owned by baileys.'));
  }

  async leaveGroup(chatId: string): Promise<void> {
    const chat = await this.requireClient().getChatById(chatId);
    if (!chat?.leave) {
      throw new Error('Transport method not supported by current whatsapp-web.js GroupChat: leave');
    }
    await chat.leave();
  }

  async deleteChat(chatId: string): Promise<boolean> {
    const chat = await this.requireClient().getChatById(chatId);
    if (!chat?.delete) {
      throw new Error('Transport method not supported by current whatsapp-web.js Chat: delete');
    }
    return Boolean(await chat.delete());
  }

  async sendScheduledEvent(chatId: string, event: ScheduledEventInput): Promise<OutboundSendResult | null> {
    const scheduled = new WebScheduledEvent(event.title, event.startsAt, {
      // The public options type requires this key. WhatsApp generates a fresh 32-byte secret.
      messageSecret: undefined,
      // whatsapp-web.js creates a call link unless the call type is 'none'.
      callType: event.call ?? 'none',
      ...webEventExtras(event),
      ...(event.description ? { description: event.description } : {}),
      ...(event.location ? { location: event.location } : {}),
      ...(event.endsAt ? { endTime: event.endsAt } : {})
    });
    const sent = await this.requireClient().sendMessage(chatId, scheduled);
    return { messageId: sent?.id?._serialized };
  }

  private requireClient(): WhatsappClientLike {
    if (!this.client) {
      throw new Error('WhatsApp client has not been started');
    }
    return this.client;
  }

  private async waitForReady(operation: string): Promise<void> {
    if (this.readyDelivered) {
      return;
    }
    const deadline = Date.now() + 30_000;
    while (!this.readyDelivered && Date.now() < deadline) {
      if (this.readyDeliveryInFlight) {
        await this.readyDeliveryInFlight;
        if (this.readyDelivered) {
          return;
        }
      }
      const wid = this.client?.info?.wid;
      const serialized = wid?._serialized ?? (wid?.user ? `${wid.user}@c.us` : '');
      if (serialized) {
        await this.emitReadyOnce('client-info-fallback');
        if (this.readyDelivered) {
          return;
        }
      }
      await sleep(250);
    }
    throw new Error(`WhatsApp Web transport is not ready for ${operation}.`);
  }

  private recordRawError(
    operation: string,
    error: unknown,
    context?: Record<string, unknown> | undefined,
    level?: 'debug' | 'warn' | 'error' | undefined
  ): void {
    recordTransportRawError({
      config: this.config,
      operation,
      error,
      ...(context ? { context } : {}),
      ...(level ? { level } : {})
    });
  }

  private async executePrivateProbe<T>(probeId: PrivateProbeId, input?: unknown): Promise<T> {
    const page = this.requireClient().pupPage;
    if (!page?.evaluate) {
      const message = 'WhatsApp page runtime is unavailable.';
      this.notePrivateProbeError(probeId, message);
      throw new Error(message);
    }
    try {
      const result = await executePrivateProbe<T>(page, probeId, input);
      this.notePrivateProbeSuccess(probeId);
      return result;
    } catch (error) {
      this.recordRawError(probeId, error, { probeId, input });
      this.notePrivateProbeError(probeId, errorMessage(error));
      throw error;
    }
  }

  private notePrivateProbeSuccess(probeId: string): void {
    const existing = this.privateProbeState.get(probeId);
    this.privateProbeState.set(probeId, {
      ...(existing?.lastVerificationAt ? { lastVerificationAt: existing.lastVerificationAt } : {})
    });
  }

  private notePrivateProbeVerified(probeId: string): void {
    this.privateProbeState.set(probeId, {
      lastVerificationAt: new Date().toISOString()
    });
  }

  private notePrivateProbeError(probeId: string, message: string): void {
    const existing = this.privateProbeState.get(probeId);
    this.privateProbeState.set(probeId, {
      lastError: message,
      ...(existing?.lastVerificationAt ? { lastVerificationAt: existing.lastVerificationAt } : {})
    });
  }

  private privateProbeSessionReadyState(): string {
    if (!this.client) {
      return 'not-started';
    }
    return this.client.info?.wid ? 'ready' : 'client-created';
  }

  private async callGroupChatMethod(chatId: string, method: string, args: unknown[]): Promise<unknown> {
    const chat = await this.requireClient().getChatById(chatId);
    const fn = chat?.[method];
    if (typeof fn !== 'function') {
      throw new Error(`Transport method not supported by current whatsapp-web.js GroupChat: ${method}`);
    }
    return fn.apply(chat, args);
  }

  private async callGroupParticipantMutation(
    chatId: string,
    participantWid: string,
    webMethod: string,
    transportMethod: 'addParticipant' | 'removeParticipant' | 'promoteParticipant' | 'demoteParticipant',
    args: unknown[]
  ): Promise<unknown> {
    let result: unknown;
    try {
      result = await this.callGroupChatMethod(chatId, webMethod, args);
    } catch (error) {
      throw normalizeStructuredTransportRateLimitError(error, {
        providerId: 'web',
        method: transportMethod,
        outcome: 'rejected'
      });
    }
    const statusCode = webParticipantResultStatusCode(result, participantWid);
    if (statusCode === 429) {
      throw webParticipantRateLimitError(transportMethod, result);
    }
    if (transportMethod !== 'addParticipant' && statusCode !== undefined && statusCode !== 200) {
      throw new Error(`WhatsApp rejected ${transportMethod} with status ${statusCode}.`);
    }
    return result;
  }

  private async callGroupMembershipMutation(
    chatId: string,
    participantWid: string,
    webMethod: string,
    transportMethod: 'approveMembershipRequest' | 'rejectMembershipRequest'
  ): Promise<void> {
    let result: unknown;
    try {
      result = await this.callGroupChatMethod(chatId, webMethod, [{ requesterIds: [participantWid] }]);
    } catch (error) {
      throw normalizeStructuredTransportRateLimitError(error, {
        providerId: 'web',
        method: transportMethod,
        outcome: 'rejected'
      });
    }
    const outcome = webMembershipResultOutcome(result, participantWid);
    if (!outcome) {
      throw new Error(`WhatsApp did not return a ${transportMethod} outcome.`);
    }
    const errorCode = outcome.errorCode;
    if (errorCode === 429) {
      throw webParticipantRateLimitError(transportMethod, result);
    }
    if (errorCode !== undefined && errorCode !== 0 && errorCode !== 200) {
      throw new Error(`WhatsApp rejected ${transportMethod} with status ${errorCode}.`);
    }
    if (outcome.message === 'ServerStatusCodeError') {
      throw new Error(`WhatsApp rejected ${transportMethod} with an unspecified server status.`);
    }
  }

  private async sendMessageWithPrivateAddressing(
    operation: string,
    requestedChatId: string,
    content: string,
    sendOptions: Record<string, unknown>,
    verifyOptions?: SendTextOptions | undefined
  ): Promise<OutboundSendResult> {
    if (verifyOptions?.requiredRemoteChatId && verifyOptions.requiredRemoteChatId !== requestedChatId) {
      throw new TransportDeliveryError(
        `Pinned outbound address ${verifyOptions.requiredRemoteChatId} does not match requested address ${requestedChatId}.`,
        'not_sent',
        'private_address_unavailable'
      );
    }
    const candidate: PrivateOutboundCandidate = {
      addressMode: addressModeForWid(requestedChatId),
      chatId: requestedChatId,
      usePrivatePageSend: isPrivateWid(requestedChatId)
    };
    const attempts: OutboundSendAttempt[] = [];
    let lastError: unknown;
    let sent: any;
    const sentResultForAttempt = (): Partial<OutboundSendAttempt> => outboundAttemptFieldsFromResult(outboundSendResultFromMessage(sent));
    try {
      sent = await this.sendMessageForCandidate(candidate, content, sendOptions, verifyOptions);
      const result = await this.verifiedOutboundSendResult(operation, candidate.chatId, sent, verifyOptions);
      attempts.push({ ...outboundAttemptFieldsFromResult(result), addressMode: candidate.addressMode, chatId: candidate.chatId });
      return this.withPrivateSendMetadata(result, candidate, attempts, requestedChatId);
    } catch (error) {
      if (isTransportProviderUnavailableError(error)) throw error;
      const classifiedError = classifyWebDeliveryError(error);
      lastError = classifiedError;
      this.recordRawError(`${operation}.attempt`, classifiedError, {
        operation,
        requestedChatId,
        addressMode: candidate.addressMode,
        chatId: candidate.chatId,
        ...sentResultForAttempt()
      });
      attempts.push({
        addressMode: candidate.addressMode,
        chatId: candidate.chatId,
        ...sentResultForAttempt(),
        error: errorMessage(classifiedError)
      });
      if (!isDefinitelyNotSentTransportError(classifiedError)) {
        throw webDeliveryFailure(privateDeliveryFailureMessage(operation, requestedChatId, attempts, classifiedError), classifiedError);
      }
    }

    const message = privateDeliveryFailureMessage(operation, requestedChatId, attempts, lastError);
    if (isPrivateWid(requestedChatId)) {
      throw new TransportDeliveryError(message, 'not_sent', 'private_address_unavailable', { cause: lastError });
    }
    if (lastError instanceof TransportDeliveryError) {
      throw new TransportDeliveryError(message, lastError.certainty, lastError.code, { cause: lastError });
    }
    throw new TransportDeliveryError(message, 'unknown', 'delivery_unknown', { cause: lastError });
  }

  private async sendMessageForCandidate(
    candidate: PrivateOutboundCandidate,
    content: string,
    sendOptions: Record<string, unknown>,
    verifyOptions?: SendTextOptions | undefined
  ): Promise<any> {
    const preparedSendOptions = await this.prepareSendOptionsForCandidate(candidate.chatId, sendOptions);
    if (candidate.usePrivatePageSend) {
      return this.sendPrivatePageMessage(candidate.chatId, content, preparedSendOptions, verifyOptions);
    }

    const client = this.requireClient();
    const args = clientSendMessageArgs(content, preparedSendOptions);
    const quotedMessageId = stringValue(preparedSendOptions.quotedMessageId);
    const replyTarget = quotedMessageId && preparedSendOptions.ignoreQuoteErrors !== false
      ? this.cachedReplyTarget(quotedMessageId)
      : undefined;
    if (replyTarget) {
      const replyOptions = { ...args.options };
      delete replyOptions.quotedMessageId;
      return replyTarget.reply(args.content, candidate.chatId, replyOptions);
    }
    return client.sendMessage(candidate.chatId, args.content, args.options);
  }

  private async prepareSendOptionsForCandidate(
    chatId: string,
    sendOptions: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const quotedMessageId = stringValue(sendOptions.quotedMessageId);
    if (!quotedMessageId || sendOptions.ignoreQuoteErrors !== false) {
      return sendOptions;
    }

    const inspected = await this.executePrivateProbe<PrivateProbeQuoteInspectResult>('message.quote.inspect', {
      chatId,
      quotedMessageId
    });
    if (!inspected.found) {
      throw new Error(`Required quoted message is unavailable for reply context: ${quotedMessageId}`);
    }
    if (!inspected.canReply) {
      throw new Error(`Required quoted message cannot be used as a WhatsApp reply context: ${quotedMessageId}`);
    }
    return inspected.messageId && inspected.messageId !== quotedMessageId
      ? { ...sendOptions, quotedMessageId: inspected.messageId }
      : sendOptions;
  }

  private cachedReplyTarget(messageId: string): { reply(content: unknown, chatId?: string, options?: Record<string, unknown>): Promise<any> } | undefined {
    const message = this.cachedMessage(messageId);
    return typeof message?.reply === 'function' ? message : undefined;
  }

  private cachedMessage(messageId: string): any | undefined {
    for (const candidateMessageId of whatsAppMessageIdAliases(messageId)) {
      const message = this.messageCache.get(candidateMessageId);
      if (message) {
        return message;
      }
    }
    for (const [cachedMessageId, message] of this.messageCache) {
      if (equivalentWhatsAppMessageIds(cachedMessageId, messageId)) {
        return message;
      }
    }
    return undefined;
  }

  private async resolveMessage(messageId: string, candidateMessageIds = whatsAppMessageIdAliases(messageId)): Promise<any | undefined> {
    const cached = this.cachedMessage(messageId);
    if (cached) {
      return cached;
    }
    const client = this.client;
    if (typeof client?.getMessageById !== 'function') {
      return undefined;
    }
    for (const candidateMessageId of candidateMessageIds) {
      try {
        const message = await client.getMessageById(candidateMessageId);
        if (message) {
          this.cacheMessage(rawMessageId(message) ?? candidateMessageId, message);
          return message;
        }
      } catch (error) {
        logger.debug({ error, messageId: candidateMessageId }, 'Unable to fetch WhatsApp Web message by id');
      }
    }
    return undefined;
  }

  private async sendPrivatePageMessage(
    targetChatId: string,
    content: string,
    sendOptions: Record<string, unknown>,
    verifyOptions?: SendTextOptions | undefined
  ): Promise<any> {
    const page = this.requireClient().pupPage;
    if (!page) {
      throw new Error(`WhatsApp private send requires a browser page for ${targetChatId}.`);
    }
    const request: PrivateSendRequest = {
      targetChatId,
      content,
      options: privatePageSendOptions(sendOptions, verifyOptions)
    };
    return this.executePrivateProbe<any>('message.private.send', request);
  }

  private withPrivateSendMetadata(
    result: OutboundSendResult,
    candidate: PrivateOutboundCandidate,
    attempts: OutboundSendAttempt[],
    requestedChatId: string
  ): OutboundSendResult {
    if (!isPrivateWid(requestedChatId)) {
      return result;
    }
    return {
      ...result,
      addressMode: candidate.addressMode,
      deliveryChatId: candidate.chatId,
      attempts: [...attempts]
    };
  }

  private async messageMediaFromTransportFile(
    file: TransportFile,
    operation: string,
    maxBytes = NODE_BASE64_MAX_INPUT_BYTES
  ): Promise<unknown> {
    const buffer = await loadTransportFileBuffer(file, { operation, maxBytes });
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const wwebjs = require('whatsapp-web.js') as {
      MessageMedia: new (mimeType: string, data: string, filename?: string) => unknown;
    };
    return new wwebjs.MessageMedia(whatsappOutboundMimeType(file.mimeType), buffer.toString('base64'), file.filename);
  }

  private async verifiedOutboundSendResult(
    operation: string,
    requestedChatId: string,
    sent: any,
    options?: SendTextOptions | undefined
  ): Promise<OutboundSendResult> {
    const result = outboundSendResultFromMessage(sent);
    const requiredRemoteChatId = options?.requiredRemoteChatId;
    if (!requiredRemoteChatId) {
      return options?.waitForServerAck
        ? this.withServerAck(operation, requestedChatId, sent, result, options.deliveryAckTimeoutMs)
        : result;
    }
    if (!result.messageId) {
      throw webRemoteVerificationError(`${operation} did not return a WhatsApp message id for ${requestedChatId}.`);
    }
    if (!result.remoteChatId) {
      void this.deleteMisdeliveredMessage(sent, operation, requestedChatId, requiredRemoteChatId, undefined);
      throw webRemoteVerificationError(
        `${operation} could not verify the WhatsApp remote for ${result.messageId}; expected ${requiredRemoteChatId}.`
      );
    }
    if (result.remoteChatId !== requiredRemoteChatId) {
      void this.deleteMisdeliveredMessage(sent, operation, requestedChatId, requiredRemoteChatId, result.remoteChatId);
      throw webRemoteVerificationError(
        `${operation} returned remote ${result.remoteChatId} for ${requestedChatId}; expected ${requiredRemoteChatId}.`
      );
    }
    return options?.waitForServerAck
      ? this.withServerAck(operation, requestedChatId, sent, result, options.deliveryAckTimeoutMs)
      : result;
  }

  private async withServerAck(
    operation: string,
    requestedChatId: string,
    sent: any,
    result: OutboundSendResult,
    timeoutMs: number | undefined
  ): Promise<OutboundSendResult> {
    if (!result.messageId) {
      throw webRemoteVerificationError(`${operation} did not return a WhatsApp message id for ${requestedChatId}.`);
    }
    const ack = await this.waitForServerAck(result.messageId, sent?.ack, timeoutMs);
    return { ...result, ack };
  }

  private async waitForServerAck(
    messageId: string,
    initialAck: unknown,
    timeoutMs: number | undefined
  ): Promise<number> {
    const currentAck = maxAck(normalizeAck(initialAck), this.recentAcks.get(messageId));
    if (currentAck !== undefined) {
      if (currentAck === ACK_ERROR) {
        throw webDeliveryRejectedError(`WhatsApp reported an error ACK for ${messageId}.`);
      }
      if (currentAck >= ACK_SERVER) {
        return currentAck;
      }
    }

    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeAckWaiter(messageId, waiter);
        reject(new TransportDeliveryError(
          `Timed out waiting for WhatsApp server ACK for ${messageId}.`,
          'unknown',
          'delivery_unknown'
        ));
      }, normalizeDeliveryAckTimeoutMs(timeoutMs));
      const waiter: AckWaiter = {
        timer,
        resolve: (ack) => {
          clearTimeout(timer);
          resolve(ack);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        }
      };
      const waiters = this.ackWaiters.get(messageId) ?? [];
      waiters.push(waiter);
      this.ackWaiters.set(messageId, waiters);
    });
  }

  private rememberAck(messageId: string | undefined, ackValue: unknown): void {
    const ack = normalizeAck(ackValue);
    if (!messageId || ack === undefined) {
      return;
    }
    this.recentAcks.set(messageId, ack);
    while (this.recentAcks.size > MAX_RECENT_ACKS) {
      const oldestKey = this.recentAcks.keys().next().value as string | undefined;
      if (!oldestKey) {
        break;
      }
      this.recentAcks.delete(oldestKey);
    }
    const waiters = this.ackWaiters.get(messageId) ?? [];
    if (waiters.length === 0) {
      return;
    }
    if (ack === ACK_ERROR) {
      this.ackWaiters.delete(messageId);
      for (const waiter of waiters) {
        waiter.reject(webDeliveryRejectedError(`WhatsApp reported an error ACK for ${messageId}.`));
      }
      return;
    }
    if (ack >= ACK_SERVER) {
      this.ackWaiters.delete(messageId);
      for (const waiter of waiters) {
        waiter.resolve(ack);
      }
    }
  }

  private removeAckWaiter(messageId: string, waiter: AckWaiter): void {
    const waiters = this.ackWaiters.get(messageId);
    if (!waiters) {
      return;
    }
    const next = waiters.filter((candidate) => candidate !== waiter);
    if (next.length > 0) {
      this.ackWaiters.set(messageId, next);
    } else {
      this.ackWaiters.delete(messageId);
    }
  }

  private rejectAckWaiters(error: Error): void {
    for (const waiters of this.ackWaiters.values()) {
      for (const waiter of waiters) {
        waiter.reject(error);
      }
    }
    this.ackWaiters.clear();
  }

  private resetClientRuntimeState(options: { clearHandlers: boolean }): void {
    this.stopReadyFallbackPoll();
    this.messageCache.clear();
    this.deliveredMessageIds.clear();
    this.pairingCodeRequest = undefined;
    this.readyDelivered = false;
    this.readyDeliveryInFlight = undefined;
    this.readyFallbackEventListenersAttached = false;
    this.recentAcks.clear();
    if (options.clearHandlers) {
      this.handlers = {};
    }
  }

  private releaseClientRuntimeMemory(reason: string): void {
    const gc = (globalThis as typeof globalThis & { gc?: () => void }).gc;
    if (typeof gc !== 'function') {
      return;
    }
    try {
      gc();
      gc();
    } catch (error) {
      logger.debug({ error, reason }, 'Unable to request JavaScript garbage collection after WhatsApp Web client teardown');
    }
  }

  private async deleteMisdeliveredMessage(
    sent: any,
    operation: string,
    requestedChatId: string,
    requiredRemoteChatId: string,
    actualRemoteChatId: string | undefined
  ): Promise<void> {
    if (typeof sent?.delete !== 'function') {
      logger.warn({
        operation,
        requestedChatId,
        requiredRemoteChatId,
        actualRemoteChatId
      }, 'Unable to delete misdelivered WhatsApp message because the returned message has no delete method');
      return;
    }
    try {
      await sent.delete(true);
      logger.warn({
        operation,
        requestedChatId,
        requiredRemoteChatId,
        actualRemoteChatId
      }, 'Deleted WhatsApp message after remote verification failed');
    } catch (error) {
      logger.warn({
        error,
        operation,
        requestedChatId,
        requiredRemoteChatId,
        actualRemoteChatId
      }, 'Unable to delete WhatsApp message after remote verification failed');
      this.recordRawError('message.deleteMisdelivered', error, {
        operation,
        requestedChatId,
        requiredRemoteChatId,
        actualRemoteChatId
      });
    }
  }

  private async setVerifiedCommunityProperty(
    transportMethod: 'setCommunityMemberAddEveryoneAllowed' | 'setCommunityGroupCreateEveryoneAllowed',
    probeId: PrivateProbeId,
    chatId: string,
    enabled: boolean,
    verify: (raw: Record<string, unknown>) => boolean
  ): Promise<void> {
    assertGroupJid(chatId, 'chatId');
    try {
      const success = await this.executePrivateProbe<boolean>(probeId, {
        communityJid: chatId,
        enabled
      });
      if (success !== true) {
        throw new Error('WhatsApp rejected the community property update.');
      }
      for (let attempt = 0; attempt < 8; attempt += 1) {
        if (attempt > 0) {
          await sleep(500);
        }
        const snapshot = await this.getGroupMetadataSnapshot(chatId);
        const raw = isRecord(snapshot.raw) ? snapshot.raw : {};
        if (verify(raw)) {
          this.notePrivateProbeVerified(probeId);
          return;
        }
      }
      throw new Error('metadata did not change');
    } catch (error) {
      this.recordRawError(probeId, error, { chatId, enabled });
      this.notePrivateProbeError(probeId, errorMessage(error));
      const normalizedError = normalizeStructuredTransportRateLimitError(error, {
        providerId: 'web',
        method: transportMethod,
        outcome: 'rejected'
      });
      if (findTransportRateLimitError(normalizedError)) {
        throw normalizedError;
      }
      throw new Error(
        'WhatsApp community property update failed for ' + chatId + ': ' + errorMessage(error),
        { cause: error }
      );
    }
  }

  private async verifyCommunityDeactivated(chatId: string): Promise<boolean> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (attempt > 0) {
        await sleep(500);
      }
      const metadata = await this.getGroupMetadataSnapshot(chatId).catch((error) => {
        this.recordRawError('community.deactivate.verify', error, { chatId }, 'debug');
        const normalized = normalizeStructuredTransportRateLimitError(error, {
          providerId: 'web',
          method: 'deactivateCommunity',
          outcome: 'unknown'
        });
        if (findTransportRateLimitError(normalized)) {
          throw normalized;
        }
        return undefined;
      });
      if (metadata && metadata.source !== 'not-found' && metadata.isCommunity === false) {
        return true;
      }
    }
    return false;
  }

  private async setVerifiedGroupProperty(
    transportMethod:
      | 'setGroupMembershipApprovalMode'
      | 'setGroupDisappearingMessages'
      | 'setGroupReportToAdminMode'
      | 'setGroupHistoryShareMode',
    chatId: string,
    propertyCandidates: string[],
    propertyValue: string | number | boolean,
    verify: (raw: Record<string, unknown>) => boolean
  ): Promise<void> {
    const failures: string[] = [];
    for (const propertyName of propertyCandidates) {
      try {
        const success = await this.setGroupPropertyViaPrivateApi(chatId, propertyName, propertyValue);
        if (success !== true) {
          failures.push(`${propertyName}: rejected`);
          continue;
        }
        for (let attempt = 0; attempt < 8; attempt += 1) {
          if (attempt > 0) {
            await sleep(500);
          }
          const snapshot = await this.getGroupMetadataSnapshot(chatId);
          const raw = isRecord(snapshot.raw) ? snapshot.raw : {};
          if (verify(raw)) {
            this.notePrivateProbeVerified('group.property.set');
            return;
          }
        }
        failures.push(`${propertyName}: metadata did not change`);
      } catch (error) {
        this.recordRawError('group.property.set', error, {
          chatId,
          propertyName
        });
        const normalizedError = normalizeStructuredTransportRateLimitError(error, {
          providerId: 'web',
          method: transportMethod,
          outcome: 'rejected'
        });
        if (findTransportRateLimitError(normalizedError)) {
          throw normalizedError;
        }
        failures.push(`${propertyName}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error(`WhatsApp group property update failed for ${chatId}: ${failures.join('; ')}`);
  }

  private async setGroupPropertyViaPrivateApi(chatId: string, propertyName: string, propertyValue: string | number | boolean): Promise<boolean> {
    return this.executePrivateProbe<boolean>('group.property.set', {
      groupId: chatId,
      propertyName,
      propertyValue
    });
  }

  private async verifyParticipantsPresent(chatId: string, participantWids: string[]): Promise<void> {
    const expected = await Promise.all(participantWids.map(wid => this.getContactAliases(wid)));
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (attempt > 0) {
        await sleep(500);
      }
      const current = new Set((await this.getGroupParticipants(chatId)).map((participant) => participant.wid));
      if (expected.every(aliases => aliases.some(wid => current.has(wid)))) {
        return;
      }
    }
    throw new Error(`WhatsApp participant add verification failed for ${chatId}: ${participantWids.join(', ')} were not all present.`);
  }

  private async runEventHandler(event: string, handler: () => Promise<void>): Promise<void> {
    try {
      await handler();
    } catch (error) {
      this.recordRawError(`event.${event}`, error, { event }, 'error');
      // Failures from the browser side may be plain objects or another realm's Errors, which log as {}:
      // record their name and message, with identifiers scrubbed.
      logger.error({ event, ...describeHandlerFailure(error) }, 'WhatsApp event handler failed');
    }
  }

  private emitReadyOnce(source: 'ready-event' | 'client-info-fallback'): Promise<void> {
    if (this.readyDelivered) {
      return Promise.resolve();
    }
    if (this.readyDeliveryInFlight) {
      return this.readyDeliveryInFlight;
    }
    this.readyDeliveryInFlight = this.runEventHandler('ready', async () => {
      await this.attachFallbackEventListeners(source);
      const botWid = await this.getCurrentBotWid();
      if (!botWid) {
        throw new Error('WhatsApp client ready source did not expose a bot wid.');
      }
      this.readyDelivered = true;
      this.loggedOutMessage = undefined;
      this.stopReadyFallbackPoll();
      const displayName = await this.currentClientDisplayName(botWid);
      logger.info({ botWid, source, ...(displayName ? { displayName } : {}) }, 'WhatsApp client ready');
      if (displayName) {
        await this.handlers.onReady?.(botWid, { displayName });
      } else {
        await this.handlers.onReady?.(botWid);
      }
    }).finally(() => {
      this.readyDeliveryInFlight = undefined;
    });
    return this.readyDeliveryInFlight;
  }

  private async currentClientDisplayName(botWid: string): Promise<string | undefined> {
    const client = this.requireClient();
    const fromInfo = cleanDisplayName(client.info?.pushname);
    if (fromInfo) {
      return fromInfo;
    }
    if (!client.getContactById) {
      return undefined;
    }
    try {
      const contact = await client.getContactById(botWid);
      return cleanDisplayName(contact?.pushname) ?? cleanDisplayName(contact?.name);
    } catch (error) {
      this.recordRawError('account.displayName.resolve', error, { wid: botWid }, 'debug');
      logger.debug({ error, wid: botWid }, 'Unable to resolve WhatsApp account display name');
      return undefined;
    }
  }

  private async attachFallbackEventListeners(source: 'ready-event' | 'client-info-fallback'): Promise<void> {
    if (source !== 'client-info-fallback' || this.readyFallbackEventListenersAttached) {
      return;
    }
    const client = this.requireClient();
    if (typeof client.attachEventListeners === 'function') {
      try {
        await client.attachEventListeners();
      } catch (error) {
        // After a re-auth the library may attach its own listeners at the same moment; Puppeteer then refuses to
        // expose a page binding twice. The listeners are in place, so this counts as attached.
        if (!/page binding .* already exists/i.test(error instanceof Error ? error.message : String(error))) throw error;
      }
      this.readyFallbackEventListenersAttached = true;
    }
  }

  private startReadyFallbackPoll(): void {
    if (this.readyDelivered || this.readyFallbackTimer) {
      return;
    }
    this.readyFallbackPolls = 0;
    this.readyFallbackTimer = setInterval(() => {
      this.readyFallbackPolls += 1;
      const wid = this.client?.info?.wid;
      const serialized = wid?._serialized ?? (wid?.user ? `${wid.user}@c.us` : '');
      if (serialized) {
        void this.emitReadyOnce('client-info-fallback');
        return;
      }
      if (this.readyFallbackPolls >= READY_FALLBACK_MAX_POLLS) {
        this.stopReadyFallbackPoll();
      }
    }, READY_FALLBACK_POLL_INTERVAL_MS);
  }

  private stopReadyFallbackPoll(): void {
    if (this.readyFallbackTimer) {
      clearInterval(this.readyFallbackTimer);
      this.readyFallbackTimer = undefined;
    }
    this.readyFallbackPolls = 0;
  }

  private skipDeliveredMessage(messageId: string): boolean {
    if (this.deliveredMessageIds.has(messageId)) {
      return true;
    }
    this.deliveredMessageIds.add(messageId);
    const maxDeliveredIds = Math.max(this.messageCacheLimit, 1);
    while (this.deliveredMessageIds.size > maxDeliveredIds) {
      const oldestMessageId = this.deliveredMessageIds.keys().next().value as string | undefined;
      if (!oldestMessageId) {
        break;
      }
      this.deliveredMessageIds.delete(oldestMessageId);
    }
    return false;
  }

  private async readGroupMetadataFromChat(
    chatId: string,
    client: WhatsappClientLike
  ): Promise<GroupMetadataSnapshot | undefined> {
    try {
      const chat = await client.getChatById(chatId);
      return snapshotFromGroupMetadata(chatId, chat?.groupMetadata, 'chat.groupMetadata');
    } catch (error) {
      this.recordRawError('metadata.chat.read', error, { chatId }, 'debug');
      const normalized = normalizeStructuredTransportRateLimitError(error, {
        providerId: 'web',
        method: 'groupMetadataRead',
        outcome: 'unknown'
      });
      if (findTransportRateLimitError(normalized)) {
        throw normalized;
      }
      logger.debug({ error, chatId }, 'Unable to read WhatsApp group metadata from chat');
      return undefined;
    }
  }

  private async readGroupMetadataFromChatModel(chatId: string): Promise<GroupMetadataSnapshot | undefined> {
    try {
      const model = await this.executePrivateProbe<unknown | null>('metadata.chatModel.read', { chatId });

      if (!isRecord(model)) {
        return undefined;
      }
      return snapshotFromGroupMetadata(chatId, model.groupMetadata, 'pupPage.WWebJS.getChatModel');
    } catch (error) {
      this.recordRawError('metadata.chatModel.read', error, { chatId }, 'debug');
      const normalized = normalizeStructuredTransportRateLimitError(error, {
        providerId: 'web',
        method: 'groupMetadataRead',
        outcome: 'unknown'
      });
      if (findTransportRateLimitError(normalized)) {
        throw normalized;
      }
      logger.debug({ error, chatId }, 'Unable to read WhatsApp group metadata from WWebJS chat model');
      return undefined;
    }
  }

  private async readGroupMetadataFromCollection(chatId: string): Promise<GroupMetadataSnapshot | undefined> {
    try {
      const metadata = await this.executePrivateProbe<unknown | null>('metadata.groupCollection.read', { chatId });

      return snapshotFromGroupMetadata(chatId, metadata, 'pupPage.groupMetadataCollection');
    } catch (error) {
      this.recordRawError('metadata.groupCollection.read', error, { chatId }, 'debug');
      const normalized = normalizeStructuredTransportRateLimitError(error, {
        providerId: 'web',
        method: 'groupMetadataRead',
        outcome: 'unknown'
      });
      if (findTransportRateLimitError(normalized)) {
        throw normalized;
      }
      logger.debug({ error, chatId }, 'Unable to read WhatsApp group metadata from group metadata collection');
      return undefined;
    }
  }

  private requireLibraryPage() {
    const page = this.requireClient().pupPage;
    if (!page) throw new TransportProviderUnavailableError('web', 'WhatsApp Web has no linked browser page.');
    return page;
  }

  private async getChatMessagesFromLibrary(chatId: string, options: ChatMessageFetchOptions): Promise<NormalizedMessage[]> {
    const fetched = await whatsappWebLibrary.messages(this.requireLibraryPage(), chatId, chatMessageFetchOptions(options));
    // WA-JS returns serialized models. Chat.fetchMessages wraps the same
    // data in Message to expose the original timestamp, sender, acknowledgement and flags.
    const { Message } = require('whatsapp-web.js') as { Message: new (client: unknown, model: unknown) => unknown };
    const client = this.requireClient();
    return this.normalizeFetchedMessages(fetched.map(model =>
      Number.isSafeInteger(model?.t) && typeof model.id?.id === 'string' && typeof model.id.fromMe === 'boolean'
        ? new Message(client, model) : model));
  }

  private async normalizeFetchedMessages(fetched: unknown): Promise<NormalizedMessage[]> {
    const messages = Array.isArray(fetched) ? fetched : [];
    const normalized = await Promise.all(messages.map(async (message) => {
      const normalized = await this.normalizeMessage(message);
      this.cacheMessage(normalized.id, message);
      return normalized;
    }));
    return normalized.sort((left, right) => left.timestamp.getTime() - right.timestamp.getTime());
  }

  private async normalizeMessage(message: any) {
    return normalizeWhatsappWebMessage(message, {
      currentBotWid: await this.getCurrentBotWid()
    });
  }

  private async getQuotedMessageChainFromRaw(
    message: NormalizedMessage,
    maxDepth: number
  ): Promise<NormalizedMessage[] | undefined> {
    let raw = rawMessageLike(message.raw) ? message.raw : this.messageCache.get(message.id);
    if (!rawMessageLike(raw)) {
      return undefined;
    }

    const chain: NormalizedMessage[] = [];
    const seen = new Set<string>([message.id]);
    for (let depth = 0; depth < maxDepth; depth += 1) {
      const quotedRaw = await raw.getQuotedMessage?.();
      if (!rawMessageLike(quotedRaw)) {
        break;
      }
      const quoted = await this.normalizeMessage(quotedRaw);
      if (seen.has(quoted.id) || quoted.chatId !== message.chatId) {
        break;
      }
      seen.add(quoted.id);
      this.cacheMessage(quoted.id, quotedRaw);
      chain.push(quoted);
      raw = quotedRaw;
      if (!quoted.replyTo?.messageId) {
        break;
      }
    }

    return chain.reverse();
  }

  private async getQuotedMessageChainFromFetchedMessages(
    message: NormalizedMessage,
    options: QuotedMessageChainOptions
  ): Promise<NormalizedMessage[]> {
    const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? 6));
    if (!message.replyTo?.messageId || maxDepth === 0) {
      return [];
    }

    const messages = await this.getChatMessages(message.chatId, {
      limit: options.fetchLimit ?? 80
    }).catch((error) => {
      this.recordRawError('message.quotedChain.fetch', error, {
        messageId: message.id,
        chatId: message.chatId
      }, 'debug');
      logger.debug({ error, chatId: message.chatId }, 'Unable to fetch recent messages for quoted chain');
      return [];
    });
    const byId = new Map(messages.map((candidate) => [candidate.id, candidate]));
    const chain: NormalizedMessage[] = [];
    const seen = new Set<string>([message.id]);
    let nextId: string | undefined = message.replyTo.messageId;
    for (let depth = 0; nextId && depth < maxDepth; depth += 1) {
      if (seen.has(nextId)) {
        break;
      }
      seen.add(nextId);
      const quoted = byId.get(nextId);
      if (!quoted || quoted.chatId !== message.chatId) {
        break;
      }
      chain.push(quoted);
      nextId = quoted.replyTo?.messageId;
    }
    return chain.reverse();
  }

  private cacheMessage(messageId: string, message: any): void {
    if (this.messageCacheLimit <= 0) {
      return;
    }
    if (this.messageCache.has(messageId)) {
      this.messageCache.delete(messageId);
    }
    this.messageCache.set(messageId, message);
    while (this.messageCache.size > this.messageCacheLimit) {
      const oldestMessageId = this.messageCache.keys().next().value as string | undefined;
      if (!oldestMessageId) {
        return;
      }
      this.messageCache.delete(oldestMessageId);
    }
  }
}

function rawMessageLike(value: unknown): value is { getQuotedMessage?: () => Promise<unknown> } {
  return Boolean(value && typeof value === 'object');
}

function snapshotFromGroupMetadata(
  chatId: string,
  metadata: unknown,
  source: Exclude<GroupMetadataSnapshot['source'], 'not-found'>
): GroupMetadataSnapshot | undefined {
  if (!isRecord(metadata)) {
    return undefined;
  }

  const displayName = groupDisplayNameFromCandidates(chatId, [
    metadata.subject,
    metadata.name,
    metadata.title
  ]);
  const linkedParent = normalizeSerializedWid(metadata.linkedParent) ??
    normalizeSerializedWid(metadata.parentGroup) ??
    normalizeSerializedWid(metadata.parentGroupId) ??
    normalizeSerializedWid(metadata.parent_group) ??
    normalizeSerializedWid(metadata.parentGroupJid) ??
    normalizeSerializedWid(metadata.parent_group_jid);
  const isCommunity = optionalBoolean(metadata.isCommunity) ?? optionalBoolean(metadata.isParentGroup);
  const isCommunityAnnounce = optionalBoolean(metadata.isCommunityAnnounce) ?? optionalBoolean(metadata.defaultSubgroup);
  const raw = toJsonValue(metadata);

  return {
    chatId,
    metadataKeys: Object.keys(metadata).sort(),
    source,
    ...(displayName !== undefined ? { displayName } : {}),
    ...(linkedParent !== undefined ? { linkedParent } : {}),
    ...(isCommunity !== undefined ? { isCommunity } : {}),
    ...(isCommunityAnnounce !== undefined ? { isCommunityAnnounce } : {}),
    ...(raw !== undefined ? { raw } : {})
  };
}

function needsGroupMetadataFallback(snapshot: GroupMetadataSnapshot): boolean {
  return snapshot.isCommunityAnnounce === true && !snapshot.linkedParent;
}

function mergeGroupMetadataSnapshots(chatId: string, snapshots: GroupMetadataSnapshot[]): GroupMetadataSnapshot {
  const primary = snapshots[0];
  if (!primary) {
    return { chatId, metadataKeys: [], source: 'not-found' };
  }

  const linkedParentSnapshot = snapshots.find((snapshot) => snapshot.linkedParent);
  const sourceSnapshot = linkedParentSnapshot ?? primary;
  const rawSnapshot = sourceSnapshot.raw !== undefined
    ? sourceSnapshot
    : snapshots.find((snapshot) => snapshot.raw !== undefined);
  const displayName = snapshots.find((snapshot) => snapshot.displayName)?.displayName;
  const linkedParent = linkedParentSnapshot?.linkedParent;
  const isCommunity = snapshots.find((snapshot) => snapshot.isCommunity !== undefined)?.isCommunity;
  const isCommunityAnnounce = snapshots.find((snapshot) => snapshot.isCommunityAnnounce !== undefined)?.isCommunityAnnounce;

  return {
    chatId,
    metadataKeys: unique(snapshots.flatMap((snapshot) => snapshot.metadataKeys)).sort(),
    source: sourceSnapshot.source,
    ...(displayName !== undefined ? { displayName } : {}),
    ...(linkedParent !== undefined ? { linkedParent } : {}),
    ...(isCommunity !== undefined ? { isCommunity } : {}),
    ...(isCommunityAnnounce !== undefined ? { isCommunityAnnounce } : {}),
    ...(rawSnapshot?.raw !== undefined ? { raw: rawSnapshot.raw } : {})
  };
}

function normalizeSerializedWid(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.length > 0 ? value : undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }

  const serialized = value._serialized;
  if (typeof serialized === 'string' && serialized.length > 0) {
    return serialized;
  }

  const nestedId = normalizeSerializedWid(value.id);
  if (nestedId) {
    return nestedId;
  }

  const user = value.user;
  const server = value.server;
  if (typeof user === 'string' && user.length > 0 && typeof server === 'string' && server.length > 0) {
    return `${user}@${server}`;
  }

  return undefined;
}

function normalizeParticipantChangeEvent(
  eventName: string,
  payload: unknown
): NormalizedParticipantChangeEvent | undefined {
  const record = isRecord(payload) ? payload : {};
  const chatId = firstString([
    record.chatId,
    nestedValue(record, ['id', 'remote']),
    nestedValue(record, ['id', '_serialized']),
    nestedValue(record, ['chat', 'id', '_serialized']),
    nestedValue(record, ['notification', 'chatId'])
  ]);
  const action = participantActionFromEvent(eventName, firstString([record.type, record.action]));
  const actorWid = firstString([record.actor, record.author, record.by]);
  const affectedWids = affectedParticipantWids(record, action);

  if (!chatId || affectedWids.length === 0) {
    return undefined;
  }

  const timestampSeconds = typeof record.timestamp === 'number' ? record.timestamp : Math.floor(Date.now() / 1000);
  return {
    id: firstString([nestedValue(record, ['id', '_serialized']), record.id]) ?? `${chatId}:${action}:${affectedWids.join(',')}:${timestampSeconds}`,
    chatId,
    affectedWids,
    action,
    timestamp: new Date(timestampSeconds * 1000),
    ...(actorWid ? { actorWid } : {}),
    raw: payload
  };
}

function affectedParticipantWids(
  record: Record<string, unknown>,
  action: NormalizedParticipantChangeEvent['action']
): string[] {
  const explicitTargets = unique([
    ...stringArray(record.recipientIds),
    ...stringArray(record.recipients),
    ...stringArray(record.participants),
    firstString([record.recipientId, record.participant, nestedValue(record, ['id', 'participant'])])
  ]);
  if (explicitTargets.length > 0) {
    return explicitTargets;
  }
  return action === 'membership_request'
    ? unique([firstString([record.author])])
    : [];
}

function participantActionFromEvent(
  eventName: string,
  type: string | undefined
): NormalizedParticipantChangeEvent['action'] {
  const normalizedType = type?.toLowerCase();
  if (normalizedType === 'add') {
    return 'add';
  }
  if (normalizedType === 'remove') {
    return 'remove';
  }
  if (normalizedType === 'promote') {
    return 'promote';
  }
  if (normalizedType === 'demote') {
    return 'demote';
  }
  if (normalizedType === 'approve' || normalizedType === 'approved') {
    return 'membership_approved';
  }
  if (normalizedType === 'reject' || normalizedType === 'rejected') {
    return 'membership_rejected';
  }
  if (normalizedType === 'membership_request') {
    return 'membership_request';
  }
  switch (eventName) {
    case 'group_join':
      return 'join';
    case 'group_leave':
      return 'leave';
    case 'group_admin_changed':
      return 'unknown';
    case 'group_membership_request':
      return 'membership_request';
    default:
      return 'unknown';
  }
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    const serialized = normalizeSerializedWid(item);
    return serialized ? [serialized] : [];
  });
}

function firstString(values: unknown[]): string | undefined {
  for (const value of values) {
    const serialized = normalizeSerializedWid(value);
    if (serialized) {
      return serialized;
    }
  }
  return undefined;
}

function nestedValue(value: Record<string, unknown>, path: string[]): unknown {
  let current: unknown = value;
  for (const segment of path) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function groupDisplayNameFromCandidates(chatId: string, values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== 'string') {
      continue;
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed === chatId || trimmed === 'Unnamed group') {
      continue;
    }
    return trimmed;
  }
  return undefined;
}

function toJsonValue(value: unknown, seen = new WeakSet<object>()): JsonValue | undefined {
  if (value === null) {
    return null;
  }

  if (typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }

  if (typeof value !== 'object') {
    return undefined;
  }

  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    const jsonArray = value.map((item) => toJsonValue(item, seen) ?? null);
    seen.delete(value);
    return jsonArray;
  }

  const jsonObject: { [key: string]: JsonValue } = {};
  for (const [key, child] of Object.entries(value)) {
    const jsonChild = toJsonValue(child, seen);
    if (jsonChild !== undefined) {
      jsonObject[key] = jsonChild;
    }
  }
  seen.delete(value);
  return jsonObject;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function booleanLike(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') {
    return value;
  }
  if (value === 1 || value === '1' || value === 'on' || value === 'true') {
    return true;
  }
  if (value === 0 || value === '0' || value === 'off' || value === 'false') {
    return false;
  }
  return undefined;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeCreatedGroupChatId(gid: unknown): string {
  if (!isRecord(gid)) {
    return '';
  }
  if (typeof gid._serialized === 'string') {
    return gid._serialized;
  }
  if (typeof gid.user === 'string' && typeof gid.server === 'string') {
    return `${gid.user}@${gid.server}`;
  }
  return '';
}

function normalizeCreateGroupParticipants(raw: unknown): Record<string, CreatedGroupParticipantResult> {
  if (!isRecord(raw)) {
    return {};
  }
  return Object.fromEntries(Object.entries(raw).map(([participantWid, value]) => {
    const row = isRecord(value) ? value : {};
    const participant: CreatedGroupParticipantResult = {
      isGroupCreator: Boolean(row.isGroupCreator),
      isInviteV4Sent: Boolean(row.isInviteV4Sent)
    };
    if (typeof row.statusCode === 'number' && Number.isFinite(row.statusCode)) {
      participant.statusCode = row.statusCode;
    }
    if (typeof row.message === 'string') {
      participant.message = row.message;
    }
    return [participantWid, participant];
  }));
}

function normalizeAddParticipantsWithHistoryResult(
  raw: unknown,
  requestedParticipantWids: string[]
): AddParticipantWithHistoryResult[] {
  if (typeof raw === 'string') {
    return requestedParticipantWids.map((participantWid) => ({
      participantWid,
      message: raw,
      isInviteV4Sent: false,
      historyRequested: false
    }));
  }
  if (!isRecord(raw)) {
    return requestedParticipantWids.map((participantWid) => ({
      participantWid,
      isInviteV4Sent: false,
      historyRequested: false
    }));
  }
  return requestedParticipantWids.map((participantWid) => {
    const row = isRecord(raw[participantWid]) ? raw[participantWid] : {};
    const code = typeof row.code === 'number'
      ? row.code
      : typeof row.statusCode === 'number'
        ? row.statusCode
        : undefined;
    return {
      participantWid,
      ...(code !== undefined ? { code } : {}),
      ...(typeof row.message === 'string' ? { message: row.message } : {}),
      isInviteV4Sent: Boolean(row.isInviteV4Sent),
      historyRequested: false
    };
  });
}

function webParticipantResultStatusCode(raw: unknown, participantWid: string): number | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const row = isRecord(raw[participantWid]) ? raw[participantWid] : raw;
  for (const candidate of [row.code, row.statusCode, row.status]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return Math.trunc(candidate);
    }
  }
  return undefined;
}

function webParticipantRateLimitError(
  method:
    | 'addParticipant'
    | 'removeParticipant'
    | 'promoteParticipant'
    | 'demoteParticipant'
    | 'approveMembershipRequest'
    | 'rejectMembershipRequest',
  cause: unknown
): TransportRateLimitError {
  return new TransportRateLimitError({
    providerId: 'web',
    method,
    source: 'provider',
    outcome: 'rejected',
    cause
  });
}

function webMembershipResultOutcome(
  raw: unknown,
  participantWid: string
): { errorCode?: number | undefined; message?: string | undefined } | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const matchingRow = raw.find((candidate) => {
    if (!isRecord(candidate)) {
      return false;
    }
    return candidate.requesterId === participantWid
      || (Array.isArray(candidate.requesterId) && candidate.requesterId.includes(participantWid));
  });
  const row = isRecord(matchingRow)
    ? matchingRow
    : raw.length === 1 && isRecord(raw[0])
      ? raw[0]
      : undefined;
  if (!row) {
    return undefined;
  }
  const errorCode = typeof row.error === 'number' && Number.isFinite(row.error)
    ? Math.trunc(row.error)
    : undefined;
  return {
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(typeof row.message === 'string' ? { message: row.message } : {})
  };
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function unique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

function isPrivateGroupCreateUnavailable(error: unknown): boolean {
  const message = errorMessage(error);
  return message.includes('WhatsApp page runtime is unavailable') ||
    message.includes('WhatsApp runtime module loader is unavailable') ||
    message.includes('WhatsApp group creation modules are unavailable') ||
    message.includes('Unknown private probe: group.create') ||
    message.includes('Missing module: WAWebGroupCreateJob') ||
    message.includes('Missing module: WAWebWidFactory') ||
    message.includes('Missing module: WAWebQueryExistsJob');
}

function clientSendMessageArgs(content: string, sendOptions: Record<string, unknown>): {
  content: unknown;
  options: Record<string, unknown>;
} {
  const options = compactRecord(sendOptions);
  const media = options.media;
  if (media) {
    delete options.media;
    return { content: media, options };
  }
  return { content, options };
}

function quoteSendOptions(input?: { quotePolicy?: QuotePolicy | undefined; quotedMessageId?: string | undefined } | undefined): Record<string, unknown> {
  const policy = input?.quotePolicy ?? quotePolicyFromQuotedMessageId(input?.quotedMessageId);
  const quotedMessageId = quotedMessageIdFromQuotePolicy(policy);
  if (!quotedMessageId) {
    return {};
  }
  return {
    quotedMessageId,
    ignoreQuoteErrors: policy?.mode === 'required' ? false : true
  };
}

function privatePageSendOptions(
  sendOptions: Record<string, unknown>,
  verifyOptions?: SendTextOptions | undefined
): Record<string, unknown> {
  const options = compactRecord(sendOptions);
  const mentions = options.mentions;
  delete options.mentions;
  return compactRecord({
    linkPreview: true,
    parseVCards: true,
    ignoreQuoteErrors: true,
    ...options,
    waitUntilMsgSent: true,
    ...(Array.isArray(mentions) ? { mentionedJidList: mentions } : {})
  });
}

function compactRecord(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

function privateDeliveryFailureMessage(
  operation: string,
  requestedChatId: string,
  attempts: OutboundSendAttempt[],
  lastError: unknown
): string {
  if (attempts.length === 0) {
    return errorMessage(lastError);
  }
  const details = attempts
    .map((attempt) => {
      const id = attempt.messageId ? ` message=${attempt.messageId}` : '';
      const remote = attempt.remoteChatId ? ` remote=${attempt.remoteChatId}` : '';
      const ack = attempt.ack !== undefined ? ` ack=${attempt.ack}` : '';
      const error = attempt.error ? ` error=${attempt.error}` : '';
      return `${attempt.addressMode}:${attempt.chatId}${id}${remote}${ack}${error}`;
    })
    .join('; ');
  return `${operation} failed for ${requestedChatId}; attempts: ${details}`;
}

function addressModeForWid(wid: string): OutboundAddressMode {
  if (isPhoneWid(wid)) {
    return 'pn';
  }
  if (isLidWid(wid)) {
    return 'lid';
  }
  return 'direct';
}

function isPrivateWid(wid: string): boolean {
  return isPhoneWid(wid) || isLidWid(wid);
}

function isPhoneWid(wid: string): boolean {
  return wid.endsWith('@c.us');
}

function isLidWid(wid: string): boolean {
  return wid.endsWith('@lid');
}

function outboundSendResultFromMessage(sent: any): OutboundSendResult {
  const messageId = rawMessageId(sent);
  const remoteChatId = widString(sent?.id?.remote) ?? remoteChatIdFromSerializedMessageId(messageId);
  const ack = normalizeAck(sent?.ack);
  return {
    ...(messageId ? { messageId } : {}),
    ...(remoteChatId ? { remoteChatId } : {}),
    ...(ack !== undefined ? { ack } : {})
  };
}

function rawMessageId(message: any): string | undefined {
  const remoteChatId = widString(message?.id?.remote) ??
    widString(message?.to) ??
    widString(message?.from) ??
    remoteChatIdFromSerializedMessageId(stringValue(message?.id?._serialized));
  return normalizeWhatsAppMessageId({
    id: message?.id,
    fromMe: typeof message?.id?.fromMe === 'boolean' ? message.id.fromMe : message?.fromMe,
    remoteChatId,
    participantWid: widString(message?.id?.participant) ?? widString(message?.author)
  });
}

function outboundAttemptFieldsFromResult(result: OutboundSendResult): Partial<OutboundSendAttempt> {
  return {
    ...(result.messageId ? { messageId: result.messageId } : {}),
    ...(result.remoteChatId ? { remoteChatId: result.remoteChatId } : {}),
    ...(result.ack !== undefined ? { ack: result.ack } : {})
  };
}

function remoteChatIdFromSerializedMessageId(messageId: string | undefined): string | undefined {
  if (!messageId) {
    return undefined;
  }
  const match = /^true_([^_]+)_[^_]+$/.exec(messageId) ?? /^false_([^_]+)_[^_]+$/.exec(messageId);
  return match?.[1];
}

function widString(value: unknown): string | undefined {
  const direct = stringValue(value);
  if (direct) {
    return direct;
  }
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  return stringValue(record._serialized) || stringValue(record.id) || undefined;
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanDisplayName(value: unknown): string | undefined {
  const clean = stringValue(value);
  return clean || undefined;
}

function timestampDate(value: unknown): Date | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return new Date(value * 1000);
}

function chatMessageFetchOptions(options: ChatMessageFetchOptions): { limit?: number; fromMe?: boolean } {
  return {
    ...(options.limit !== undefined ? { limit: Math.max(0, Math.floor(options.limit)) } : {}),
    ...(options.fromMe !== undefined ? { fromMe: options.fromMe } : {})
  };
}

function sanitizeWhatsAppFailureDetail(value: string): string {
  const sanitized = value.trim()
    .replace(/\b[\w.+-]+@(?:c\.us|g\.us|lid)\b/gi, '[wid]')
    .replace(/\b\d{6,}\b/g, '[id]');
  return sanitized || 'unknown error';
}

function normalizeAck(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function maxAck(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) {
    return right;
  }
  if (right === undefined) {
    return left;
  }
  return Math.max(left, right);
}

function normalizeMessageCacheLimit(value: number | undefined): number {
  const requested = value ?? DEFAULT_MESSAGE_CACHE_LIMIT;
  if (!Number.isFinite(requested) || requested < 0) {
    return DEFAULT_MESSAGE_CACHE_LIMIT;
  }
  return Math.floor(requested);
}

function webFeatureStartTimeoutMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 10_000 || value > 600_000) {
    return DEFAULT_WEB_FEATURE_START_TIMEOUT_MS;
  }
  return value;
}

function withWebFeatureStartTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new WebFeatureStartTimeoutError(timeoutMs));
    }, timeoutMs);
    if (typeof timeout === 'object' && typeof timeout.unref === 'function') {
      timeout.unref();
    }
    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeout);
        reject(error);
      }
    );
  });
}

function normalizeHistoryPreparationWaitMs(value: number | undefined): number {
  const requested = value ?? DEFAULT_HISTORY_PREPARATION_WAIT_MS;
  if (!Number.isFinite(requested) || requested < 0) {
    return DEFAULT_HISTORY_PREPARATION_WAIT_MS;
  }
  return Math.min(MAX_HISTORY_PREPARATION_WAIT_MS, Math.floor(requested));
}

function normalizeDeliveryAckTimeoutMs(value: number | undefined): number {
  const requested = value ?? DEFAULT_DELIVERY_ACK_TIMEOUT_MS;
  if (!Number.isFinite(requested) || requested <= 0) {
    return DEFAULT_DELIVERY_ACK_TIMEOUT_MS;
  }
  return Math.floor(requested);
}

function pairingCodeCooldownMs(value: number | undefined): number {
  const requested = Number(value ?? 180000);
  return Math.max(Number.isFinite(requested) ? Math.floor(requested) : 180000, 180000);
}

function isTransientPageContextError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return message.includes('execution context was destroyed') ||
    message.includes('cannot find context with specified id') ||
    message.includes('attempted to use detached frame');
}

function isPairingCodeRateLimitError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return message.includes('rate-overlimit') || message.includes('(429)');
}

function transportQrCode(value: string): TransportQrCode {
  return {
    value,
    receivedAt: new Date().toISOString(),
    matrix: qrCodeMatrix(value)
  };
}

function describeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack
    };
  }
  return { message: String(error) };
}

/**
 * A handler failure for the log: its name, a message with identifiers scrubbed, and for a local Error its stack
 * frames (without the message line). Never throws: a failure that cannot be described logs as unknown.
 */
function describeHandlerFailure(error: unknown): { errorName: string; detail: string; stack?: string } {
  try {
    const record = (typeof error === 'object' && error !== null ? error : {}) as { name?: unknown; message?: unknown };
    const errorName = typeof record.name === 'string' ? record.name : error === null ? 'null' : typeof error;
    let message: string;
    if (typeof record.message === 'string') {
      message = record.message;
    } else {
      try {
        message = typeof error === 'object' && error !== null ? JSON.stringify(error) ?? 'object' : String(error);
      } catch {
        message = 'unserializable object';
      }
    }
    const frames = error instanceof Error && typeof error.stack === 'string'
      ? error.stack.split('\n').slice(1, 8).map((line) => sanitizeWhatsAppFailureDetail(line)).join('\n')
      : '';
    return { errorName, detail: sanitizeWhatsAppFailureDetail(message).slice(0, 300), ...(frames ? { stack: frames } : {}) };
  } catch {
    return { errorName: 'unknown', detail: '' };
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function classifyWebDeliveryError(error: unknown): TransportDeliveryError {
  if (error instanceof TransportDeliveryError) {
    return error;
  }
  const message = errorMessage(error);
  if (/^WhatsApp send result\s+\S+/i.test(message)) {
    return webDeliveryRejectedError(message, error);
  }
  return new TransportDeliveryError(message, 'unknown', 'delivery_unknown', { cause: error });
}

function webDeliveryFailure(message: string, error: TransportDeliveryError): TransportDeliveryError {
  return new TransportDeliveryError(message, error.certainty, error.code, { cause: error });
}

function webDeliveryRejectedError(message: string, cause?: unknown): TransportDeliveryError {
  return new TransportDeliveryError(message, 'not_sent', 'delivery_rejected', { cause });
}

function webRemoteVerificationError(message: string): TransportDeliveryError {
  return new TransportDeliveryError(message, 'unknown', 'remote_verification_failed');
}

function assertGroupJid(value: string, fieldName: string): void {
  if (!value.endsWith('@g.us')) {
    throw new Error(`${fieldName} must be a WhatsApp group JID ending in @g.us.`);
  }
}

function webTemplateMentionOptions(options?: SendTextOptions): Pick<import('whatsapp-web.js').MessageSendOptions, 'mentions' | 'groupMentions'> {
  // This provider does not expose native all-members metadata. Never silently drop it.
  if (options?.mentionAll) throw new Error('Native all-members mentions require the whatsmeow transport.');
  return {
    ...(options?.mentionedWids?.length ? { mentions: options.mentionedWids } : {}),
    ...(options?.groupMentions?.length ? { groupMentions: options.groupMentions.map(group => ({ id: group.groupJid, subject: group.groupSubject })) } : {})
  };
}

/** Guests and the reminder reach WhatsApp Web through patch 007; the stock library drops them. */
function webEventExtras(event: { extraGuestsAllowed?: boolean | undefined; reminderOffsetSeconds?: number | undefined }) {
  return {
    ...(event.extraGuestsAllowed !== undefined ? { extraGuestsAllowed: event.extraGuestsAllowed } : {}),
    ...(event.reminderOffsetSeconds !== undefined ? { reminderOffsetSeconds: event.reminderOffsetSeconds } : {})
  };
}
