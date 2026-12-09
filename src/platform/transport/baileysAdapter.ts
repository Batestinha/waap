import { splitTemplateTransportText } from '../templates/resolvedMessage';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pino from 'pino';
import type {
  AnyMessageContent,
  BaileysEventMap,
  BinaryNode,
  ConnectionState,
  GroupMetadata,
  WASocket,
  WAMessage,
  WAMessageKey,
  WAVersion,
  proto
} from '@whiskeysockets/baileys';
import type { AppConfig } from '../config/runtimeConfig';
import type { IdentityAddressService } from '../identity/identityAddressService';
import {
  groupParticipantIdentityEvidenceSchema,
  type GroupParticipantIdentityEvidence
} from '../identity/groupParticipantIdentityEvidence';
import { logger } from '../logging/logger';
import { normalizePairingPhoneNumber } from './clientFactory';
import { extractMessageLinks, inferChatContext } from './whatsappWebNormalizer';
import { serializeWhatsAppMessageKey } from './messageIds';
import { acceptedPairingCode } from './pairingCode';
import { downloadProfilePictureUrl } from './profilePicture';
import { qrCodeMatrix } from './qrCodeMatrix';
import { preparePollContent } from './pollContract';
import { assertStickerSendable, whatsappOutboundMimeType } from './mediaMimeType';
import {
  TransportCommunityLinkError,
  TransportCommunityLinkPreconditionError,
  TransportCommunitySubgroupPreCreateError,
  TransportCommunitySubgroupCandidateCreationError,
  TransportProviderUnavailableError,
  TransportRateLimitError,
  findTransportRateLimitError,
  normalizeStructuredTransportRateLimitError,
  type TransportCommunityLinkMutationDisposition,
  type TransportCommunityLinkVerificationEvidence,
  type TransportRateLimitOutcome
} from './transportErrors';
import {
  loadTransportFileBuffer,
  OUTBOUND_DOCUMENT_MAX_BYTES
} from './transportFileLoader';
import type {
  AddParticipantsWithHistoryOptions,
  AddParticipantsWithHistoryResult,
  AddParticipantWithHistoryResult,
  AddParticipantResult,
  RequiredGroupCreatorAddResult,
  RequiredGroupCreatorAddClaim,
  ChatMessageFetchOptions,
  ChatHistoryPreparationOptions,
  ChatHistoryPreparationResult,
  CommunityGroupSuggestion,
  CommunityGroupSuggestionRejectionResult,
  CommunityLinkedGroup,
  CommunityPendingInviteV4ClearResult,
  CommunitySubgroupLinkOptions,
  CommunitySuggestionOperation,
  CommunitySubgroupLinkRearmResult,
  CreateCommunityOptions,
  CreatedCommunity,
  CreatedCommunitySubgroupCandidate,
  CreatedGroup,
  DownloadedMedia,
  GroupCapabilities,
  GroupMetadataSnapshot,
  GroupParticipant,
  GroupSettingsPatch,
  GroupSettingsReconciliationResult,
  KnownContact,
  KnownGroup,
  NormalizedMessage,
  NormalizedParticipantChangeEvent,
  OutboundSendResult,
  PendingInviteV4ProviderEvidence,
  PollVoteEvent,
  PollVoteReadback,
  PollVoteReadbackOptions,
  PollVoteSelection,
  ScheduledEventInput,
  SendDocumentOptions,
  SendMediaOptions,
  SendPollConfig,
  SendTextOptions,
  TransportAdapter,
  TransportEventHandlers,
  TransportFile,
  TransportPairingCode,
  TransportStatusSnapshot,
  WhatsAppUserProfileNames
} from './transportTypes';
import { quotedMessageIdFromQuotePolicy } from './transportTypes';
import {
  assertCommunityLinkReadiness,
  assertCommunitySubgroupCandidateParentReadiness,
  clearPendingInviteV4ForParticipants,
  clearPendingInviteV4ForTargets,
  findParticipantByIdentityEvidence,
  fetchCommunityLinkedGroupJids,
  isCommunityLinkPreconditionError,
  isCommunityMutationRowError,
  isPendingInviteV4ClearRowError,
  mutateCommunityGroup,
  probeCommunityLinkReadiness,
  resolveConnectedParticipantEvidence,
  type CommunityMutationOperation,
  type CommunityLinkReady
} from './protocol/communityLinks';
import {
  listCommunityGroupSuggestions,
  rejectCommunityGroupSuggestion,
  mutateCommunitySuggestion
} from './protocol/communitySuggestions';
import {
  CommunityCandidateCreatedResponseError,
  buildCommunityCandidateCreateIq,
  parseCommunityCandidateCreateResponse,
  type CommunityCandidateCreateResult,
  type CommunityCandidateCreatedEnvelope
} from './protocol/communityCandidateCreate';
import { readBaileysTrustedContactPrivacyToken } from './baileysTrustedContactToken';
import { baileysProtocolSocket, rawBaileysSocket } from './baileysProtocolSocket';
import { CommunityOperations } from './protocol/communityOperations';
import { COMMUNITY_MUTATION_LEDGER_FILENAME, fileCommunityMutationLedgerStore } from './protocol/communityLedgerStores';
import type { GroupHistoryReaders, ReadLinkedGroupHistory } from './baileysGroupHistorySource';
import { sendBaileysGroupHistory } from './baileysGroupHistorySender';
import { canSendAddedGroupHistory } from './baileysGroupHistory';
import { observeTransportRateLimit } from './transportRateLimitObservation';
import {
  groupHistoryMessageCount, skippedGroupHistoryBundle, type PrepareAddedGroupHistory, type ReadArchivedGroupHistory,
  type SendGroupHistoryBundleOptions, type SendGroupHistoryBundleResult
} from './groupHistoryBundle';
import { NativeGroupMutationPacer } from './nativeGroupMutationPacer';
import { observeCreatedGroupParticipantRateLimit } from './transportRateLimitObservation';

type BaileysModule = typeof import('@whiskeysockets/baileys');
/** One participant row of a Baileys group participant update; `content` is the server's participant node. */
type BaileysParticipantMutationRow = { status?: string | number | undefined; content?: BinaryNode | undefined };
type BaileysSocketConfig = Parameters<BaileysModule['makeWASocket']>[0];
type BaileysPasskeyAssertionSigner = NonNullable<BaileysSocketConfig['signPasskeyAssertion']>;
type BaileysPairingUpdate = BaileysEventMap['pairing.update'];

interface BaileysAdapterOptions {
  readLinkedGroupHistory?: ReadLinkedGroupHistory;
  /** The chat archive, for native history shares after this session or the linked one restarted. */
  readArchivedGroupHistory?: ReadArchivedGroupHistory | undefined;
  authPath?: string | undefined;
  importBaileys?: (() => Promise<BaileysModule>) | undefined;
  signPasskeyAssertion?: BaileysPasskeyAssertionSigner | undefined;
  identityAddresses?: Pick<
    IdentityAddressService,
    | 'resolveStableIdentity'
    | 'resolveGroupParticipantEvidenceByIdentityId'
    | 'correlateGroupParticipantEvidence'
  > | undefined;
  nativeGroupMutationPacer?: NativeGroupMutationPacer | undefined;
}

const nativeImport = new Function('specifier', 'return import(specifier)') as <T>(specifier: string) => Promise<T>;
const pollOptionNumberPattern = /^\s*(\d+)[).:-]\s+/;
const BAILEYS_PAIRING_QR_WAIT_TIMEOUT_MS = 30_000;
const BAILEYS_PAIRING_QUERY_TIMEOUT_MS = 30_000;
const BAILEYS_READY_WAIT_TIMEOUT_MS = 20_000;
const BAILEYS_CONNECT_WATCHDOG_TIMEOUT_MS = 10_000;
const BAILEYS_VERSION_FETCH_TIMEOUT_MS = 5_000;
const BAILEYS_RECONNECT_BASE_DELAY_MS = 250;
const BAILEYS_RECONNECT_MAX_DELAY_MS = 10_000;
const BAILEYS_COMMUNITY_MUTATION_LEDGER_FILENAME = 'community-mutation-ledger.json';
const BAILEYS_COMMUNITY_MUTATION_MAX_EPOCHS = 1;
const BAILEYS_COMMUNITY_VERIFY_ONLY_MAX_OBSERVATIONS = 3;
const BAILEYS_COMMUNITY_STABLE_NEGATIVE_OBSERVATIONS = 2;
const BAILEYS_BROWSER_NAME = 'Chrome';
const BAILEYS_RECONNECTABLE_DISCONNECT_STATUS_CODES = new Set([
  405, // connectionFailure / client outdated
  408, // connectionLost / timedOut
  428, // connectionClosed
  503, // unavailableService
  515 // restartRequired
]);
const BAILEYS_RESTART_REQUIRED_STATUS_CODE = 515;
const BAILEYS_TERMINAL_DISCONNECT_STATUS_CODES = new Set([
  401, // loggedOut
  403, // forbidden
  411, // multideviceMismatch
  440, // connectionReplaced
  500 // badSession
]);

let loadedBaileys: Promise<BaileysModule> | undefined;
const loadedPasskeySigners = new Map<string, Promise<BaileysPasskeyAssertionSigner>>();

interface PairingQrWaiter {
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface ReadySocketWaiter {
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

type BaileysReconnectTrigger = 'disconnect' | 'connect_timeout';

interface BaileysReconnectRequest {
  generation: number;
  socket: WASocket;
  error: unknown;
  trigger: BaileysReconnectTrigger;
}

interface BaileysReconnectOperation {
  generation: number;
  sourceSocket: WASocket;
  promise: Promise<void>;
}

interface BaileysConnectionWatchdog {
  generation: number;
  socket: WASocket;
  timer: ReturnType<typeof setTimeout>;
}

type BaileysCommunityMutationLedgerState =
  | 'pending'
  | 'verify_only'
  | 'mutation_allowed'
  | 'operator_required';
type BaileysCommunityMutationOutcome =
  | 'not_attempted'
  | 'pending'
  | 'acknowledged'
  | 'rejected'
  | 'rate_overlimit'
  | 'outcome_unknown';
type BaileysCommunityLinkObservationState =
  | 'linked'
  | 'unlinked'
  | 'conflict'
  | 'unreadable';

interface BaileysCommunityMutationLedgerEntry {
  operation: CommunityMutationOperation;
  childGroupJid: string;
  parentCommunityJid: string;
  state: BaileysCommunityMutationLedgerState;
  mutationEpoch: number;
  observationCount: number;
  negativeObservationCount: number;
  lastMutationOutcome: BaileysCommunityMutationOutcome;
  /** Atomic subgroup origin: this relationship is permanently readback-only until an explicit unlink. */
  readbackOnly?: true | undefined;
  hidden?: true | undefined;
  recordedAt: string;
}

interface BaileysCommunityLinkObservation {
  state: BaileysCommunityLinkObservationState;
  evidence: TransportCommunityLinkVerificationEvidence;
}

interface BaileysCommunityMutationLedgerFile {
  version: 1;
  entries: BaileysCommunityMutationLedgerEntry[];
}

export class BaileysAdapter implements TransportAdapter {
  private readonly authPath: string;
  private readonly importBaileys: () => Promise<BaileysModule>;
  private readonly configuredPasskeySigner: BaileysPasskeyAssertionSigner | undefined;
  private readonly identityAddresses:
    | Pick<
        IdentityAddressService,
        | 'resolveStableIdentity'
        | 'resolveGroupParticipantEvidenceByIdentityId'
        | 'correlateGroupParticipantEvidence'
      >
    | undefined;
  private readonly nativeGroupMutations: NativeGroupMutationPacer;
  private socket: WASocket | undefined;
  private saveCreds: (() => Promise<void>) | undefined;
  private handlers: TransportEventHandlers = {};
  private ready = false;
  private connected = false;
  private currentWid: string | undefined;
  private lastStatusMessage: string | undefined;
  private passkeyPairingMessage: string | undefined;
  private running = false;
  private lifecycleGeneration = 0;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectInFlight: BaileysReconnectOperation | undefined;
  private pendingReconnect: BaileysReconnectRequest | undefined;
  private connectionWatchdog: BaileysConnectionWatchdog | undefined;
  private terminalDisconnectError: Error | undefined;
  private readonly socketRetirements = new WeakMap<WASocket, Promise<void>>();
  private pairingQrReady = false;
  private readonly pairingQrWaiters = new Set<PairingQrWaiter>();
  private readonly readySocketWaiters = new Set<ReadySocketWaiter>();
  private readonly contacts = new Map<string, KnownContact>();
  private readonly groups = new Map<string, GroupMetadata>();
  private readonly messages = new Map<string, WAMessage>();
  private readonly groupHistoryReaders: GroupHistoryReaders;
  private readonly chatMessages = new Map<string, WAMessage[]>();
  private readonly community: CommunityOperations;

  constructor(
    private readonly config: AppConfig,
    options: BaileysAdapterOptions = {}
  ) {
    this.authPath = options.authPath ?? config.WA_BAILEYS_AUTH_PATH ?? '';
    this.importBaileys = options.importBaileys ?? loadBaileys;
    this.groupHistoryReaders = { readLinked: options.readLinkedGroupHistory, readArchived: options.readArchivedGroupHistory };
    this.configuredPasskeySigner = options.signPasskeyAssertion;
    this.identityAddresses = options.identityAddresses;
    this.nativeGroupMutations = options.nativeGroupMutationPacer ?? new NativeGroupMutationPacer();
    this.community = new CommunityOperations({
      providerId: 'baileys',
      lifecycleGeneration: () => this.lifecycleGeneration,
      isRunning: () => this.running,
      requireReadySocket: async () => baileysProtocolSocket(await this.requireReadySocket()),
      isCurrentSocket: (socket) => this.ready && this.socket !== undefined && rawBaileysSocket(socket) === this.socket,
      identityAuthority: () => this.requireParticipantIdentityAuthority(),
      rememberGroups: (groups) => this.rememberGroups(groups as unknown as readonly Partial<GroupMetadata>[]),
      runNativeGroupMutation: (operation) => this.nativeGroupMutations.run(operation),
      readTrustedContactPrivacyToken: async (socket, evidence) => {
        const raw = rawBaileysSocket(socket);
        if (!raw) {
          throw new Error('The community operation socket is not a Baileys session.');
        }
        return readBaileysTrustedContactPrivacyToken(raw, evidence);
      },
      ledgerStore: fileCommunityMutationLedgerStore(() => join(this.authPath, COMMUNITY_MUTATION_LEDGER_FILENAME))
    });
  }

  async start(handlers: TransportEventHandlers): Promise<void> {
    if (!this.authPath) {
      throw new TransportProviderUnavailableError('baileys', 'WA_BAILEYS_AUTH_PATH is not configured.');
    }
    if (this.running || this.socket || this.reconnectTimer || this.reconnectInFlight) {
      await this.stop();
    }
    this.handlers = handlers;
    this.running = true;
    const generation = ++this.lifecycleGeneration;
    this.clearReconnectTimer();
    this.clearConnectionWatchdog();
    this.pendingReconnect = undefined;
    this.reconnectAttempts = 0;
    this.terminalDisconnectError = undefined;
    this.lastStatusMessage = undefined;
    try {
      await this.startSocket(generation);
    } catch (error) {
      if (this.lifecycleGeneration === generation) {
        this.running = false;
      }
      throw error;
    }
  }

  private async startSocket(generation: number): Promise<void> {
    await mkdir(this.authPath, { recursive: true });
    const baileys = await this.importBaileys();
    const { state, saveCreds } = await baileys.useMultiFileAuthState(this.authPath);
    const webVersion = await latestBaileysWebVersion(baileys);
    const browser = baileys.Browsers.ubuntu(BAILEYS_BROWSER_NAME);
    const signPasskeyAssertion = this.configuredPasskeySigner
      ?? await loadConfiguredBaileysPasskeySigner(this.config.WA_BAILEYS_PASSKEY_SIGNER_MODULE);
    if (
      !this.running ||
      generation !== this.lifecycleGeneration ||
      this.terminalDisconnectError
    ) {
      return;
    }
    this.pairingQrReady = false;
    this.saveCreds = saveCreds;
    const socket = baileys.makeWASocket({
      auth: state,
      ...(webVersion ? { version: webVersion } : {}),
      logger: pino({ level: 'silent' }),
      browser,
      experimentalPasskeyPairing: true,
      ...(signPasskeyAssertion ? { signPasskeyAssertion } : {}),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false
    });
    const previousSocket = this.socket;
    this.clearConnectionWatchdog(previousSocket);
    this.socket = socket;
    try {
      socket.ev.on('creds.update', () => {
        if (socket === this.socket) {
          void saveCreds().catch((error) => logger.warn({ error }, 'Unable to persist Baileys credentials'));
        }
      });
      socket.ev.on('connection.update', (update) => {
        void this.handleConnectionUpdate(socket, update).catch((error) => logger.warn({ error }, 'Baileys connection update failed'));
      });
      socket.ev.on('pairing.update', (update) => {
        if (socket === this.socket) {
          void this.handlePairingUpdate(update).catch((error) => logger.warn({ error }, 'Baileys pairing update failed'));
        }
      });
      socket.ev.on('messages.upsert', (event) => {
        if (socket === this.socket) {
          void this.handleMessagesUpsert(event).catch((error) => logger.warn({ error }, 'Baileys message event handling failed'));
        }
      });
      socket.ev.on('messages.update', (updates) => {
        if (socket === this.socket) {
          void this.handleMessageUpdates(updates).catch((error) => logger.warn({ error }, 'Baileys message update handling failed'));
        }
      });
      socket.ev.on('messaging-history.set', (event) => {
        if (socket === this.socket) {
          this.rememberContacts(event.contacts);
          this.rememberMessages(event.messages);
        }
      });
      socket.ev.on('contacts.upsert', (contacts) => {
        if (socket === this.socket) this.rememberContacts(contacts);
      });
      socket.ev.on('contacts.update', (contacts) => {
        if (socket === this.socket) this.rememberContacts(contacts);
      });
      socket.ev.on('groups.upsert', (groups) => {
        if (socket === this.socket) this.rememberGroups(groups);
      });
      socket.ev.on('groups.update', (groups) => {
        if (socket === this.socket) this.rememberGroups(groups);
      });
      socket.ev.on('group-participants.update', (event) => {
        if (socket === this.socket) {
          void this.handlers.onParticipantChange?.(normalizeParticipantChange(event));
        }
      });
    } catch (error) {
      if (this.socket === socket) {
        this.socket = previousSocket;
      }
      this.clearConnectionWatchdog(socket);
      if (this.pendingReconnect?.socket === socket) {
        this.pendingReconnect = undefined;
      }
      this.clearReconnectTimer();
      this.ready = false;
      this.connected = false;
      await socket.end(undefined).catch(() => undefined);
      throw error;
    }
    if (
      this.socket === socket &&
      socket.authState.creds.registered === true &&
      !this.ready &&
      !this.terminalDisconnectError &&
      !this.recoveryScheduledFor(socket)
    ) {
      this.startConnectionWatchdog(socket, generation);
    }
    if (previousSocket && previousSocket !== socket) {
      await this.retireSocket(previousSocket).catch((error) => {
        logger.debug({ error }, 'Unable to close superseded Baileys socket');
      });
    }
  }

  async stop(): Promise<void> {
    await this.shutdownSocketLifecycle();
  }

  private async shutdownSocketLifecycle(logoutReason?: string): Promise<void> {
    const reconnect = this.reconnectInFlight;
    const communityMutations = this.community.pendingMutations();
    this.running = false;
    this.lifecycleGeneration += 1;
    this.clearReconnectTimer();
    this.clearConnectionWatchdog();
    this.pendingReconnect = undefined;
    this.reconnectAttempts = 0;
    this.terminalDisconnectError = undefined;
    const socket = this.socket;
    this.socket = undefined;
    this.ready = false;
    this.connected = false;
    this.pairingQrReady = false;
    this.passkeyPairingMessage = undefined;
    this.saveCreds = undefined;
    this.rejectPairingQrWaiters(new Error('Baileys connection closed before a login QR was received.'));
    this.rejectReadySocketWaiters(new Error('Baileys connection closed before it became ready.'));
    try {
      // The generation is invalidated and the socket detached before draining.
      // Queued operations therefore cannot reacquire this or a replacement
      // socket across an auth reset, while an in-flight operation observes the
      // generation fence before another ledger/IQ phase.
      await communityMutations;
      if (socket) {
        try {
          if (logoutReason) {
            await socket.logout(logoutReason);
          }
        } finally {
          await this.retireSocket(socket);
        }
      }
    } finally {
      if (reconnect) {
        await reconnect.promise.catch(() => undefined);
        if (this.reconnectInFlight === reconnect) {
          this.reconnectInFlight = undefined;
        }
      }
    }
  }

  async getTransportStatus(): Promise<TransportStatusSnapshot> {
    const message = this.ready
      ? undefined
      : this.passkeyPairingMessage ?? this.lastStatusMessage ?? (this.socket ? 'Baileys is not linked yet.' : 'Baileys feature provider has not started.');
    return {
      mode: 'hybrid',
      fallbackActive: false,
      components: [
        {
          providerId: 'baileys',
          role: 'feature',
          ready: this.ready,
          connected: this.connected,
          state: this.ready
            ? 'ready'
            : this.terminalDisconnectError
              ? 'unavailable'
              : this.socket
                ? 'starting'
                : 'disconnected',
          ...(this.currentWid ? { userWid: this.currentWid } : {}),
          ...(message ? { message } : {})
        }
      ]
    };
  }

  async requestPairingCode(phoneNumber?: string, showNotification?: boolean): Promise<TransportPairingCode> {
    const normalizedPhoneNumber = normalizePairingPhoneNumber(phoneNumber || this.config.WA_PAIRING_PHONE_NUMBER);
    if (!normalizedPhoneNumber) {
      throw new Error('A pairing number is required before requesting a Baileys pairing code.');
    }
    this.passkeyPairingMessage = undefined;
    let socket = await this.requirePairingSocket({ clearRegisteredAuth: !this.ready });
    let code: TransportPairingCode;
    const shouldShowNotification = showNotification ?? this.config.WA_PAIRING_CODE_SHOW_NOTIFICATION ?? true;
    try {
      code = await this.requestPairingCodeOnSocket(socket, normalizedPhoneNumber, shouldShowNotification);
    } catch (error) {
      if (!isConnectionClosedError(error)) {
        throw error;
      }
      await this.restartSocketForPairing({ clearRegisteredAuth: true });
      socket = this.requireSocket();
      try {
        code = await this.requestPairingCodeOnSocket(socket, normalizedPhoneNumber, shouldShowNotification);
      } catch (retryError) {
        if (!isConnectionClosedError(retryError)) {
          throw retryError;
        }
        await this.stop();
        await this.resetAuthForPairing(true);
        throw new Error('Baileys connection closed before WhatsApp accepted the pairing code. Try requesting a new code.');
      }
    }
    await this.handlers.onPairingCode?.(code.code, 'baileys');
    return code;
  }

  async prepareLink(): Promise<void> {
    if (!this.authPath) {
      throw new TransportProviderUnavailableError('baileys', 'WA_BAILEYS_AUTH_PATH is not configured.');
    }
    if (this.running || this.socket) {
      await this.stop();
    }
    await this.resetAuthForPairing(true);
  }

  async unpair(): Promise<void> {
    this.requireSocket();
    try {
      await this.shutdownSocketLifecycle('operator requested Baileys unlink');
    } finally {
      await this.resetAuthForPairing(true);
    }
    this.currentWid = undefined;
  }

  async sendText(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult> {
    let result: OutboundSendResult = {};
    for (const chunk of splitTemplateTransportText(text, options)) {
      result = await this.sendMessage(chatId, {
        text: chunk.text,
        ...(chunk.options?.mentionedWids?.length ? { mentions: chunk.options.mentionedWids.map(requireBaileysJid) } : {})
      }, chunk.options);
    }
    return result;
  }

  sendPoll(chatId: string, question: string, options: string[], config?: SendPollConfig): Promise<OutboundSendResult> {
    const content = preparePollContent(question, options);
    return this.sendMessage(config?.requiredRemoteChatId ?? chatId, {
      poll: {
        name: content.question,
        values: content.options,
        selectableCount: config?.allowMultipleAnswers ? content.options.length : 1,
        ...(config?.messageSecret ? { messageSecret: config.messageSecret } : {})
      }
    });
  }

  async getPollVotes(
    pollWaMsgId: string,
    options?: PollVoteReadbackOptions
  ): Promise<PollVoteReadback> {
    return {
      pollWaMsgId,
      coverage: 'incomplete',
      source: 'baileys',
      votes: [],
      reason: options?.asOf
        ? 'historical_poll_readback_unsupported'
        : 'public_poll_readback_unsupported'
    };
  }

  async prepareChatHistoryForArchive(chatId: string, _options?: ChatHistoryPreparationOptions): Promise<ChatHistoryPreparationResult> {
    return { chatId };
  }

  async getChatMessages(chatId: string, options: ChatMessageFetchOptions = {}): Promise<NormalizedMessage[]> {
    let rows = [...(this.chatMessages.get(platformWid(chatId)) ?? [])];
    if (options.fromMe !== undefined) {
      rows = rows.filter((message) => Boolean(message.key.fromMe) === options.fromMe);
    }
    rows.sort((left, right) => messageTimestampMs(left) - messageTimestampMs(right));
    if (options.limit !== undefined) {
      rows = rows.slice(Math.max(0, rows.length - Math.max(0, Math.floor(options.limit))));
    }
    return rows.map((message) => normalizeBaileysMessage(message, this.currentWid));
  }

  async sendMedia(chatId: string, file: TransportFile, options?: SendMediaOptions): Promise<OutboundSendResult> {
    assertStickerSendable(file, options);
    const mimeType = whatsappOutboundMimeType(file.mimeType);
    const isNativeMedia = mimeType.startsWith('image/')
      || mimeType.startsWith('video/')
      || mimeType.startsWith('audio/');
    const buffer = await loadTransportFileBuffer(file, {
      operation: isNativeMedia ? 'sendMedia' : 'sendDocument',
      ...(!isNativeMedia ? { maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES } : {})
    });
    const base = {
      mimetype: mimeType,
      ...(options?.caption ? { caption: options.caption } : {})
    };
    if (options?.sticker) {
      return this.sendMessage(chatId, { sticker: buffer }, options);
    }
    if (mimeType.startsWith('image/')) {
      return this.sendMessage(chatId, { image: buffer, ...base }, options);
    }
    if (mimeType.startsWith('video/')) {
      return this.sendMessage(chatId, { video: buffer, ...base }, options);
    }
    if (mimeType.startsWith('audio/')) {
      return this.sendMessage(chatId, { audio: buffer, mimetype: mimeType }, options);
    }
    return this.sendDocument(chatId, { ...file, buffer }, options);
  }

  async sendDocument(chatId: string, file: TransportFile, options?: SendDocumentOptions): Promise<OutboundSendResult> {
    return this.sendMessage(chatId, {
      document: await loadTransportFileBuffer(file, {
        operation: 'sendDocument',
        maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES
      }),
      mimetype: whatsappOutboundMimeType(file.mimeType),
      fileName: file.filename,
      ...(options?.caption ? { caption: options.caption } : {})
    }, options);
  }

  async downloadMedia(messageId: string): Promise<DownloadedMedia | null> {
    const socket = await this.requireReadySocket();
    const message = this.messages.get(messageId);
    const media = mediaContent(message?.message ?? undefined);
    if (!media) {
      return null;
    }
    const baileys = await this.importBaileys();
    const stream = await baileys.downloadContentFromMessage(media.content as never, media.kind);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    void socket;
    return {
      ...(media.filename ? { filename: media.filename } : {}),
      mimeType: media.mimeType,
      buffer: Buffer.concat(chunks)
    };
  }

  async downloadProfilePicture(wid: string): Promise<DownloadedMedia | null> {
    const socket = await this.requireReadySocket();
    return downloadProfilePictureUrl(
      await socket.profilePictureUrl(requireBaileysJid(wid), 'preview').catch(() => undefined)
    );
  }

  async deleteMessage(messageId: string): Promise<import('./transportTypes').MessageDeletionResult> {
    const key = messageKeyFromSerializedId(messageId);
    await this.sendMessage(key.remoteJid ?? '', { delete: key });
    return { status: 'submitted', provider: 'baileys' };
  }

  pinMessage(_messageId: string, _durationSeconds: number): Promise<void> {
    return Promise.reject(new Error('pinMessage is owned by whatsmeow.'));
  }

  unpinMessage(_messageId: string): Promise<void> {
    return Promise.reject(new Error('unpinMessage is owned by whatsmeow.'));
  }

  async getCurrentBotWid(): Promise<string> {
    await this.requireReadySocket();
    if (!this.currentWid) {
      throw new Error('Baileys is linked but did not report a WhatsApp WID.');
    }
    return this.currentWid;
  }

  async setAccountDisplayName(displayName: string): Promise<void> {
    const normalizedDisplayName = displayName.trim();
    if (!normalizedDisplayName) {
      throw new Error('displayName is required');
    }
    const socket = await this.requireReadySocket();
    const updateProfileName = (socket as unknown as { updateProfileName?: (name: string) => Promise<void> }).updateProfileName;
    if (typeof updateProfileName !== 'function') {
      throw new Error('Baileys socket does not expose updateProfileName.');
    }
    await updateProfileName(normalizedDisplayName);
  }

  async getContactAliases(wid: string): Promise<string[]> {
    const normalized = observedBaileysJid(wid);
    return normalized ? [normalized] : [];
  }

  async getKnownGroups(): Promise<KnownGroup[]> {
    const groups = await this.fetchAllGroups();
    return groups.map((group) => ({ chatId: platformWid(group.id), displayName: group.subject || group.id }));
  }

  async getCommunityLinkedGroups(parentCommunityJid: string): Promise<CommunityLinkedGroup[]> {
    const socket = await this.requireReadySocket();
    const result = await socket.communityFetchLinkedGroups(requireBaileysJid(parentCommunityJid));
    return result.linkedGroups.map((group) => ({
      chatId: platformWid(group.id ?? ''),
      displayName: group.subject || group.id || '',
      ...(typeof group.size === 'number' ? { participantCount: group.size } : {})
    })).filter((group) => group.chatId);
  }

  async getBusinessCatalog(wid: string, cursor?: string): Promise<unknown> {
    const socket = await this.requireReadySocket();
    const jid = requireBaileysJid(wid);
    const [page, profile] = await Promise.all([
      socket.getCatalog({ jid, limit: 20, ...(cursor ? { cursor } : {}) }),
      !cursor ? socket.getBusinessProfile(jid).catch(() => undefined) : Promise.resolve(undefined)
    ]);
    return {
      products: page.products.filter(product => !product.isHidden).map(product => ({
        id: product.id, name: product.name, description: product.description, url: product.url
      })),
      cursor: page.nextPageCursor,
      ...(profile?.website ? { websites: profile.website } : {})
    };
  }

  operateCommunitySuggestions(communityJid: string, hintGroupJid: string, operation: CommunitySuggestionOperation): Promise<unknown> {
    return this.community.operateCommunitySuggestions(communityJid, hintGroupJid, operation);
  }

  listCommunityGroupSuggestions(communityJid: string, joinedSubgroupHintJid: string): Promise<CommunityGroupSuggestion[]> {
    return this.community.listCommunityGroupSuggestions(communityJid, joinedSubgroupHintJid);
  }

  rejectCommunityGroupSuggestion(
    suggestion: CommunityGroupSuggestion,
    joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestionRejectionResult> {
    return this.community.rejectCommunityGroupSuggestion(suggestion, joinedSubgroupHintJid);
  }

  createCommunitySubgroupCandidate(
    title: string,
    parentCommunityJid: string,
    creatorEvidenceInput: GroupParticipantIdentityEvidence,
    membershipApprovalMode = false,
    options: { hidden?: boolean | undefined } = {}
  ): Promise<CreatedCommunitySubgroupCandidate> {
    return this.community.createCommunitySubgroupCandidate(
      title, parentCommunityJid, creatorEvidenceInput, membershipApprovalMode, options
    );
  }

  probeCommunitySubgroupLink(
    childGroupJid: string,
    parentCommunityJid: string,
    expectedParticipantEvidence: readonly GroupParticipantIdentityEvidence[] = []
  ) {
    return this.community.probeCommunitySubgroupLink(childGroupJid, parentCommunityJid, expectedParticipantEvidence);
  }

  rearmNeverAttemptedCommunitySubgroupLink(
    childGroupJid: string,
    parentCommunityJid: string
  ): Promise<CommunitySubgroupLinkRearmResult> {
    return this.community.rearmNeverAttemptedCommunitySubgroupLink(childGroupJid, parentCommunityJid);
  }

  clearCommunityPendingInviteV4Participants(
    childGroupJid: string,
    participantEvidence: readonly GroupParticipantIdentityEvidence[]
  ): Promise<CommunityPendingInviteV4ClearResult> {
    return this.community.clearCommunityPendingInviteV4Participants(childGroupJid, participantEvidence);
  }

  linkCommunityGroup(
    childGroupJid: string,
    parentCommunityJid: string,
    expectedParticipantEvidence: readonly GroupParticipantIdentityEvidence[] = [],
    pendingInviteV4ProviderEvidence: readonly PendingInviteV4ProviderEvidence[] = [],
    options: CommunitySubgroupLinkOptions = {}
  ): Promise<void> {
    return this.community.linkCommunityGroup(
      childGroupJid, parentCommunityJid, expectedParticipantEvidence, pendingInviteV4ProviderEvidence, options
    );
  }

  unlinkCommunityGroup(childGroupJid: string, parentCommunityJid: string): Promise<void> {
    return this.community.unlinkCommunityGroup(childGroupJid, parentCommunityJid);
  }

  async getKnownContacts(): Promise<KnownContact[]> {
    return [...this.contacts.values()];
  }

  async getUserProfileNames(_wids: string[]): Promise<WhatsAppUserProfileNames[]> {
    return this.unsupported('getUserProfileNames');
  }

  async isKnownContact(wid: string): Promise<boolean> {
    const normalized = requireBaileysJid(wid);
    const socket = await this.requireReadySocket();
    if (!normalized.endsWith('@s.whatsapp.net')) {
      return false;
    }
    const result = await socket.onWhatsApp(normalized.split('@')[0] ?? '');
    return Boolean(result?.some((entry) => entry.exists));
  }

  async saveContactToAddressBook(_wid: string, _contactName: string): Promise<void> {
    return this.unsupported('saveContactToAddressBook');
  }

  async createGroup(title: string, participantWids: string[]): Promise<CreatedGroup> {
    const participantJids = participantWids.map(requireBaileysGroupParticipantJid);
    const socket = await this.requireReadySocket();
    let created: GroupMetadata;
    try {
      created = await socket.groupCreate(title, participantJids);
    } catch (error) {
      throw normalizeBaileysRateLimitCause('createGroup', error, 'rejected');
    }
    this.rememberGroups([created]);
    return createdGroupResult(created, title, participantJids);
  }

  async createCommunity(title: string, options?: CreateCommunityOptions): Promise<CreatedCommunity> {
    const socket = await this.requireReadySocket();
    const requestId = socket.generateMessageTag();
    const baileys = await this.importBaileys();
    let response: unknown;
    try {
      response = await socket.query(buildBaileysCommunityCreateIq({
        requestId,
        subject: title,
        description: options?.description ?? '',
        descriptionId: baileys.generateMessageIDV2().slice(0, 12)
      }));
    } catch (error) {
      throw normalizeBaileysRateLimitCause('createCommunity', error, 'rejected');
    }
    return parseBaileysCommunityCreateResponse(response, {
      requestId,
      fallbackTitle: title,
      description: options?.description ?? ''
    });
  }

  async deactivateCommunity(chatId: string): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.communityLeave(requireBaileysJid(chatId));
  }

  async getGroupMetadataSnapshot(chatId: string): Promise<GroupMetadataSnapshot> {
    const metadata = await this.groupMetadata(chatId);
    return {
      chatId: platformWid(metadata.id),
      displayName: metadata.subject,
      ...(metadata.linkedParent ? { linkedParent: platformWid(metadata.linkedParent) } : {}),
      ...(metadata.isCommunity !== undefined ? { isCommunity: metadata.isCommunity } : {}),
      ...(metadata.isCommunityAnnounce !== undefined ? { isCommunityAnnounce: metadata.isCommunityAnnounce } : {}),
      metadataKeys: Object.keys(metadata).sort(),
      source: 'baileys.groupMetadata',
      raw: metadata as unknown as GroupMetadataSnapshot['raw']
    };
  }

  async getGroupParticipants(chatId: string): Promise<GroupParticipant[]> {
    const metadata = await this.groupMetadata(chatId);
    return metadata.participants.map((participant) => {
      const displayName = cleanDisplayName(participant.name ?? participant.notify);
      return {
        wid: platformWid(participant.id),
        ...(displayName ? { displayName } : {}),
        isAdmin: participant.admin === 'admin' || participant.admin === 'superadmin' || participant.isAdmin === true,
        isSuperAdmin: participant.admin === 'superadmin' || participant.isSuperAdmin === true
      };
    });
  }

  async getGroupCapabilities(chatId: string): Promise<GroupCapabilities> {
    const socket = await this.requireReadySocket();
    const metadata = await this.groupMetadata(chatId);
    const identityAddresses = this.requireParticipantIdentityAuthority();
    const botEvidence = await resolveConnectedParticipantEvidence(
      identityAddresses,
      socket.user,
      'baileys'
    );
    const bot = findParticipantByIdentityEvidence(
      identityAddresses,
      metadata,
      botEvidence
    );
    const botIsSuperAdmin = bot?.admin === 'superadmin' || bot?.isSuperAdmin === true;
    const botIsAdmin = botIsSuperAdmin || bot?.admin === 'admin' || bot?.isAdmin === true;
    const botIsMember = Boolean(bot);
    return {
      botIsMember,
      botIsAdmin,
      botIsSuperAdmin,
      canSend: botIsMember && !metadata.announce || botIsAdmin,
      canChangeInfo: botIsAdmin || metadata.restrict !== true,
      canAddMembers: botIsAdmin || metadata.memberAddMode === true,
      canRemoveMembers: botIsAdmin,
      canPromoteDemote: botIsAdmin,
      canDeleteMessages: botIsAdmin,
      canApproveMembers: botIsAdmin,
      canManageInvite: botIsAdmin,
      canSetSubject: botIsAdmin || metadata.restrict !== true,
      canSetDescription: botIsAdmin || metadata.restrict !== true
    };
  }

  async addParticipant(chatId: string, participantWid: string): Promise<AddParticipantResult> {
    const results = await this.updateParticipants(chatId, [participantWid], 'add');
    const result = results[0];
    const parsedStatusCode = Number(result?.status);
    const statusCode = Number.isFinite(parsedStatusCode) ? parsedStatusCode : 200;
    if (statusCode !== 200) {
      throw new Error(`WhatsApp rejected participant ${participantWid} with status ${statusCode}.`);
    }
    return {
      participantWid,
      status: 'added',
      statusCode,
      isInviteV4Sent: false
    };
  }

  claimRequiredGroupCreatorAdd(
    _chatId: string,
    _creatorEvidence: GroupParticipantIdentityEvidence,
    _idempotencyKey: string,
    _mode: 'create_or_rearm' | 'rearm_existing_only'
  ): Promise<RequiredGroupCreatorAddClaim> {
    return this.unsupported('claimRequiredGroupCreatorAdd (owned by whatsmeow)');
  }

  addRequiredGroupCreatorOnce(
    _chatId: string,
    _creatorIdentityId: string,
    _providerWid: string,
    _idempotencyKey: string,
    _claimToken: string
  ): Promise<RequiredGroupCreatorAddResult> {
    return this.unsupported('addRequiredGroupCreatorOnce (owned by whatsmeow)');
  }

  async canSendGroupHistoryBundle(chatId: string): Promise<boolean> {
    if (!chatId.endsWith('@g.us')) return false;
    const socket = await this.requireReadySocket();
    return canSendAddedGroupHistory(await this.importBaileys(), socket, requireBaileysGroupJid(chatId));
  }

  readonly prepareAddedGroupHistory: PrepareAddedGroupHistory = async (accountWid) => {
    const socket = await this.requireReadySocket();
    const baileys = await this.importBaileys();
    const own = [socket.user?.id, socket.user?.lid, socket.authState.creds.me?.id, socket.authState.creds.me?.lid];
    if (!own.some(id => id && baileys.jidNormalizedUser(id) === baileys.jidNormalizedUser(accountWid))) {
      throw new Error('The Web and native history sessions belong to different WhatsApp accounts.');
    }
    return async (chatId, participants, count, addStartedAt) => {
      if (socket !== await this.requireReadySocket()) throw new Error('The native history session changed during the group add.');
      const requested = participants.map(requireBaileysJid);
      return this.nativeGroupMutations.run(() => sendBaileysGroupHistory(baileys, socket, requireBaileysGroupJid(chatId), requested,
        count, this.chatMessages.get(platformWid(chatId)) ?? [], this.groupHistoryReaders, addStartedAt));
    };
  };

  async sendGroupHistoryBundle(chatId: string, participantWids: string[], options: SendGroupHistoryBundleOptions) {
    const count = groupHistoryMessageCount(options.selectedMessageCount);
    const requested = [...new Set(participantWids)];
    if (!requested.length) return { ...skippedGroupHistoryBundle(chatId, [], count, 'no-participants'), providerId: 'baileys' as const };
    const socket = await this.requireReadySocket();
    const baileys = await this.importBaileys();
    return this.nativeGroupMutations.run(() => sendBaileysGroupHistory(
      baileys, socket, requireBaileysGroupJid(chatId), requested, count, this.chatMessages.get(platformWid(chatId)) ?? [], this.groupHistoryReaders
    ));
  }

  /**
   * Adds members and sends them the group's recent messages, as WhatsApp does when an admin adds someone with history.
   * A member who cannot be added directly (403) gets an invitation instead, and no history.
   */
  async addParticipantsWithHistory(
    chatId: string,
    participantWids: string[],
    options: AddParticipantsWithHistoryOptions
  ): Promise<AddParticipantsWithHistoryResult> {
    const requested = [...new Set(participantWids)];
    if (!requested.length) return { chatId, participants: [] };
    if (!await this.canSendGroupHistoryBundle(chatId)) throw new Error('WhatsApp group-history sender is not enabled for this group.');
    const count = groupHistoryMessageCount(options.selectedMessageCount);
    // Check the sender before the first membership change.
    const share = await this.prepareAddedGroupHistory(await this.getCurrentBotWid());
    const addedAfter = Math.floor(Date.now() / 1000);
    const participants: AddParticipantWithHistoryResult[] = [];
    let rateLimit: TransportRateLimitError | undefined;
    for (const participantWid of requested) {
      let row: BaileysParticipantMutationRow | undefined;
      try {
        row = (await this.updateParticipants(chatId, [participantWid], 'add', true))[0];
      } catch (error) {
        rateLimit = findTransportRateLimitError(error) ?? undefined;
        if (!rateLimit) throw error;
        participants.push({ participantWid, code: 429, message: rateLimit.message, isInviteV4Sent: false, historyRequested: false });
        break;
      }
      const code = Number(row?.status ?? 200);
      const result: AddParticipantWithHistoryResult = { participantWid, code: Number.isFinite(code) ? code : 200, isInviteV4Sent: false, historyRequested: false };
      if (result.code === 403 && options.autoSendInviteV4 !== false) {
        try {
          result.isInviteV4Sent = await this.sendGroupInviteV4(chatId, participantWid, row?.content, options.comment);
        } catch (error) {
          result.message = `Not added. The invitation was not sent: ${errorMessage(error)}`;
        }
      }
      participants.push(result);
    }
    for (const participantWid of requested.slice(participants.length)) {
      participants.push({ participantWid, isInviteV4Sent: false, historyRequested: false });
    }
    const added = participants.filter((participant) => participant.code === 200).map((participant) => participant.participantWid);
    let history: SendGroupHistoryBundleResult | undefined;
    let historyFailure: string | undefined;
    if (added.length && !rateLimit) {
      try {
        // The audience check reads the group's server record, so it only counts members the add really joined.
        const delivered = await share(chatId, added, count, addedAfter);
        if (!delivered.skippedReason && delivered.historyReceiverCount === added.length) {
          history = { ...delivered, requestedParticipantWids: added };
        } else {
          historyFailure = delivered.skippedReason ?? 'incomplete recipient confirmation';
        }
      } catch (error) {
        // The members were added; report that even when the history could not be confirmed.
        rateLimit = findTransportRateLimitError(error) ?? undefined;
        historyFailure = errorMessage(error);
      }
    }
    const result: AddParticipantsWithHistoryResult = {
      chatId,
      participants: participants.map((participant) => ({
        ...participant,
        ...(participant.code === 200 && historyFailure ? { message: `Added. History delivery unconfirmed: ${historyFailure}` } : {}),
        historyRequested: history !== undefined && added.includes(participant.participantWid)
      })),
      ...(history ? { history } : {})
    };
    return rateLimit ? observeTransportRateLimit(result, rateLimit) : result;
  }

  /** Sends the invitation WhatsApp offers when a member's privacy settings refuse a direct add. */
  private async sendGroupInviteV4(chatId: string, participantWid: string, content: BinaryNode | undefined, comment?: string): Promise<boolean> {
    const baileys = await this.importBaileys();
    const request = content ? baileys.getBinaryNodeChild(content, 'add_request') : undefined;
    const inviteCode = request?.attrs.code;
    const inviteExpiration = Number(request?.attrs.expiration);
    if (!inviteCode || !Number.isSafeInteger(inviteExpiration)) return false;
    const socket = await this.requireReadySocket();
    const group = requireBaileysGroupJid(chatId);
    const subject = (await socket.groupMetadata(group)).subject;
    await socket.sendMessage(requireBaileysJid(participantWid), {
      groupInvite: { jid: group, inviteCode, inviteExpiration, subject, text: comment ?? '' }
    });
    return true;
  }

  async removeParticipant(chatId: string, participantWid: string): Promise<void> {
    await this.updateParticipants(chatId, [participantWid], 'remove');
  }

  async promoteParticipant(chatId: string, participantWid: string): Promise<void> {
    await this.updateParticipants(chatId, [participantWid], 'promote');
  }

  async demoteParticipant(chatId: string, participantWid: string): Promise<void> {
    await this.updateParticipants(chatId, [participantWid], 'demote');
  }

  async setGroupMemberTag(chatId: string, tag: string): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.updateMemberLabel(requireBaileysJid(chatId), tag);
  }

  async approveMembershipRequest(chatId: string, participantWid: string): Promise<void> {
    await this.requestParticipantsUpdate(chatId, [participantWid], 'approve');
  }

  async rejectMembershipRequest(chatId: string, participantWid: string): Promise<void> {
    await this.requestParticipantsUpdate(chatId, [participantWid], 'reject');
  }

  async setGroupMessagesAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.groupSettingUpdate(requireBaileysJid(chatId), enabled ? 'announcement' : 'not_announcement');
  }

  async setGroupInfoAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.groupSettingUpdate(requireBaileysJid(chatId), enabled ? 'locked' : 'unlocked');
  }

  async setGroupAddMembersAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.groupMemberAddMode(requireBaileysJid(chatId), enabled ? 'admin_add' : 'all_member_add');
  }

  setGroupInviteLinkAdminsOnly(_chatId: string, _enabled: boolean): Promise<void> {
    return this.unsupported('setGroupInviteLinkAdminsOnly');
  }

  async setGroupMembershipApprovalMode(chatId: string, enabled: boolean): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.groupJoinApprovalMode(requireBaileysJid(chatId), enabled ? 'on' : 'off');
  }

  async setGroupDisappearingMessages(chatId: string, durationSeconds: number): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.groupToggleEphemeral(requireBaileysJid(chatId), durationSeconds);
  }

  reconcileGroupSettings(
    _chatId: string,
    _settings: GroupSettingsPatch
  ): Promise<GroupSettingsReconciliationResult> {
    return this.unsupported('reconcileGroupSettings');
  }

  setGroupReportToAdminMode(_chatId: string, _enabled: boolean): Promise<void> {
    return this.unsupported('setGroupReportToAdminMode');
  }

  setGroupHistoryShareMode(_chatId: string, _mode: 'all_member_share' | 'admin_share'): Promise<void> {
    return this.unsupported('setGroupHistoryShareMode');
  }

  async setCommunityMemberAddEveryoneAllowed(chatId: string, enabled: boolean): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.communityMemberAddMode(requireBaileysJid(chatId), enabled ? 'all_member_add' : 'admin_add');
  }

  async setCommunityGroupCreateEveryoneAllowed(chatId: string, enabled: boolean): Promise<void> {
    const socket = await this.requireReadySocket();
    const communitySettingUpdate = (socket as unknown as {
      communitySettingUpdate?: (jid: string, setting: string) => Promise<void>;
    }).communitySettingUpdate;
    if (typeof communitySettingUpdate !== 'function') {
      throw new Error('Baileys socket does not expose communitySettingUpdate.');
    }
    await communitySettingUpdate(requireBaileysJid(chatId), enabled ? 'allow_non_admin_sub_group_creation' : 'not_allow_non_admin_sub_group_creation');
  }

  async setGroupSubject(chatId: string, subject: string): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.groupUpdateSubject(requireBaileysJid(chatId), subject);
  }

  async setGroupDescription(chatId: string, description: string): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.groupUpdateDescription(requireBaileysJid(chatId), description);
  }

  async setGroupPicture(chatId: string, file: TransportFile): Promise<void> {
    const buffer = await loadTransportFileBuffer(file, { operation: 'setGroupPicture' });
    const socket = await this.requireReadySocket();
    await socket.updateProfilePicture(
      requireBaileysJid(chatId),
      buffer
    );
  }

  async deleteGroupPicture(chatId: string): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.removeProfilePicture(requireBaileysJid(chatId));
  }

  async getGroupInviteCode(chatId: string): Promise<string | null> {
    const socket = await this.requireReadySocket();
    return await socket.groupInviteCode(requireBaileysJid(chatId)) ?? null;
  }

  async revokeGroupInvite(chatId: string): Promise<string | null> {
    const socket = await this.requireReadySocket();
    return await socket.groupRevokeInvite(requireBaileysJid(chatId)) ?? null;
  }

  async leaveGroup(chatId: string): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.groupLeave(requireBaileysJid(chatId));
  }

  async deleteChat(chatId: string): Promise<boolean> {
    const socket = await this.requireReadySocket();
    const lastMessage = latestMessage(this.chatMessages.get(platformWid(chatId)) ?? []);
    if (!lastMessage) {
      return false;
    }
    await socket.chatModify({ delete: true, lastMessages: [lastMessage] }, requireBaileysJid(chatId));
    return true;
  }

  sendScheduledEvent(chatId: string, event: ScheduledEventInput): Promise<OutboundSendResult | null> {
    return this.sendMessage(chatId, {
      event: {
        name: event.title,
        startDate: event.startsAt,
        ...(event.description ? { description: event.description } : {}),
        ...(event.endsAt ? { endDate: event.endsAt } : {}),
        ...(event.location ? { location: { name: event.location, address: event.location } } : {})
      }
    });
  }

  private async sendMessage(chatId: string, content: AnyMessageContent, options?: SendTextOptions): Promise<OutboundSendResult> {
    const socket = await this.requireReadySocket();
    if (options?.mentionAll && !chatId.endsWith('@g.us')) throw new Error('All-members mentions require a group destination.');
    if (options?.mentionAll || options?.groupMentions?.length || options?.mentionedWids?.length) {
      content = { ...content,
        ...(options.mentionedWids?.length ? { mentions: options.mentionedWids.map(requireBaileysJid) } : {}),
        ...(options.mentionAll ? { mentionAll: true } : {}),
        ...(options.groupMentions?.length ? { contextInfo: { groupMentions: options.groupMentions.map(group => ({ groupJid: group.groupJid, groupSubject: group.groupSubject })) } } : {})
      };
    }
    const quoted = quotedMessageForOptions(options, this.messages);
    // Baileys omits key.participant on some own group sends (including events).
    // Resolve the group's address mode before sending, so the receipt and the
    // primary provider's echo identify the same message in the archive.
    let ownGroupParticipant: string | undefined;
    if (chatId.endsWith('@g.us')) {
      const metadata = await socket.groupMetadata(requireBaileysJid(chatId));
      ownGroupParticipant = metadata.addressingMode === 'lid' ? socket.user?.lid : socket.user?.id;
      if (!ownGroupParticipant) throw new Error('The linked account has no sender address for this group.');
    }
    const sent = await socket.sendMessage(requireBaileysJid(chatId), content, quoted ? { quoted } : undefined);
    if (sent) {
      const addressed = sent.key.fromMe && !sent.key.participant && ownGroupParticipant
        ? { ...sent, key: { ...sent.key, participant: requireBaileysJid(ownGroupParticipant) } }
        : sent;
      this.rememberMessages([addressed]);
      return outboundResultFromMessage(addressed);
    }
    return {};
  }

  private requireSocket(): WASocket {
    if (!this.socket) {
      throw new TransportProviderUnavailableError('baileys', 'Baileys feature provider has not started.');
    }
    return this.socket;
  }

  private async requirePairingSocket(options: { clearRegisteredAuth?: boolean | undefined } = {}): Promise<WASocket> {
    if (options.clearRegisteredAuth === true && !this.ready) {
      await this.restartSocketForPairing(options);
    } else if (!this.socket || (!this.connected && !this.ready)) {
      await this.restartSocketForPairing(options);
    }
    return this.requireSocket();
  }

  private async requestPairingCodeOnSocket(socket: WASocket, phoneNumber: string, showNotification: boolean): Promise<TransportPairingCode> {
    await socket.waitForSocketOpen();
    await this.waitForPairingQr();
    try {
      const code = await socket.requestPairingCode(phoneNumber, {
        showNotification,
        timeoutMs: BAILEYS_PAIRING_QUERY_TIMEOUT_MS
      });
      return acceptedPairingCode(code, 'baileys:socket.requestPairingCode');
    } catch (error) {
      if (isConnectionClosedError(error)) {
        throw error;
      }
      throw new Error(`WhatsApp rejected Baileys pairing-code request: ${errorMessage(error)}`);
    }
  }

  private async restartSocketForPairing(options: { clearRegisteredAuth?: boolean | undefined } = {}): Promise<void> {
    try {
      await this.stop();
    } catch (error) {
      logger.warn({ error }, 'Unable to stop closed Baileys socket before pairing restart');
    }
    await this.resetAuthForPairing(options.clearRegisteredAuth === true);
    await this.start(this.handlers);
  }

  private async resetAuthForPairing(clearRegisteredAuth: boolean): Promise<void> {
    const registration = await baileysAuthRegistrationStatus(this.authPath);
    if (registration === 'missing') {
      await rm(join(this.authPath, COMMUNITY_MUTATION_LEDGER_FILENAME), { force: true });
      this.clearAccountScopedState();
      return;
    }
    if (registration === 'registered' && !clearRegisteredAuth) {
      return;
    }
    await rm(this.authPath, { recursive: true, force: true });
    await mkdir(this.authPath, { recursive: true });
    this.clearAccountScopedState();
  }

  private clearAccountScopedState(): void {
    this.currentWid = undefined;
    this.contacts.clear();
    this.groups.clear();
    this.messages.clear();
    this.chatMessages.clear();
    this.community.forgetLedgerCache();
  }

  private async requireReadySocket(): Promise<WASocket> {
    if (this.terminalDisconnectError) {
      throw this.terminalDisconnectError;
    }
    const initialSocket = this.requireSocket();
    if (!this.ready && initialSocket.authState.creds.registered === true) {
      await this.waitForReadySocket();
    }
    if (this.terminalDisconnectError) {
      throw this.terminalDisconnectError;
    }
    const readySocket = this.socket;
    if (!this.ready || !readySocket) {
      throw new TransportProviderUnavailableError('baileys', this.lastStatusMessage ?? 'Baileys feature provider is not linked yet.');
    }
    return readySocket;
  }

  private requireParticipantIdentityAuthority(): Pick<
    IdentityAddressService,
    | 'resolveStableIdentity'
    | 'resolveGroupParticipantEvidenceByIdentityId'
    | 'correlateGroupParticipantEvidence'
  > {
    if (!this.identityAddresses) {
      throw new Error(
        'Community participant operations require the runtime IdentityAddressService instance.'
      );
    }
    return this.identityAddresses;
  }

  private async handleConnectionUpdate(socket: WASocket, update: Partial<ConnectionState>): Promise<void> {
    if (
      socket !== this.socket ||
      this.socketRetirements.has(socket) ||
      this.terminalDisconnectError
    ) {
      return;
    }
    if (update.qr) {
      this.pairingQrReady = true;
      this.resolvePairingQrWaiters();
      await this.handlers.onQrCode?.({
        value: update.qr,
        receivedAt: new Date().toISOString(),
        matrix: qrCodeMatrix(update.qr)
      });
    }
    if (update.connection === 'open') {
      this.clearConnectionWatchdog(socket);
      this.connected = true;
      this.ready = true;
      this.passkeyPairingMessage = undefined;
      this.reconnectAttempts = 0;
      this.terminalDisconnectError = undefined;
      this.clearReconnectTimer();
      this.currentWid = platformWid(socket.user?.id ?? this.currentWid ?? '');
      this.lastStatusMessage = undefined;
      this.resolveReadySocketWaiters();
      if (this.currentWid) {
        const displayName = this.currentSocketDisplayName();
        if (displayName) {
          await this.handlers.onReady?.(this.currentWid, { displayName });
        } else {
          await this.handlers.onReady?.(this.currentWid);
        }
      }
    } else if (update.connection === 'connecting') {
      this.connected = true;
      this.ready = false;
      this.terminalDisconnectError = undefined;
      this.lastStatusMessage = 'Baileys is connecting.';
    } else if (update.connection === 'close') {
      this.clearConnectionWatchdog(socket);
      this.connected = false;
      this.ready = false;
      const disconnectError = update.lastDisconnect?.error;
      const disconnectMessage = errorMessage(disconnectError ?? 'Baileys connection closed.');
      this.lastStatusMessage = disconnectMessage;
      this.rejectPairingQrWaiters(new Error(`Baileys connection closed before a login QR was received: ${disconnectMessage}`));
      if (this.shouldReconnect(socket, disconnectError, 'disconnect')) {
        this.scheduleReconnect(socket, disconnectError, 'disconnect');
        await this.handlers.onDisconnected?.(this.lastStatusMessage);
        return;
      }
      const statusCode = baileysDisconnectStatusCode(disconnectError);
      const terminalMessage = BAILEYS_TERMINAL_DISCONNECT_STATUS_CODES.has(statusCode ?? -1)
        ? `Baileys connection cannot recover without operator action (${statusCode}): ${disconnectMessage}`
        : `Baileys automatic recovery is disabled for an unclassified disconnect${
            statusCode === undefined ? '' : ` (${statusCode})`
          }: ${disconnectMessage}`;
      const terminalError = new TransportProviderUnavailableError('baileys', terminalMessage);
      this.clearReconnectTimer();
      this.clearConnectionWatchdog(socket);
      this.pendingReconnect = undefined;
      this.lastStatusMessage = terminalMessage;
      this.terminalDisconnectError = terminalError;
      this.rejectReadySocketWaiters(terminalError);
      await this.handlers.onDisconnected?.(terminalMessage);
    }
  }

  private async handlePairingUpdate(update: BaileysPairingUpdate): Promise<void> {
    const message = baileysPairingUpdateMessage(update);
    this.passkeyPairingMessage = message;
    if (update.state === 'failed') {
      await this.handlers.onPairingCodeError?.(message);
    }
  }

  private shouldReconnect(
    socket: WASocket,
    error: unknown,
    trigger: BaileysReconnectTrigger
  ): boolean {
    const statusCode = baileysDisconnectStatusCode(error);
    // A QR login never sets creds.registered: after the scan WhatsApp stores the account (creds.me) and closes the
    // stream with 515 "restart required"; the login completes on the reconnect. Refusing it lost every new Baileys
    // link since 11-23 (Marcelo's relink, 12-01).
    const pairedAwaitingRestart = statusCode === BAILEYS_RESTART_REQUIRED_STATUS_CODE && Boolean(socket.authState.creds.me?.id);
    if (
      !this.running ||
      this.terminalDisconnectError ||
      this.socket !== socket ||
      (socket.authState.creds.registered !== true && !pairedAwaitingRestart)
    ) {
      return false;
    }
    if (trigger === 'connect_timeout') {
      return true;
    }
    return statusCode !== undefined && BAILEYS_RECONNECTABLE_DISCONNECT_STATUS_CODES.has(statusCode);
  }

  private scheduleReconnect(
    socket: WASocket,
    error: unknown,
    trigger: BaileysReconnectTrigger
  ): void {
    if (!this.shouldReconnect(socket, error, trigger)) {
      return;
    }
    const generation = this.lifecycleGeneration;
    const inFlight = this.reconnectInFlight;
    if (inFlight?.generation === generation) {
      this.pendingReconnect = { generation, socket, error, trigger };
      return;
    }
    if (this.reconnectTimer) {
      return;
    }
    const attempt = this.reconnectAttempts + 1;
    this.reconnectAttempts = attempt;
    const delayMs = baileysReconnectDelayMs(attempt);
    const statusCode = baileysDisconnectStatusCode(error);
    const disconnectMessage = errorMessage(error ?? 'Baileys connection closed.');
    this.lastStatusMessage = trigger === 'connect_timeout'
      ? `Baileys reconnecting because the registered socket did not become ready: ${disconnectMessage}`
      : `Baileys reconnecting after transient disconnect (${statusCode}): ${disconnectMessage}`;
    logger.warn(
      { error, statusCode, attempt, delayMs },
      'Baileys feature provider disconnected; scheduling socket recovery'
    );
    const timer = setTimeout(() => {
      if (this.reconnectTimer === timer) {
        this.reconnectTimer = undefined;
      }
      if (
        !this.running ||
        generation !== this.lifecycleGeneration ||
        this.socket !== socket
      ) {
        return;
      }
      const reconnect = this.recreateSocket(generation, socket, trigger);
      const operation: BaileysReconnectOperation = {
        generation,
        sourceSocket: socket,
        promise: reconnect
      };
      this.reconnectInFlight = operation;
      let restartError: unknown;
      void reconnect
        .catch((caught) => {
          restartError = caught;
          if (
            this.running &&
            generation === this.lifecycleGeneration &&
            this.socket === socket
          ) {
            const terminalError = new TransportProviderUnavailableError(
              'baileys',
              `Baileys socket recovery failed and requires operator action: ${errorMessage(caught)}`
            );
            this.lastStatusMessage = terminalError.message;
            this.terminalDisconnectError = terminalError;
            this.rejectReadySocketWaiters(terminalError);
          }
          logger.warn(
            { error: caught, attempt },
            'Unable to recreate disconnected Baileys feature-provider socket'
          );
        })
        .finally(() => {
          if (this.reconnectInFlight === operation) {
            this.reconnectInFlight = undefined;
          }
          const pending = this.pendingReconnect;
          if (pending?.generation === generation) {
            this.pendingReconnect = undefined;
          }
          if (
            !restartError &&
            pending &&
            pending.generation === generation &&
            this.running &&
            generation === this.lifecycleGeneration &&
            this.socket === pending.socket
          ) {
            this.scheduleReconnect(pending.socket, pending.error, pending.trigger);
          }
        });
    }, delayMs);
    if (typeof timer === 'object' && typeof timer.unref === 'function') {
      timer.unref();
    }
    this.reconnectTimer = timer;
  }

  private async recreateSocket(
    generation: number,
    sourceSocket: WASocket,
    trigger: BaileysReconnectTrigger
  ): Promise<void> {
    if (trigger === 'connect_timeout') {
      await this.retireSocket(sourceSocket);
      if (
        !this.running ||
        this.terminalDisconnectError ||
        generation !== this.lifecycleGeneration ||
        this.socket !== sourceSocket
      ) {
        return;
      }
    }
    await this.startSocket(generation);
  }

  private retireSocket(socket: WASocket): Promise<void> {
    const existing = this.socketRetirements.get(socket);
    if (existing) {
      return existing;
    }
    const retirement = Promise.resolve().then(() => socket.end(undefined));
    this.socketRetirements.set(socket, retirement);
    return retirement;
  }

  private recoveryScheduledFor(socket: WASocket): boolean {
    return Boolean(
      this.reconnectTimer ||
      (this.reconnectInFlight?.generation === this.lifecycleGeneration &&
        this.reconnectInFlight.sourceSocket === socket) ||
      (this.pendingReconnect?.generation === this.lifecycleGeneration &&
        this.pendingReconnect.socket === socket)
    );
  }

  private startConnectionWatchdog(socket: WASocket, generation: number): void {
    this.clearConnectionWatchdog();
    const timer = setTimeout(() => {
      if (
        !this.running ||
        generation !== this.lifecycleGeneration ||
        this.socket !== socket ||
        this.ready ||
        socket.authState.creds.registered !== true
      ) {
        return;
      }
      const error = new Error(
        `Registered Baileys socket did not become ready within ${BAILEYS_CONNECT_WATCHDOG_TIMEOUT_MS}ms.`
      );
      this.connected = false;
      this.scheduleReconnect(socket, error, 'connect_timeout');
      void this.handlers.onDisconnected?.(this.lastStatusMessage ?? error.message);
    }, BAILEYS_CONNECT_WATCHDOG_TIMEOUT_MS);
    if (typeof timer === 'object' && typeof timer.unref === 'function') {
      timer.unref();
    }
    this.connectionWatchdog = { generation, socket, timer };
  }

  private clearConnectionWatchdog(socket?: WASocket | undefined): void {
    const watchdog = this.connectionWatchdog;
    if (!watchdog || (socket && watchdog.socket !== socket)) {
      return;
    }
    clearTimeout(watchdog.timer);
    this.connectionWatchdog = undefined;
  }

  private clearReconnectTimer(): void {
    if (!this.reconnectTimer) {
      return;
    }
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private waitForPairingQr(): Promise<void> {
    if (this.ready || this.pairingQrReady) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter: PairingQrWaiter = {
        resolve: () => {
          clearTimeout(waiter.timer);
          this.pairingQrWaiters.delete(waiter);
          resolve();
        },
        reject: (error) => {
          clearTimeout(waiter.timer);
          this.pairingQrWaiters.delete(waiter);
          reject(error);
        },
        timer: setTimeout(() => {
          this.pairingQrWaiters.delete(waiter);
          reject(new Error('Timed out waiting for Baileys login QR before requesting a pairing code.'));
        }, BAILEYS_PAIRING_QR_WAIT_TIMEOUT_MS)
      };
      this.pairingQrWaiters.add(waiter);
    });
  }

  private resolvePairingQrWaiters(): void {
    for (const waiter of [...this.pairingQrWaiters]) {
      waiter.resolve();
    }
  }

  private waitForReadySocket(): Promise<void> {
    if (this.ready && this.socket) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter: ReadySocketWaiter = {
        resolve: () => {
          clearTimeout(waiter.timer);
          this.readySocketWaiters.delete(waiter);
          resolve();
        },
        reject: (error) => {
          clearTimeout(waiter.timer);
          this.readySocketWaiters.delete(waiter);
          reject(error);
        },
        timer: setTimeout(() => {
          this.readySocketWaiters.delete(waiter);
          reject(new TransportProviderUnavailableError(
            'baileys',
            'Timed out waiting for the registered Baileys feature provider to become ready.'
          ));
        }, BAILEYS_READY_WAIT_TIMEOUT_MS)
      };
      this.readySocketWaiters.add(waiter);
    });
  }

  private resolveReadySocketWaiters(): void {
    for (const waiter of [...this.readySocketWaiters]) {
      waiter.resolve();
    }
  }

  private rejectReadySocketWaiters(error: Error): void {
    for (const waiter of [...this.readySocketWaiters]) {
      waiter.reject(error);
    }
  }

  private currentSocketDisplayName(): string | undefined {
    const user = this.socket?.user;
    const me = this.socket?.authState.creds.me;
    return cleanDisplayName(user?.notify)
      ?? cleanDisplayName(user?.name)
      ?? cleanDisplayName(me?.notify)
      ?? cleanDisplayName(me?.name);
  }

  private rejectPairingQrWaiters(error: Error): void {
    for (const waiter of [...this.pairingQrWaiters]) {
      waiter.reject(error);
    }
  }

  private async handleMessagesUpsert(event: BaileysEventMap['messages.upsert']): Promise<void> {
    this.rememberMessages(event.messages);
    const kind = baileysMessageObservationKind(event);
    for (const message of event.messages) {
      const normalized = normalizeBaileysMessage(message, this.currentWid);
      await this.handlers.onMessage?.({
        sourceEventId: normalized.id,
        kind,
        message: normalized
      });
    }
  }

  private async handleMessageUpdates(updates: BaileysEventMap['messages.update']): Promise<void> {
    for (const update of updates) {
      const messageId = serializedIdFromMessageKey(update.key);
      if (!messageId) {
        continue;
      }
      const existing = this.messages.get(messageId);
      if (existing) {
        Object.assign(existing, update.update);
      }
      const pollUpdates = update.update.pollUpdates ?? existing?.pollUpdates;
      if (pollUpdates?.length && existing) {
        for (const vote of votesFromPollUpdates(existing, pollUpdates, this.currentWid)) {
          await this.handlers.onPollVote?.(vote);
        }
      }
    }
  }

  private rememberMessages(messages: readonly WAMessage[]): void {
    for (const message of messages) {
      const id = serializedIdFromMessageKey(message.key);
      const chatId = platformWid(message.key.remoteJid ?? '');
      if (!id || !chatId) {
        continue;
      }
      this.messages.set(id, message);
      const existing = this.chatMessages.get(chatId) ?? [];
      this.chatMessages.set(chatId, [...existing.filter((row) => serializedIdFromMessageKey(row.key) !== id), message]);
    }
  }

  private rememberContacts(contacts: readonly { id?: string | null; name?: string | null; notify?: string | null; verifiedName?: string | null }[]): void {
    for (const contact of contacts) {
      const wid = platformWid(contact.id ?? '');
      if (!wid) {
        continue;
      }
      this.contacts.set(wid, {
        wid,
        ...(cleanDisplayName(contact.name ?? contact.notify ?? contact.verifiedName) ? { displayName: cleanDisplayName(contact.name ?? contact.notify ?? contact.verifiedName) } : {})
      });
    }
  }

  private rememberGroups(groups: readonly Partial<GroupMetadata>[]): void {
    for (const group of groups) {
      if (!group.id) {
        continue;
      }
      const existing = this.groups.get(platformWid(group.id));
      this.groups.set(platformWid(group.id), { ...existing, ...group } as GroupMetadata);
    }
  }

  private async fetchAllGroups(): Promise<GroupMetadata[]> {
    const socket = await this.requireReadySocket();
    const groups = Object.values(await socket.groupFetchAllParticipating());
    this.rememberGroups(groups);
    return groups;
  }

  private async groupMetadata(chatId: string): Promise<GroupMetadata> {
    const normalized = platformWid(chatId);
    const cached = this.groups.get(normalized);
    if (cached?.participants) {
      return cached;
    }
    const socket = await this.requireReadySocket();
    const metadata = await socket.groupMetadata(requireBaileysJid(chatId));
    this.rememberGroups([metadata]);
    return metadata;
  }

  /** `keepRefusals` returns refused rows (such as a 403 for a member who must be invited) instead of throwing. */
  private async updateParticipants(
    chatId: string,
    participantWids: string[],
    action: 'add' | 'remove' | 'promote' | 'demote',
    keepRefusals = false
  ): Promise<BaileysParticipantMutationRow[]> {
    const participantJids = participantWids.map(requireBaileysGroupParticipantJid);
    const socket = await this.requireReadySocket();
    const method = baileysParticipantMutationMethod(action);
    let results: BaileysParticipantMutationRow[];
    try {
      results = await socket.groupParticipantsUpdate(
        requireBaileysJid(chatId),
        participantJids,
        action
      );
    } catch (error) {
      throw normalizeBaileysRateLimitCause(method, error, 'rejected');
    }
    validateBaileysParticipantMutationResults(method, results, participantJids.length, keepRefusals);
    return results;
  }

  private async requestParticipantsUpdate(
    chatId: string,
    participantWids: string[],
    action: 'approve' | 'reject'
  ): Promise<void> {
    const participantJids = participantWids.map(requireBaileysGroupParticipantJid);
    const socket = await this.requireReadySocket();
    const method = action === 'approve' ? 'approveMembershipRequest' : 'rejectMembershipRequest';
    let results: Array<{ status?: string | number | undefined }>;
    try {
      results = await socket.groupRequestParticipantsUpdate(
        requireBaileysJid(chatId),
        participantJids,
        action
      );
    } catch (error) {
      throw normalizeBaileysRateLimitCause(method, error, 'rejected');
    }
    validateBaileysParticipantMutationResults(method, results, participantJids.length);
  }

  private unsupported(method: string): Promise<never> {
    return Promise.reject(new Error(`Baileys transport does not support ${method} yet.`));
  }
}

function createdGroupResult(
  metadata: GroupMetadata,
  fallbackTitle: string,
  participantWids: readonly string[]
): CreatedGroup {
  return {
    chatId: platformWid(metadata.id),
    title: metadata.subject || fallbackTitle,
    participants: Object.fromEntries(participantWids.map((wid) => [wid, {
      isGroupCreator: false,
      isInviteV4Sent: false
    }]))
  };
}

function buildBaileysCommunityCreateIq(input: {
  requestId: string;
  subject: string;
  description: string;
  descriptionId: string;
}) {
  return {
    tag: 'iq',
    attrs: {
      id: input.requestId,
      type: 'set',
      xmlns: 'w:g2',
      to: '@g.us'
    },
    content: [{
      tag: 'create',
      attrs: { subject: input.subject },
      content: [{
        tag: 'description',
        attrs: { id: input.descriptionId },
        content: [{
          tag: 'body',
          attrs: {},
          content: Buffer.from(input.description, 'utf8')
        }]
      }, {
        tag: 'parent',
        attrs: { default_membership_approval_mode: 'request_required' }
      }, {
        tag: 'allow_non_admin_sub_group_creation',
        attrs: {}
      }, {
        tag: 'create_general_chat',
        attrs: {}
      }]
    }]
  };
}

function parseBaileysCommunityCreateResponse(
  value: unknown,
  input: { requestId: string; fallbackTitle: string; description: string }
): CreatedCommunity {
  if (!isRecord(value) || value.tag !== 'iq' || !isRecord(value.attrs)) {
    throw new Error('Community create returned a non-IQ response.');
  }
  if (value.attrs.id !== input.requestId) {
    throw new Error('Community create returned an uncorrelated IQ response.');
  }
  if (value.attrs.type !== 'result') {
    const rawStatusCode = value.attrs.code ?? value.attrs.error;
    const statusCode = typeof rawStatusCode === 'number' || typeof rawStatusCode === 'string'
      ? Number(rawStatusCode)
      : undefined;
    if (statusCode === 429) {
      throw new TransportRateLimitError({
        providerId: 'baileys',
        method: 'createCommunity',
        source: 'provider',
        outcome: 'rejected',
        cause: value
      });
    }
    throw new Error(`Community create returned IQ type ${String(value.attrs.type ?? 'missing')}.`);
  }
  if (value.attrs.from !== '@g.us') {
    throw new Error(`Community create returned IQ from ${String(value.attrs.from ?? 'missing')}.`);
  }
  const group = Array.isArray(value.content)
    ? value.content.find((node) => isRecord(node) && node.tag === 'group')
    : undefined;
  if (!isRecord(group) || !isRecord(group.attrs) || typeof group.attrs.id !== 'string') {
    throw new Error('Community create returned no created group id.');
  }
  const rawGroupJid = group.attrs.id.includes('@')
    ? group.attrs.id
    : `${group.attrs.id}@g.us`;
  const chatId = platformWid(requireBaileysGroupJid(rawGroupJid));
  const title = typeof group.attrs.subject === 'string' && group.attrs.subject.trim()
    ? group.attrs.subject
    : input.fallbackTitle;
  return {
    chatId,
    title,
    ...(input.description ? { description: input.description } : {})
  };
}

function createdCommunityCandidateGroupResult(
  result: CommunityCandidateCreateResult,
  fallbackTitle: string
): CreatedGroup {
  const outcome = result.creatorOutcome;
  const inviteEvidence = outcome.invite ?? outcome.addRequest;
  return {
    chatId: platformWid(result.groupJid),
    title: result.subject || fallbackTitle,
    participants: {
      [outcome.requestedJid]: {
        ...(outcome.errorCode !== null ? { statusCode: outcome.errorCode } : {}),
        ...(!outcome.acceptedAtCreation
          ? {
              message: outcome.errorCode === null
                ? 'WhatsApp group-create returned no correlated initiating-creator row.'
                : `WhatsApp group-create returned initiating-creator status ${outcome.errorCode}` +
                  `${inviteEvidence ? ' with pending invite evidence.' : '.'}`
            }
          : {}),
        isGroupCreator: false,
        // Raw invite/add_request evidence is not proof that an invite was
        // delivered. Only the durable whatsmeow reconciliation may set this.
        isInviteV4Sent: false
      }
    }
  };
}

function createdCommunityCandidateGroupResultFromEnvelope(
  envelope: CommunityCandidateCreatedEnvelope,
  fallbackTitle: string,
  creatorEvidence: GroupParticipantIdentityEvidence
): CreatedGroup {
  return {
    chatId: platformWid(envelope.groupJid),
    title: envelope.subject || fallbackTitle,
    participants: {
      [creatorEvidence.providerTargets.baileys]: {
        message:
          'WhatsApp returned an exact community subgroup, but its initiating-creator result could not be validated.',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'initial_create_missing'
      }
    }
  };
}

function withMissingCommunitySubgroupCreator(
  created: CreatedGroup,
  creatorEvidence: GroupParticipantIdentityEvidence
): CreatedGroup {
  const creatorJid = creatorEvidence.providerTargets.baileys;
  return {
    ...created,
    participants: {
      ...created.participants,
      [creatorJid]: {
        ...created.participants[creatorJid],
        message:
          'WhatsApp created the community subgroup but fresh metadata did not confirm the initiating creator as a member; creator reconciliation is required.',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'initial_create_missing'
      }
    }
  };
}

function withConfirmedCommunitySubgroupCreator(
  created: CreatedGroup,
  creatorEvidence: GroupParticipantIdentityEvidence
): CreatedGroup {
  const creatorJid = creatorEvidence.providerTargets.baileys;
  const rawOutcome = created.participants[creatorJid];
  return {
    ...created,
    participants: {
      ...created.participants,
      [creatorJid]: {
        statusCode: rawOutcome?.statusCode === 429 ? 429 : 200,
        message: rawOutcome?.message
          ? `Fresh group metadata confirmed the initiating creator as a member. Raw create outcome: ${rawOutcome.message}`
          : 'Fresh group metadata confirmed the initiating creator as a member.',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'membership_confirmed'
      }
    }
  };
}

function withPendingCommunitySubgroupCreatorVerification(
  created: CreatedGroup,
  creatorEvidence: GroupParticipantIdentityEvidence
): CreatedGroup {
  const creatorJid = creatorEvidence.providerTargets.baileys;
  const rawOutcome = created.participants[creatorJid];
  return {
    ...created,
    participants: {
      ...created.participants,
      [creatorJid]: {
        ...rawOutcome,
        message: rawOutcome?.message
          ? `Fresh initiating-creator membership verification did not complete. Raw create outcome: ${rawOutcome.message}`
          : 'Fresh initiating-creator membership verification did not complete.',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'technical_retry_pending'
      }
    }
  };
}

function communitySubgroupCandidateResult(
  created: CreatedGroup,
  parentCommunityJid: string,
  creatorEvidence: GroupParticipantIdentityEvidence
): CreatedCommunitySubgroupCandidate {
  return {
    ...created,
    intendedParentCommunityJid: platformWid(parentCommunityJid),
    requiredCreator: {
      identityId: creatorEvidence.identityId,
      participantWid: creatorEvidence.providerTargets.baileys,
      evidenceDigest: creatorEvidence.evidenceDigest
    }
  };
}

function communityMutationLedgerKey(childGroupJid: string, parentCommunityJid: string): string {
  return `${platformWid(parentCommunityJid)}:${platformWid(childGroupJid)}`;
}

function communityLinkObservationMatches(
  state: BaileysCommunityLinkObservationState,
  operation: CommunityMutationOperation
): boolean {
  return operation === 'link' ? state === 'linked' : state === 'unlinked';
}

function oppositeCommunityMutation(
  operation: CommunityMutationOperation
): CommunityMutationOperation {
  return operation === 'link' ? 'unlink' : 'link';
}

function communityMutationDisposition(
  entry: BaileysCommunityMutationLedgerEntry
): TransportCommunityLinkMutationDisposition {
  return entry.lastMutationOutcome === 'not_attempted'
    || entry.lastMutationOutcome === 'rejected'
    ? 'not_attempted'
    : entry.lastMutationOutcome === 'acknowledged'
      ? 'acknowledged'
      : 'outcome_unknown';
}

function parseCommunityMutationLedgerFile(value: unknown): BaileysCommunityMutationLedgerEntry[] {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.entries)) {
    throw new TransportProviderUnavailableError(
      'baileys',
      'The durable Community mutation ledger has an invalid format.'
    );
  }
  const entries: BaileysCommunityMutationLedgerEntry[] = [];
  const keys = new Set<string>();
  for (const valueEntry of value.entries) {
    if (
      !isRecord(valueEntry) ||
      (valueEntry.operation !== 'link' && valueEntry.operation !== 'unlink') ||
      !isBaileysCommunityMutationLedgerState(valueEntry.state) ||
      !isBaileysCommunityMutationOutcome(valueEntry.lastMutationOutcome) ||
      (valueEntry.readbackOnly !== undefined && valueEntry.readbackOnly !== true) ||
      (valueEntry.hidden !== undefined && (valueEntry.hidden !== true || valueEntry.operation !== 'link')) ||
      (valueEntry.readbackOnly === true && (
        valueEntry.operation !== 'link' ||
        valueEntry.mutationEpoch !== BAILEYS_COMMUNITY_MUTATION_MAX_EPOCHS ||
        valueEntry.state === 'pending' ||
        valueEntry.state === 'mutation_allowed'
      )) ||
      typeof valueEntry.childGroupJid !== 'string' ||
      typeof valueEntry.parentCommunityJid !== 'string' ||
      !isIntegerInRange(valueEntry.mutationEpoch, 0, BAILEYS_COMMUNITY_MUTATION_MAX_EPOCHS) ||
      !isIntegerInRange(
        valueEntry.observationCount,
        0,
        BAILEYS_COMMUNITY_VERIFY_ONLY_MAX_OBSERVATIONS
      ) ||
      !isIntegerInRange(
        valueEntry.negativeObservationCount,
        0,
        BAILEYS_COMMUNITY_STABLE_NEGATIVE_OBSERVATIONS
      ) ||
      typeof valueEntry.recordedAt !== 'string' ||
      !Number.isFinite(Date.parse(valueEntry.recordedAt))
    ) {
      throw new TransportProviderUnavailableError(
        'baileys',
        'The durable Community mutation ledger contains an invalid entry.'
      );
    }
    const readbackOnly = valueEntry.readbackOnly === true || (
      valueEntry.operation === 'link' &&
      valueEntry.mutationEpoch === BAILEYS_COMMUNITY_MUTATION_MAX_EPOCHS &&
      valueEntry.lastMutationOutcome === 'not_attempted'
    );
    const childGroupJid = requireBaileysGroupJid(valueEntry.childGroupJid);
    const parentCommunityJid = requireBaileysGroupJid(valueEntry.parentCommunityJid);
    const key = communityMutationLedgerKey(childGroupJid, parentCommunityJid);
    if (keys.has(key)) {
      throw new TransportProviderUnavailableError(
        'baileys',
        `The durable Community mutation ledger contains duplicate entry ${key}.`
      );
    }
    keys.add(key);
    entries.push({
      operation: valueEntry.operation,
      ...(valueEntry.hidden === true ? { hidden: true } : {}),
      childGroupJid,
      parentCommunityJid,
      state: valueEntry.state,
      mutationEpoch: valueEntry.mutationEpoch,
      observationCount: valueEntry.observationCount,
      negativeObservationCount: valueEntry.negativeObservationCount,
      lastMutationOutcome: valueEntry.lastMutationOutcome,
      ...(readbackOnly ? { readbackOnly: true as const } : {}),
      recordedAt: valueEntry.recordedAt
    });
  }
  return entries;
}

function isBaileysCommunityMutationLedgerState(
  value: unknown
): value is BaileysCommunityMutationLedgerState {
  return value === 'pending' ||
    value === 'verify_only' ||
    value === 'mutation_allowed' ||
    value === 'operator_required';
}

function isBaileysCommunityMutationOutcome(
  value: unknown
): value is BaileysCommunityMutationOutcome {
  return value === 'not_attempted' ||
    value === 'pending' ||
    value === 'acknowledged' ||
    value === 'rejected' ||
    value === 'rate_overlimit' ||
    value === 'outcome_unknown';
}

function isIntegerInRange(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= minimum &&
    value <= maximum;
}

async function loadBaileys(): Promise<BaileysModule> {
  loadedBaileys ??= nativeImport<BaileysModule>('@whiskeysockets/baileys');
  return loadedBaileys;
}

async function loadConfiguredBaileysPasskeySigner(modulePath: string | undefined): Promise<BaileysPasskeyAssertionSigner | undefined> {
  const trimmed = modulePath?.trim();
  if (!trimmed) {
    return undefined;
  }
  let loaded = loadedPasskeySigners.get(trimmed);
  if (!loaded) {
    loaded = nativeImport<unknown>(passkeySignerModuleSpecifier(trimmed)).then(resolvePasskeySignerExport);
    loadedPasskeySigners.set(trimmed, loaded);
  }
  return loaded;
}

function passkeySignerModuleSpecifier(modulePath: string): string {
  if (isAbsolute(modulePath) || modulePath.startsWith('.')) {
    return pathToFileURL(resolve(modulePath)).href;
  }
  return modulePath;
}

function resolvePasskeySignerExport(loaded: unknown): BaileysPasskeyAssertionSigner {
  const record = loaded && typeof loaded === 'object' ? loaded as Record<string, unknown> : undefined;
  const candidate = typeof loaded === 'function'
    ? loaded
    : typeof record?.default === 'function'
      ? record.default
      : typeof record?.signPasskeyAssertion === 'function'
        ? record.signPasskeyAssertion
        : typeof record?.signer === 'function'
          ? record.signer
          : undefined;
  if (!candidate) {
    throw new Error('WA_BAILEYS_PASSKEY_SIGNER_MODULE must export a function as default, signPasskeyAssertion, or signer.');
  }
  return candidate as BaileysPasskeyAssertionSigner;
}

async function latestBaileysWebVersion(baileys: BaileysModule): Promise<WAVersion | undefined> {
  if (typeof baileys.fetchLatestWaWebVersion !== 'function') {
    return undefined;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), BAILEYS_VERSION_FETCH_TIMEOUT_MS);
  if (typeof timeout === 'object' && typeof timeout.unref === 'function') {
    timeout.unref();
  }
  try {
    const result = await baileys.fetchLatestWaWebVersion({ signal: controller.signal });
    if (!result.isLatest && result.error) {
      logger.warn({
        error: result.error,
        version: result.version.join('.')
      }, 'Unable to fetch latest WhatsApp Web version for Baileys; using bundled Baileys version');
    }
    return result.version;
  } catch (error) {
    logger.warn({ error }, 'Unable to fetch latest WhatsApp Web version for Baileys; using bundled Baileys version');
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

function baileysPairingUpdateMessage(update: BaileysPairingUpdate): string {
  switch (update.state) {
    case 'challenge-received':
      return update.challengeType === 'passkey'
        ? `Baileys pairing received an incomplete passkey challenge: missing ${update.missingFields.join(', ') || 'required fields'}.`
        : `Baileys pairing received an unsupported challenge${update.stage ? ` at ${update.stage}` : ''}.`;
    case 'awaiting-passkey-verification':
      if (!update.hasSigner) {
        return 'Baileys pairing requires passkey verification, but WA_BAILEYS_PASSKEY_SIGNER_MODULE is not configured.';
      }
      return 'Baileys pairing is waiting for passkey verification.';
    case 'passkey-prologue-sent':
      return 'Baileys passkey prologue was sent; waiting for WhatsApp verification.';
    case 'passkey-verification-code':
      return `Baileys passkey verification code ${update.code} is waiting for operator confirmation.`;
    case 'verification-complete':
      return 'Baileys passkey verification completed; waiting for WhatsApp to finish linking.';
    case 'failed':
      return `Baileys passkey pairing failed: ${errorMessage(update.error)}`;
  }
}

function baileysMessageObservationKind(
  event: BaileysEventMap['messages.upsert']
): 'content' | 'update' {
  // Baileys documents `notify` as a newly received online message. `append`
  // events belong to chat history, while a requestId identifies a recovered
  // replacement fetched from the phone. Neither may enter live command routing.
  return event.type === 'notify' && !event.requestId ? 'content' : 'update';
}

function normalizeBaileysMessage(message: WAMessage, currentBotWid: string | undefined): NormalizedMessage {
  const chatId = platformWid(message.key.remoteJid ?? '');
  const sender = platformWid(message.key.participant ?? (message.key.fromMe ? currentBotWid ?? '' : message.key.remoteJid ?? ''));
  const id = serializedIdFromMessageKey(message.key) ?? `${chatId}:${messageTimestampMs(message)}`;
  const content = unwrapMessage(message.message);
  const type = content ? Object.keys(content)[0] ?? 'unknown' : 'unknown';
  const body = messageBody(content);
  const media = mediaMetadata(content);
  const replyTo = normalizedReply(content, chatId, currentBotWid);
  const mentionedWids = mentionedJids(content).map(platformWid).filter(Boolean);
  const reaction = normalizedReaction(content);
  return {
    id,
    chatId,
    authorWid: sender || chatId,
    senderWid: sender || chatId,
    fromMe: Boolean(message.key.fromMe),
    timestamp: new Date(messageTimestampMs(message)),
    type,
    body,
    hasMedia: Boolean(media),
    ...(media ? { media, mediaMimeType: media.mimeType } : {}),
    links: extractMessageLinks(body),
    ...(replyTo ? { replyTo } : {}),
    mentions: normalizedMentions(body, mentionedWids),
    ...(reaction ? { reaction } : {}),
    context: inferChatContext(chatId),
    transportProviderId: 'baileys',
    raw: message
  };
}

function unwrapMessage(message: proto.IMessage | null | undefined): proto.IMessage | undefined {
  const container = message?.ephemeralMessage?.message ?? message?.viewOnceMessage?.message ?? message?.viewOnceMessageV2?.message ?? message;
  return container ?? undefined;
}

function messageBody(message: proto.IMessage | undefined): string {
  if (!message) {
    return '';
  }
  return message.conversation ??
    message.extendedTextMessage?.text ??
    message.imageMessage?.caption ??
    message.videoMessage?.caption ??
    message.documentMessage?.caption ??
    message.pollCreationMessage?.name ??
    message.pollCreationMessageV2?.name ??
    message.pollCreationMessageV3?.name ??
    message.eventMessage?.name ??
    message.reactionMessage?.text ??
    '';
}

function mediaMetadata(message: proto.IMessage | undefined): NormalizedMessage['media'] | undefined {
  const media = mediaContent(message);
  if (!media) {
    return undefined;
  }
  return {
    ...(media.filename ? { filename: media.filename } : {}),
    mimeType: media.mimeType,
    ...(media.sizeBytes !== undefined ? { sizeBytes: media.sizeBytes } : {}),
    ...(media.width !== undefined ? { width: media.width } : {}),
    ...(media.height !== undefined ? { height: media.height } : {}),
    ...(media.durationSeconds !== undefined ? { durationSeconds: media.durationSeconds } : {})
  };
}

function mediaContent(message: proto.IMessage | undefined): {
  kind: 'image' | 'video' | 'audio' | 'document' | 'sticker';
  content: unknown;
  mimeType: string;
  filename?: string | undefined;
  sizeBytes?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  durationSeconds?: number | undefined;
} | undefined {
  const content = unwrapMessage(message);
  if (content?.imageMessage) {
    return mediaRecord('image', content.imageMessage, content.imageMessage.mimetype, undefined, content.imageMessage.fileLength, content.imageMessage.width, content.imageMessage.height);
  }
  if (content?.videoMessage) {
    return mediaRecord('video', content.videoMessage, content.videoMessage.mimetype, undefined, content.videoMessage.fileLength, content.videoMessage.width, content.videoMessage.height, content.videoMessage.seconds);
  }
  if (content?.audioMessage) {
    return mediaRecord('audio', content.audioMessage, content.audioMessage.mimetype, undefined, content.audioMessage.fileLength, undefined, undefined, content.audioMessage.seconds);
  }
  if (content?.documentMessage) {
    return mediaRecord('document', content.documentMessage, content.documentMessage.mimetype, content.documentMessage.fileName, content.documentMessage.fileLength);
  }
  if (content?.stickerMessage) {
    return mediaRecord('sticker', content.stickerMessage, content.stickerMessage.mimetype, undefined, content.stickerMessage.fileLength, content.stickerMessage.width, content.stickerMessage.height);
  }
  return undefined;
}

function mediaRecord(
  kind: 'image' | 'video' | 'audio' | 'document' | 'sticker',
  content: unknown,
  mimeType: string | null | undefined,
  filename?: string | null | undefined,
  size?: number | LongLike | null | undefined,
  width?: number | null | undefined,
  height?: number | null | undefined,
  seconds?: number | null | undefined
): ReturnType<typeof mediaContent> {
  return {
    kind,
    content,
    mimeType: mimeType ?? 'application/octet-stream',
    ...(filename ? { filename } : {}),
    ...(longToNumber(size) !== undefined ? { sizeBytes: longToNumber(size) } : {}),
    ...(typeof width === 'number' ? { width } : {}),
    ...(typeof height === 'number' ? { height } : {}),
    ...(typeof seconds === 'number' ? { durationSeconds: seconds } : {})
  };
}

function mentionedJids(message: proto.IMessage | undefined): string[] {
  const context = messageContextInfo(message);
  return context?.mentionedJid ?? [];
}

function normalizedMentions(body: string, wids: string[]): NormalizedMessage['mentions'] {
  return [...new Set(wids)].flatMap((wid) => {
    const local = wid.split('@', 1)[0]?.split(':', 1)[0]?.trim() ?? '';
    const token = local ? `@${local}` : '';
    const mentions: NormalizedMessage['mentions'] = [];
    let offset = 0;
    while (token && offset <= body.length) {
      const start = body.indexOf(token, offset);
      if (start < 0) break;
      mentions.push({
        wid,
        token,
        start: Array.from(body.slice(0, start)).length,
        length: Array.from(token).length
      });
      offset = start + token.length;
    }
    return mentions.length > 0 ? mentions : [{ wid, token }];
  }).sort((left, right) => (left.start ?? Number.MAX_SAFE_INTEGER) - (right.start ?? Number.MAX_SAFE_INTEGER));
}

function quotedMessageId(message: proto.IMessage | undefined, chatId: string, currentBotWid: string | undefined): string | undefined {
  const context = messageContextInfo(message);
  const stanzaId = context?.stanzaId;
  if (!stanzaId) {
    return undefined;
  }
  return serializeWhatsAppMessageKey({
    fromMe: platformWid(context?.participant ?? '') === currentBotWid,
    remoteChatId: platformWid(context?.remoteJid ?? chatId),
    stanzaId,
    ...(context?.participant ? { participantWid: platformWid(context.participant) } : {})
  });
}

function normalizedReply(
  message: proto.IMessage | undefined,
  chatId: string,
  currentBotWid: string | undefined
): NormalizedMessage['replyTo'] | undefined {
  const messageId = quotedMessageId(message, chatId, currentBotWid);
  if (!messageId) {
    return undefined;
  }
  const context = messageContextInfo(message);
  const quoted = context?.quotedMessage ?? undefined;
  if (!quoted) {
    return { messageId };
  }
  const media = mediaMetadata(quoted);
  return {
    messageId,
    snapshot: {
      ...(context?.participant ? { authorWid: platformWid(context.participant) } : {}),
      type: Object.keys(quoted)[0] ?? 'unknown',
      body: messageBody(quoted),
      hasMedia: Boolean(media),
      ...(media ? { media } : {})
    }
  };
}

function normalizedReaction(message: proto.IMessage | undefined): NormalizedMessage['reaction'] | undefined {
  const reaction = message?.reactionMessage;
  const targetMessageId = serializedIdFromMessageKey(reaction?.key);
  if (!reaction || !targetMessageId) {
    return undefined;
  }
  const emoji = reaction.text?.trim() ?? '';
  const senderTimestamp = longToNumber(reaction.senderTimestampMs);
  return {
    targetMessageId,
    emoji,
    removed: emoji === '',
    ...(senderTimestamp !== undefined ? { senderTimestamp: new Date(senderTimestamp) } : {})
  };
}

function messageContextInfo(message: proto.IMessage | undefined) {
  return message?.extendedTextMessage?.contextInfo ??
    message?.imageMessage?.contextInfo ??
    message?.videoMessage?.contextInfo ??
    message?.documentMessage?.contextInfo ??
    message?.audioMessage?.contextInfo ??
    message?.stickerMessage?.contextInfo;
}

function outboundResultFromMessage(message: WAMessage): OutboundSendResult {
  const messageId = serializedIdFromMessageKey(message.key);
  return {
    ...(messageId ? { messageId } : {}),
    ...(message.key.remoteJid ? { remoteChatId: platformWid(message.key.remoteJid) } : {})
  };
}

function serializedIdFromMessageKey(key: WAMessageKey | null | undefined): string | undefined {
  if (!key?.remoteJid || !key.id) {
    return undefined;
  }
  return serializeWhatsAppMessageKey({
    fromMe: Boolean(key.fromMe),
    remoteChatId: platformWid(key.remoteJid),
    stanzaId: key.id,
    ...(key.participant ? { participantWid: platformWid(key.participant) } : {})
  });
}

function messageKeyFromSerializedId(messageId: string): WAMessageKey {
  const parts = /^(true|false)_([^_]+)_([^_]+)(?:_(.+))?$/.exec(messageId);
  if (!parts?.[2] || !parts[3]) {
    throw new Error(`Invalid serialized WhatsApp message id: ${messageId}`);
  }
  return {
    fromMe: parts[1] === 'true',
    remoteJid: requireBaileysJid(parts[2]),
    id: parts[3],
    ...(parts[4] ? { participant: requireBaileysJid(parts[4]) } : {})
  };
}

function quotedMessageForOptions(options: SendTextOptions | undefined, messages: Map<string, WAMessage>): WAMessage | undefined {
  const quotedMessageId = quotedMessageIdFromQuotePolicy(options?.quotePolicy) ?? options?.quotedMessageId;
  if (!quotedMessageId) {
    return undefined;
  }
  const quoted = messages.get(quotedMessageId);
  if (!quoted && options?.quotePolicy?.mode === 'required') {
    throw new Error(`Required quoted message ${quotedMessageId} is not available in the Baileys message store.`);
  }
  return quoted;
}

function votesFromPollUpdates(pollMessage: WAMessage, updates: readonly proto.IPollUpdate[], currentBotWid: string | undefined): PollVoteEvent[] {
  const pollWaMsgId = serializedIdFromMessageKey(pollMessage.key);
  if (!pollWaMsgId) {
    return [];
  }
  const optionByHash = pollOptionHashMap(pollMessage.message);
  return updates.flatMap((update) => {
    const sourceWaMsgId = serializedIdFromMessageKey(update.pollUpdateMessageKey ?? {});
    const voterWid = platformWid(update.pollUpdateMessageKey?.participant ?? update.pollUpdateMessageKey?.remoteJid ?? '');
    if (!sourceWaMsgId || !voterWid) {
      return [];
    }
    const selectedOptions = (update.vote?.selectedOptions ?? []).map((hash, index) => {
      const id = Buffer.from(hash).toString('hex');
      const name = optionByHash.get(Buffer.from(hash).toString()) ?? optionByHash.get(id) ?? undefined;
      return {
        id,
        ...(name ? { name } : {}),
        number: optionNumber(name, index)
      } satisfies PollVoteSelection;
    });
    return [{
      sourceWaMsgId,
      pollWaMsgId,
      ...(pollMessage.key.remoteJid ? { pollChatId: platformWid(pollMessage.key.remoteJid) } : {}),
      voterWid,
      fromMe: voterWid === currentBotWid,
      selectedOptions,
      selectedOptionIds: selectedOptions.flatMap((option) => option.id ? [option.id] : []),
      selectedOptionNames: selectedOptions.flatMap((option) => option.name ? [option.name] : []),
      selectedOptionNumbers: selectedOptions.flatMap((option) => typeof option.number === 'number' ? [option.number] : []),
      ...(longToNumber(update.senderTimestampMs ?? update.serverTimestampMs) !== undefined
        ? { interactedAt: new Date(longToNumber(update.senderTimestampMs ?? update.serverTimestampMs) ?? Date.now()) }
        : {})
    }];
  });
}

function pollOptionHashMap(message: proto.IMessage | null | undefined): Map<string, string> {
  const options = unwrapMessage(message)?.pollCreationMessage?.options ??
    unwrapMessage(message)?.pollCreationMessageV2?.options ??
    unwrapMessage(message)?.pollCreationMessageV3?.options ??
    [];
  const map = new Map<string, string>();
  for (const option of options) {
    if (!option.optionName) {
      continue;
    }
    for (const key of pollOptionLookupKeys(option.optionName)) {
      map.set(key, option.optionName);
    }
  }
  return map;
}

function pollOptionLookupKeys(optionName: string): string[] {
  const digest = createHash('sha256').update(Buffer.from(optionName)).digest();
  return [optionName, digest.toString(), digest.toString('hex')];
}

function optionNumber(name: string | undefined, index: number): number {
  const match = pollOptionNumberPattern.exec(name ?? '');
  return match?.[1] ? Number(match[1]) : index + 1;
}

function normalizeParticipantChange(event: BaileysEventMap['group-participants.update']): NormalizedParticipantChangeEvent {
  const timestamp = new Date();
  return {
    id: `${platformWid(event.id)}:${event.action}:${event.participants.map((participant) => platformWid(participant.id)).join(',')}:${Math.floor(timestamp.getTime() / 1000)}`,
    chatId: platformWid(event.id),
    actorWid: platformWid(event.author),
    affectedWids: event.participants.map((participant) => platformWid(participant.id)).filter(Boolean),
    action: participantAction(event.action),
    timestamp,
    raw: event
  };
}

function participantAction(action: string): NormalizedParticipantChangeEvent['action'] {
  if (action === 'add') return 'add';
  if (action === 'remove') return 'remove';
  if (action === 'promote') return 'promote';
  if (action === 'demote') return 'demote';
  return 'unknown';
}

function platformWid(jid: string | null | undefined): string {
  const trimmed = String(jid ?? '').trim();
  if (!trimmed) {
    return '';
  }
  const withoutDevice = trimmed
    .replace(/^(\d+):\d+@s\.whatsapp\.net$/i, '$1@s.whatsapp.net')
    .replace(/^(\d+):\d+@lid$/i, '$1@lid');
  return withoutDevice;
}

function observedBaileysJid(jid: string | null | undefined): string {
  return String(jid ?? '').trim()
    .replace(/^(\d+):\d+@s\.whatsapp\.net$/i, '$1@s.whatsapp.net')
    .replace(/^(\d+):\d+@lid$/i, '$1@lid');
}

function requireBaileysJid(wid: string): string {
  const normalized = String(wid).trim();
  if (normalized.endsWith('@c.us')) {
    throw new Error('Baileys received a non-authoritative @c.us address. Route identity addresses through IdentityAddressService.');
  }
  return normalized;
}

function requireBaileysGroupJid(wid: string): string {
  const normalized = requireBaileysJid(wid);
  if (!/^[^@:\s]+@g\.us$/.test(normalized)) {
    throw new Error(`The community mutation requires an exact @g.us JID, received ${normalized || wid}.`);
  }
  return normalized;
}

function requireBaileysGroupParticipantJid(wid: string): string {
  const normalized = String(wid).trim();
  if (!/^\d+@s\.whatsapp\.net$/i.test(normalized)) {
    throw new Error(
      `Baileys group participant ${normalized || wid} is not an authoritative PN JID. ` +
      'Resolve group participant addresses through IdentityAddressService.'
    );
  }
  return normalized;
}

function requireBaileysPendingInviteParticipantJid(wid: string): string {
  const normalized = observedBaileysJid(wid);
  if (!/^\d+@(s\.whatsapp\.net|lid)$/i.test(normalized)) {
    throw new Error(
      `Baileys pending invite-v4 participant ${normalized || wid} is not an exact numeric user JID. ` +
      'Pass only the authoritative JID captured from the invite-v4 outcome.'
    );
  }
  return normalized;
}

function communitySubgroupPreCreateError(input: {
  title: string;
  participantCount: number;
  parentCommunityJid: string;
  phase: 'validate_request' | 'require_provider' | 'validate_parent' | 'group_create';
  certainty: 'not_created' | 'unknown';
  error: unknown;
}): TransportCommunitySubgroupPreCreateError {
  const statusCode = baileysIqErrorCode(input.error) ?? baileysDisconnectStatusCode(input.error);
  const serverError = errorMessage(input.error).trim();
  const cause = normalizeBaileysRateLimitCause(
    'createCommunitySubgroupCandidate',
    input.error,
    input.phase !== 'group_create'
      ? 'not_attempted'
      : input.certainty === 'not_created'
        ? 'rejected'
        : 'unknown'
  );
  return new TransportCommunitySubgroupPreCreateError(
    'baileys',
    input.parentCommunityJid,
    input.certainty,
    {
      phase: input.phase,
      title: input.title,
      participantCount: input.participantCount,
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(serverError ? { serverError } : {})
    },
    cause
  );
}

function isDefinitiveGroupCreateRejection(error: unknown): boolean {
  const statusCode = baileysIqErrorCode(error);
  return statusCode === 400 || statusCode === 429;
}

type BaileysParticipantMutationMethod =
  | 'addParticipant'
  | 'removeParticipant'
  | 'promoteParticipant'
  | 'demoteParticipant'
  | 'approveMembershipRequest'
  | 'rejectMembershipRequest';

function baileysParticipantMutationMethod(
  action: 'add' | 'remove' | 'promote' | 'demote'
): BaileysParticipantMutationMethod {
  switch (action) {
    case 'add':
      return 'addParticipant';
    case 'remove':
      return 'removeParticipant';
    case 'promote':
      return 'promoteParticipant';
    case 'demote':
      return 'demoteParticipant';
  }
}

function validateBaileysParticipantMutationResults(
  method: BaileysParticipantMutationMethod,
  results: Array<{ status?: string | number | undefined }>,
  expectedResultCount: number,
  keepRefusals = false
): void {
  if (results.length !== expectedResultCount) {
    throw new Error(
      `Baileys returned ${results.length} participant result rows for ` +
      `${expectedResultCount} requested participants in ${method}.`
    );
  }
  const statuses = results.map((result) => ({
    result,
    statusCode: baileysParticipantResultStatusCode(result.status)
  }));
  const rateLimited = statuses.find(({ statusCode }) => statusCode === 429);
  if (rateLimited) {
    throw baileysParticipantRateLimitError(method, rateLimited.result);
  }
  const malformed = statuses.find(({ statusCode }) => statusCode === undefined);
  if (malformed) {
    throw new Error(`Baileys returned an invalid participant result for ${method}.`);
  }
  const rejected = statuses.find(({ statusCode }) => statusCode !== 200);
  if (rejected && !keepRefusals) {
    throw new Error(
      `WhatsApp rejected ${method} with status ${rejected.statusCode}.`
    );
  }
}

function baileysParticipantResultStatusCode(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function baileysParticipantRateLimitError(
  method: BaileysParticipantMutationMethod,
  cause: unknown
): TransportRateLimitError {
  return new TransportRateLimitError({
    providerId: 'baileys',
    method,
    source: 'provider',
    outcome: 'rejected',
    cause
  });
}

function normalizeBaileysRateLimitCause(
  method: string,
  error: unknown,
  outcome: TransportRateLimitOutcome
): unknown {
  return normalizeStructuredTransportRateLimitError(error, {
    providerId: 'baileys',
    method,
    outcome
  });
}

function baileysIqErrorCode(error: unknown): number | undefined {
  return isRecord(error) && error.isBoom === true && typeof error.data === 'number'
    ? error.data
    : undefined;
}

async function baileysAuthRegistrationStatus(authPath: string): Promise<'registered' | 'unregistered' | 'missing' | 'invalid'> {
  try {
    const creds = JSON.parse(await readFile(join(authPath, 'creds.json'), 'utf8')) as unknown;
    if (!isRecord(creds)) {
      return 'invalid';
    }
    return creds.registered === true ? 'registered' : 'unregistered';
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return 'missing';
    }
    return 'invalid';
  }
}

function isConnectionClosedError(error: unknown): boolean {
  const message = error instanceof Error
    ? error.message
    : isRecord(error) && typeof error.message === 'string'
      ? error.message
      : String(error);
  return /connection closed/i.test(message);
}

function baileysDisconnectStatusCode(error: unknown): number | undefined {
  return isRecord(error) && isRecord(error.output) && typeof error.output.statusCode === 'number'
    ? error.output.statusCode
    : isRecord(error) && typeof error.statusCode === 'number'
      ? error.statusCode
      : undefined;
}

function baileysReconnectDelayMs(attempt: number): number {
  if (attempt <= 1) {
    return 0;
  }
  return Math.min(
    BAILEYS_RECONNECT_BASE_DELAY_MS * (2 ** Math.min(attempt - 2, 16)),
    BAILEYS_RECONNECT_MAX_DELAY_MS
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function latestMessage(messages: readonly WAMessage[]): WAMessage | undefined {
  return [...messages].sort((left, right) => messageTimestampMs(right) - messageTimestampMs(left))[0];
}

function messageTimestampMs(message: WAMessage): number {
  const raw = longToNumber(message.messageTimestamp) ?? Date.now() / 1000;
  return raw > 10_000_000_000 ? raw : raw * 1000;
}

type LongLike = number | { toNumber(): number } | { low: number; high: number; unsigned?: boolean };

function longToNumber(value: LongLike | null | undefined): number | undefined {
  if (typeof value === 'number') {
    return value;
  }
  if (value && typeof (value as { toNumber?: unknown }).toNumber === 'function') {
    return (value as { toNumber(): number }).toNumber();
  }
  if (value && typeof (value as { low?: unknown }).low === 'number' && typeof (value as { high?: unknown }).high === 'number') {
    const record = value as { low: number; high: number; unsigned?: boolean };
    return record.high * 0x100000000 + (record.low >>> 0);
  }
  return undefined;
}

function cleanDisplayName(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}
