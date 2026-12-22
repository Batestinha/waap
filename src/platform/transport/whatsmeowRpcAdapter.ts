import { archiveMessageContentSchema } from './archiveMessageContent';
import { chatPresenceSchema, chatOrganizationActionSchema, chatOrganizationSnapshotSchema, chatReceiptSchema, chatStateObservationSchema, groupMessageSentSchema, messageStarSchema, type ChatStateObserver } from './chatStateEvents';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { companionRoutingRequired, type CompanionBinding } from '../whatsapp/companion';
import { splitTemplateTransportText } from '../templates/resolvedMessage';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { AppConfig } from '../config/runtimeConfig';
import {
  groupParticipantIdentityEvidenceSchema,
  type GroupParticipantIdentityEvidence
} from '../identity/groupParticipantIdentityEvidence';
import type { IdentityAddressService } from '../identity/identityAddressService';
import { logger } from '../logging/logger';
import { NativeGroupMutationPacer } from './nativeGroupMutationPacer';
import { CommunityOperations } from './protocol/communityOperations';
import { daemonCommunityMutationLedgerStore } from './protocol/communityLedgerStores';
import { createBridgeProtocolSocket, type BridgeIqResponse } from './protocol/bridgeProtocolSocket';
import { jidNormalizedUser } from './protocol/protocolNode';
import type { ProtocolSocket } from './protocol/protocolSocket';
import { readBusinessCatalog } from './protocol/businessCatalog';
import {
  groupHistoryMessageCount,
  skippedGroupHistoryBundle,
  type ArchivedGroupHistoryMessage,
  type GroupHistoryArchiveCoverage,
  type GroupHistoryMessageSources,
  type ReadArchivedGroupHistory,
  type SendGroupHistoryBundleOptions,
  type SendGroupHistoryBundleResult,
  type SendGroupHistoryBundleSkipReason
} from './groupHistoryBundle';
import { normalizePairingPhoneNumber } from './clientFactory';
import { acceptedPairingCode } from './pairingCode';
import { assertStickerSendable, whatsappOutboundMimeType } from './mediaMimeType';
import { conformStickerForPack } from './stickerPackConformance';
import { contactCardVcards } from './contactCards';
import {
  formatPrivateDeliveryFallbackText,
  normalizePrivateDeliveryFallback
} from './privateDeliveryFallback';
import { qrCodeMatrix } from './qrCodeMatrix';
import { preparePollContent } from './pollContract';
import type {
  AddParticipantsWithHistoryOptions,
  AddParticipantsWithHistoryResult,
  AddParticipantWithHistoryResult,
  AddParticipantResult,
  GroupHistoryMessageCount,
  RequiredGroupCreatorAddResult,
  RequiredGroupCreatorAddClaim,
  RequiredGroupCreatorAddClaimMode,
  ArchiveShadowDeleteInput,
  ArchiveShadowMutationResult,
  ArchiveRecoveryMessagePage,
  ChatMessageFetchOptions,
  ChatHistoryArchiveReadback,
  ChatHistoryPreparationOptions,
  ChatHistoryPreparationResult,
  ChatHistorySyncSeedMessage,
  CommunityLinkedGroup,
  CommunityPendingInviteV4ClearResult,
  CommunityGroupSuggestion,
  CommunityGroupSuggestionRejectionResult,
  CommunitySubgroupLinkOptions,
  CommunitySubgroupLinkProbe,
  CommunitySubgroupLinkRearmResult,
  CommunitySuggestionOperation,
  CreateCommunityOptions,
  CreatedCommunity,
  CreatedCommunitySubgroupCandidate,
  CreatedGroup,
  CreateGroupOptions,
  DownloadMediaToFileOptions,
  DownloadMediaToFileResult,
  DownloadedMedia,
  ProfilePictureResult,
  DownloadedMediaFile,
  GroupCapabilities,
  GroupControlReadOptions,
  GroupMetadataSnapshot,
  GroupParticipant,
  GroupParticipantSnapshot,
  GroupParticipantSnapshotOptions,
  GroupSettingsPatch,
  GroupSettingsReconciliationResult,
  KnownContact,
  KnownChat,
  KnownGroup,
  NativeChatSettingsOperation,
  NativeGroupSettingsOperation,
  NormalizedMessage,
  NormalizedParticipantChangeEvent,
  ObjectStateUpdate,
  ObjectStateEventMutationResult,
  ObjectStateEventReadback,
  OutboundAddressMode,
  OutboundSendAttempt,
  OutboundSendResult,
  PendingInviteV4ProviderEvidence,
  PollSendReceipt,
  PollSendReceiptOptions,
  PollVoteEvent,
  PollVoteReadback,
  PollVoteReadbackOptions,
  PollVoteSnapshot,
  PrivateDeliveryFallback,
  QuotedMessageChainOptions,
  ScheduledEventInput,
  SendDocumentOptions,
  SendMediaOptions,
  SendPollConfig,
  SendTextOptions,
  StickerPackInput,
  ContactCardInput,
  AcceptedMessageActionResult,
  EditMessageOptions,
  TransportAdapter,
  TransportAppStateStatus,
  TransportEventHandlers,
  TransportFile,
  TransportMessageObservation,
  TransportMessageObservationKind,
  TransportPairingCode,
  TransportPrivateProbeHealthReport,
  TransportStatusSnapshot,
  WhatsAppUserProfileNames
} from './transportTypes';
import type { ChatOperation, ContactOperation } from '../../../packages/plugin-sdk/src/operator-whatsapp';
import type { NativeWebMessage } from '../whatsappControls/nativeWebMessages';
import { comparePollVoteRevisions } from './pollVoteOrdering';
import {
  MAX_STICKER_PACK_STICKERS,
  normalizedMessageArchiveMetadataSchema,
  parseNormalizedMessagePayload,
  parseObjectStateUpdate,
  quotedMessageIdFromQuotePolicy,
  quotePolicyFromQuotedMessageId
} from './transportTypes';
import {
  findTransportRateLimitError,
  isDefinitelyNotSentTransportError,
  isPrivateAddressUnavailableTransportError,
  isTransportProviderUnavailableError,
  TransportDeliveryError,
  TransportGroupNotFoundError,
  TransportGroupNotMemberError,
  TransportProviderUnavailableError,
  TransportRateLimitError,
  TransportIngressClosedError,
  PluginHandlerInterrupted,
  TransportSendConstraintExpiredError
} from './transportErrors';
import type { ResolveSendQuote } from './sendQuote';
import { transportIdempotencyKeyForPart } from './textChunking';
import {
  loadTransportFileBuffer,
  NODE_BASE64_MAX_INPUT_BYTES,
  OUTBOUND_DOCUMENT_MAX_BYTES
} from './transportFileLoader';
import {
  defaultNativeGroupMutationPacingPolicy,
  type NativeGroupMutationPacingPolicy,
  type NativeGroupMutationPacingPolicyProvider
} from './nativeGroupMutationPacer';
import {
  observeCreatedGroupParticipantRateLimit,
  observeTransportRateLimit
} from './transportRateLimitObservation';

const MAX_FAVORITE_STICKERS_PER_REQUEST = 30;

interface WhatsmeowRpcAdapterOptions {
  resolveSendQuote?: ResolveSendQuote | undefined;
  companion?: CompanionBinding | undefined;
  expectedAccountPhoneNumber?: string | undefined;
  createNewDevice?: boolean | undefined;
  baseUrl?: string | undefined;
  command?: string | undefined;
  spawnDaemon?: boolean | undefined;
  fetchImpl?: typeof fetch | undefined;
  nativeGroupMutationPolicy?: NativeGroupMutationPacingPolicyProvider | undefined;
  isIngressOpen?: (() => boolean) | undefined;
  restartRuntime?: (() => void) | undefined;
  /** Resolves participant identities for community operations. */
  identityAddresses?: Pick<
    IdentityAddressService,
    'resolveStableIdentity' | 'resolveGroupParticipantEvidenceByIdentityId' | 'correlateGroupParticipantEvidence'
  > | undefined;
  /** Paces community mutations sent through the protocol bridge. */
  nativeGroupMutationPacer?: NativeGroupMutationPacer | undefined;
  /** The chat archive, which keeps group messages across restarts, for native history shares. */
  readArchivedGroupHistory?: ReadArchivedGroupHistory | undefined;
  /** WhatsApp's notice that it time-locked (or released) messaging people who never wrote; the pace gate holds them. */
  chatStateObserver?: ChatStateObserver | undefined;
  onPictureChanged?: ((wid: string, removedAt?: Date) => Promise<void>) | undefined;
  onReachoutTimelock?: ((lock: { active: boolean; endsAt?: number | undefined; enforcementType?: string | undefined; temporary?: boolean }) => void | Promise<void>) | undefined;
}

const EVENT_STREAM_RECONNECT_BASE_DELAY_MS = 250;
const EVENT_STREAM_RECONNECT_MAX_DELAY_MS = 30_000;
const EVENT_STREAM_STALL_MS = 75_000;
const MESSAGE_HANDLER_DEADLINE_MS = 180_000;
const MAX_ARCHIVE_SHADOW_MUTATION_BATCH = 1000;
const MEDIA_FILE_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const WHATSMEOW_HEALTH_REQUEST_TIMEOUT_MS = 2_000;
/** How long a community operation waits for a paired session that is still connecting. */
const WHATSMEOW_READY_WAIT_TIMEOUT_MS = 20_000;
const WHATSMEOW_READY_POLL_INTERVAL_MS = 250;
/** whatsmeow reconnects by itself after this drop: the session's lifecycle goes on. */
const WHATSMEOW_TRANSIENT_DISCONNECT_REASON = 'websocket disconnected';
/** HTTP allowance on top of a bridged request's own WhatsApp timeout. */
const WHATSMEOW_PROTOCOL_IQ_HTTP_MARGIN_MS = 5_000;
/** A history share step reads the group and may ask the phone for older messages. */
const GROUP_HISTORY_STEP_TIMEOUT_MS = 60_000;
/** The send uploads the bundle and waits for both acknowledgements (15 s each). */
const GROUP_HISTORY_SEND_TIMEOUT_MS = 90_000;
/** Archived files a share may upload again: per file, in all, and in time (as the former provider). */
const ARCHIVED_MEDIA_MAX_FILE_BYTES = 16 * 1024 * 1024;
const ARCHIVED_MEDIA_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const ARCHIVED_MEDIA_UPLOAD_BUDGET_MS = 90_000;
const ARCHIVED_MEDIA_UPLOAD_TIMEOUT_MS = 30_000;

interface GroupHistoryAudienceResponse {
  skippedReason?: SendGroupHistoryBundleSkipReason | undefined;
  shareToken?: string | undefined;
  audience?: {
    receivers: string[];
    joinTime: number;
    addressingMode: string;
    maxMessages: number;
    windowSeconds: number;
    disappearing: boolean;
  } | undefined;
  cachedEligible?: number | undefined;
}

interface GroupHistoryPrepareResponse {
  skippedReason?: SendGroupHistoryBundleSkipReason | undefined;
  archivedMediaToUpload?: string[] | undefined;
  messageSources?: GroupHistoryMessageSources | undefined;
}

interface GroupHistoryUploadedMedia {
  id: string;
  directPath: string;
  mediaKey: string;
  fileSha256: string;
  fileEncSha256: string;
  fileLength: number;
  mediaKeyTimestamp: number;
}

interface GroupHistorySendResponse {
  skippedReason?: SendGroupHistoryBundleSkipReason | undefined;
  historyReceiverCount?: number | undefined;
  nonHistoryReceiverCount?: number | undefined;
  sharedMessageCount?: number | undefined;
  messageSources?: GroupHistoryMessageSources | undefined;
  archiveCoverage?: GroupHistoryArchiveCoverage | undefined;
  bundleMessageId?: string | undefined;
  noticeMessageId?: string | undefined;
}

/** An archived record as the daemon's share reads it: the file itself stays with the runtime. */
function groupHistoryArchivedRow(row: ArchivedGroupHistoryMessage) {
  return {
    id: row.id,
    fromMe: row.fromMe,
    timestamp: Math.floor(row.timestamp.getTime() / 1000),
    ...(row.authorWid ? { authorWid: row.authorWid } : {}),
    text: row.text,
    ...(row.media ? { media: {
      kind: row.media.kind,
      mimeType: row.media.mimeType,
      ...(row.media.filename ? { filename: row.media.filename } : {})
    } } : {})
  };
}
const WHATSMEOW_APP_STATE_STATUS_TIMEOUT_MS = 5_000;
export const WHATSMEOW_GROUP_READ_REQUEST_TIMEOUT_MS = 5_000;

interface HealthResponse {
  companionSlot?: number;
  companionBinding?: string;
  companionRouted?: boolean;
  providerId: string;
  ready: boolean;
  connected: boolean;
  ingestionHealthy?: boolean | undefined;
  ingestionFailureCount?: number | undefined;
  lastIngestionFailureAt?: string | undefined;
  lastConnectedAt?: string | undefined;
  lastCallbackAt?: string | undefined;
  userJid?: string | undefined;
  lid?: string | undefined;
  displayName?: string | undefined;
  businessAccount?: boolean | undefined;
}

interface PairingCodeResponse {
  code: string;
}

interface KnownContactResponse {
  wid: string;
  displayName?: string | undefined;
  firstName?: string | undefined;
}

interface UserProfileNamesResponse {
  wid: string;
  pushName?: string | undefined;
  username?: string | undefined;
}

interface IsKnownContactResponse {
  known: boolean;
}

interface InviteCodeResponse {
  code: string | null;
}

interface RpcErrorResponse {
  message?: string | undefined;
  code?: string | undefined;
  outcome?: string | undefined;
  retryAfterMs?: number | undefined;
  retryAt?: string | undefined;
}

interface RpcRateLimitObservation {
  code: 'rate_overlimit';
  outcome: 'rejected' | 'unknown';
  message?: string | undefined;
}

type RpcCreatedGroupResponse = CreatedGroup & {
  rateLimitObservation?: RpcRateLimitObservation | undefined;
};

type RpcCreatedCommunityResponse = CreatedCommunity & {
  rateLimitObservation?: RpcRateLimitObservation | undefined;
};

interface RpcEvent {
  type: string;
  at: string;
  qr?: string | undefined;
  code?: string | undefined;
  botWid?: string | undefined;
  displayName?: string | undefined;
  reason?: string | undefined;
  message?: string | undefined;
  sourceEventId?: string | undefined;
  deliveryId?: string | undefined;
  fallbackDeliveryId?: string | undefined;
  messageKind?: string | undefined;
  normalizedMessage?: RpcNormalizedMessage | undefined;
  pollVote?: RpcPollVoteEvent | undefined;
  objectStateUpdate?: unknown;
  receipts?: unknown;
  groupMessageSent?: unknown;
  chatStates?: unknown;
  messageStar?: unknown;
  chatPresence?: unknown;
  chatOrganization?: unknown;
  pictureRemoved?: unknown;
  chatId?: string;
  participantChange?: RpcParticipantChangeEvent | undefined;
  reachoutTimelock?: { active?: unknown; endsAt?: unknown; enforcementType?: unknown } | undefined;
}

interface PendingRpcMessage {
  event: RpcEvent;
  receivedAt: string;
}

interface PendingRpcMessagesResponse {
  messages: PendingRpcMessage[];
  pendingCount: number;
  reviewCount: number;
}

import { nativeContentSchema } from '../whatsappControls/nativeContent';
import { encodeFormReply, type PreparedFormReply } from '../whatsappControls/formReply';
import { encodeNativePrompt, type NativePrompt } from '../whatsappControls/nativePrompts';

interface RpcNormalizedMessage extends Omit<NormalizedMessage, 'timestamp' | 'reaction'> {
  timestamp: string;
  reaction?: Omit<NonNullable<NormalizedMessage['reaction']>, 'senderTimestamp'> & {
    senderTimestamp?: string | undefined;
  };
}

interface RpcPollVoteSnapshot extends Omit<PollVoteSnapshot, 'interactedAt' | 'receivedAt'> {
  interactedAt?: string | undefined;
  receivedAt?: string | undefined;
}

interface RpcPollVoteEvent extends RpcPollVoteSnapshot {
  sourceWaMsgId: string;
}

interface RpcPollVoteReadback extends Omit<PollVoteReadback, 'votes' | 'completeThrough'> {
  votes: RpcPollVoteSnapshot[];
  completeThrough?: string | undefined;
}

interface RpcParticipantChangeEvent extends Omit<NormalizedParticipantChangeEvent, 'timestamp'> {
  timestamp: string;
}

interface ChatMessagesResponse {
  messages: RpcNormalizedMessage[];
  pollVotes?: RpcPollVoteEvent[] | undefined;
  objectStateUpdates?: unknown[] | undefined;
}

interface ObjectStateEventsResponse {
  pollVotes?: RpcPollVoteEvent[] | undefined;
  objectStateUpdates?: unknown[] | undefined;
}

interface SyncChatHistoryResponse {
  requested: boolean;
  started: boolean;
  error?: string | undefined;
}

interface DownloadedMediaResponse {
  found: boolean;
  profilePictureAbsent?: boolean | undefined;
  filename?: string | undefined;
  mimeType?: string | undefined;
  dataBase64?: string | undefined;
  files?: Array<{
    role?: string | undefined;
    filename?: string | undefined;
    mimeType?: string | undefined;
    dataBase64?: string | undefined;
  }> | undefined;
}

interface RpcSendContext {
  mentionAll?: boolean | undefined;
  groupMentions?: Array<{ groupJid: string; groupSubject: string }> | undefined;
  idempotencyKey?: string | undefined;
  quotedMessageId?: string | undefined;
  quoteRequired?: boolean | undefined;
  mentionedWids?: string[] | undefined;
}

class SendQuoteUnavailableError extends TransportDeliveryError {
  constructor(message = 'The quoted message is unavailable. Nothing was sent.') {
    super(message, 'not_sent', 'delivery_rejected');
    this.name = 'SendQuoteUnavailableError';
  }
}

interface WhatsmeowMediaSendOptions extends SendMediaOptions {
  forceDocument?: boolean | undefined;
}

interface PrivateOutboundCandidate {
  addressMode: OutboundAddressMode;
  chatId: string;
}

interface SendWithPrivateDeliveryFallbackInput {
  operation: string;
  requestedChatId: string;
  options?: SendTextOptions | undefined;
  send(targetChatId: string, options: SendTextOptions | undefined): Promise<OutboundSendResult>;
  fallbackSend(fallback: PrivateDeliveryFallback, options: SendTextOptions | undefined): Promise<OutboundSendResult>;
  fallbackNotice?(fallback: PrivateDeliveryFallback, options: SendTextOptions | undefined): Promise<OutboundSendResult>;
}

export class WhatsmeowRpcAdapter implements TransportAdapter {
  private daemonStart: Promise<void> | undefined;
  private baseUrl: string;
  private readonly companion: CompanionBinding | undefined;
  private readonly command: string;
  private readonly spawnDaemon: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly nativeGroupMutationPolicy: NativeGroupMutationPacingPolicyProvider;
  private readonly isIngressOpen: () => boolean;
  private readonly restartRuntime: () => void;
  private readonly onReachoutTimelock: WhatsmeowRpcAdapterOptions['onReachoutTimelock'];
  private daemonProcess: ChildProcessWithoutNullStreams | undefined;
  private eventAbortController: AbortController | undefined;
  private eventStreamTask: Promise<void> | undefined;
  private readonly eventHandlerContext = new AsyncLocalStorage<boolean>();
  private readonly activeHandlers = new Set<Promise<unknown>>();
  private messageSequence: Promise<void> = Promise.resolve();
  private pendingDrainTask: Promise<void> | undefined;
  private pendingPollTimer: ReturnType<typeof setInterval> | undefined;
  private streamHealthy = false;
  private streamHalted = false;
  private lastHeartbeatAt: string | undefined;
  private lastEventAt: string | undefined;
  private lastEventId: string | undefined;
  private activeDeliveryId: string | undefined;
  private activeStage: string | undefined;
  private readonly completedMessageIds = new Set<string>();
  private handlers: TransportEventHandlers = {};
  private emittedReadyWid: string | undefined;
  private emittedPairingCode: string | undefined;
  private ready = false;
  private readinessKnown = false;
  /** False from stop() until the next start(): community mutations do not begin or continue then. */
  private running = true;
  /** Increases whenever the session starts, stops, disconnects or unpairs; fences community mutations. */
  private sessionGeneration = 0;
  private protocolSocketState: { generation: number; socket: ProtocolSocket } | undefined;
  private readonly readyWaiters = new Set<() => void>();
  private readonly identityAddresses: WhatsmeowRpcAdapterOptions['identityAddresses'];
  private readonly community: CommunityOperations;
  private readonly groupHistoryMutations: NativeGroupMutationPacer;
  private readonly readArchivedGroupHistory: ReadArchivedGroupHistory | undefined;
  private readonly onPictureChanged: WhatsmeowRpcAdapterOptions['onPictureChanged'];
  private readonly chatStateObserver: ChatStateObserver | undefined;
  private readonly expectedAccountPhoneNumber: string | undefined;
  private readonly createNewDevice: boolean;
  private readonly resolveSendQuote: ResolveSendQuote | undefined;

  constructor(
    private readonly config: AppConfig,
    options: WhatsmeowRpcAdapterOptions = {}
  ) {
    this.companion = options.companion;
    this.resolveSendQuote = options.resolveSendQuote;
    this.chatStateObserver = options.chatStateObserver;
    this.onPictureChanged = options.onPictureChanged;
    this.baseUrl = trimTrailingSlash(options.baseUrl ?? config.WA_WHATSMEOW_DAEMON_URL);
    this.command = options.command ?? config.WA_WHATSMEOW_DAEMON_COMMAND;
    this.spawnDaemon = options.spawnDaemon ?? true;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.expectedAccountPhoneNumber = options.expectedAccountPhoneNumber?.replace(/\D/g, '') || undefined;
    this.createNewDevice = options.createNewDevice === true;
    this.nativeGroupMutationPolicy = options.nativeGroupMutationPolicy
      ?? defaultNativeGroupMutationPacingPolicy;
    this.isIngressOpen = options.isIngressOpen ?? (() => true);
    this.restartRuntime = options.restartRuntime ?? (() => process.exit(75));
    this.identityAddresses = options.identityAddresses;
    const nativeGroupMutations = options.nativeGroupMutationPacer ?? new NativeGroupMutationPacer();
    this.groupHistoryMutations = nativeGroupMutations;
    this.readArchivedGroupHistory = options.readArchivedGroupHistory;
    this.community = new CommunityOperations({
      providerId: 'whatsmeow',
      lifecycleGeneration: () => this.sessionGeneration,
      isRunning: () => this.running,
      requireReadySocket: () => this.requireProtocolSocket(),
      isCurrentSocket: (socket) => this.ready && this.protocolSocketState?.socket === socket,
      identityAuthority: () => {
        if (!this.identityAddresses) {
          throw new Error('Community participant operations require the runtime IdentityAddressService instance.');
        }
        return this.identityAddresses;
      },
      rememberGroups: () => undefined,
      runNativeGroupMutation: (operation) => nativeGroupMutations.run(operation),
      readTrustedContactPrivacyToken: (_socket, evidence) => this.readTrustedContactPrivacyToken(evidence),
      ledgerStore: daemonCommunityMutationLedgerStore({
        read: async () => {
          const response = await this.request<{ payload?: string | null }>('GET', '/v1/community-mutation-ledger');
          return typeof response.payload === 'string' ? response.payload : undefined;
        },
        write: async (payload) => {
          await this.request<Record<string, unknown>>('PUT', '/v1/community-mutation-ledger', { payload });
        }
      })
    });
    this.onReachoutTimelock = options.onReachoutTimelock;
  }

  async start(handlers: TransportEventHandlers): Promise<void> {
    this.handlers = handlers;
    this.running = true;
    this.advanceSessionGeneration();
    await this.ensureDaemon();
    await this.startEventStream();
    const health = await this.request<HealthResponse>('POST', '/v1/start', {
      emitQr: true,
      ...(this.expectedAccountPhoneNumber ? { accountPhoneNumber: this.expectedAccountPhoneNumber } : {}),
      ...(this.createNewDevice ? { createNewDevice: true } : {}),
      ...(this.config.WA_WHATSMEOW_RESET_AUTH_ON_START ? {
        resetAuth: true,
        ...(this.config.WA_PAIRING_PHONE_NUMBER ? { resetPhoneNumber: this.config.WA_PAIRING_PHONE_NUMBER } : {})
      } : {})
    });
    const readyEventSeen = this.ready;
    this.readinessKnown = true;
    const botWid = platformBotWidFromUserJid(health.userJid);
    this.ready = health.ready && Boolean(botWid);
    if (health.ready && botWid) {
      if (!readyEventSeen && this.eventAbortController) this.reconcileChatState(this.eventAbortController.signal);
      await this.emitReady(botWid, health.displayName);
    }
    this.pendingPollTimer = setInterval(() => this.wakePendingDrain(), 2000);
    this.wakePendingDrain();
  }

  async stop(): Promise<void> {
    const eventStreamTask = this.eventStreamTask;
    this.eventAbortController?.abort();
    this.eventAbortController = undefined;
    if (this.pendingPollTimer) clearInterval(this.pendingPollTimer);
    this.pendingPollTimer = undefined;
    this.streamHealthy = false;
    this.ready = false;
    this.readinessKnown = false;
    this.running = false;
    this.advanceSessionGeneration();
    const communityMutations = this.community.pendingMutations();
    if (eventStreamTask && this.eventHandlerContext.getStore() !== true) {
      await eventStreamTask;
      if (this.eventStreamTask === eventStreamTask) {
        this.eventStreamTask = undefined;
      }
    }
    if (this.eventHandlerContext.getStore() !== true) {
      await Promise.allSettled([...this.activeHandlers]);
      if (this.pendingDrainTask) await Promise.allSettled([this.pendingDrainTask]);
      await this.messageSequence;
      // Queued community mutations fail their generation check; let them settle before the daemon stops.
      await Promise.allSettled([communityMutations]);
    }
    try {
      await this.request<HealthResponse>('POST', '/v1/stop');
    } catch (error) {
      logger.warn({ error }, 'Whatsmeow daemon stop request failed');
    }
    if (this.daemonProcess) {
      this.daemonProcess.kill('SIGTERM');
      this.daemonProcess = undefined;
    }
  }

  async requestPairingCode(phoneNumber?: string, showNotification?: boolean): Promise<TransportPairingCode> {
    if (this.spawnDaemon) {
      await this.ensureDaemon();
    }
    const code = await this.request<PairingCodeResponse>('POST', '/v1/pairing-code', {
      phoneNumber: normalizePairingPhoneNumber(phoneNumber || this.config.WA_PAIRING_PHONE_NUMBER),
      showNotification: showNotification ?? this.config.WA_PAIRING_CODE_SHOW_NOTIFICATION
    });
    await this.emitPairingCode(code.code);
    return acceptedPairingCode(code.code, 'whatsmeow-rpc:/v1/pairing-code');
  }

  async unpair(): Promise<void> {
    // The generation is fenced first: queued community mutations fail their check and a running one stops
    // before its next ledger or IQ step.
    this.advanceSessionGeneration();
    const health = await this.request<HealthResponse>(
      'GET',
      '/v1/health',
      undefined,
      WHATSMEOW_HEALTH_REQUEST_TIMEOUT_MS
    );
    const botWid = platformBotWidFromUserJid(health.userJid);
    if (!health.ready || !botWid) {
      this.ready = false;
      this.readinessKnown = true;
      return;
    }
    if (this.eventHandlerContext.getStore() !== true) {
      // Community mutations drain before the logout.
      await Promise.allSettled([this.community.pendingMutations()]);
    }
    // The ledger belongs to the pairing: empty it while the daemon still knows the account, then unlink.
    let ledgerResetError: unknown;
    try {
      await this.community.resetLedger();
    } catch (error) {
      ledgerResetError = error;
    }
    await this.request<HealthResponse>('POST', '/v1/unpair');
    this.ready = false;
    this.readinessKnown = true;
    this.community.forgetLedgerCache();
    if (ledgerResetError !== undefined) {
      throw new Error(`The account was unlinked, but its community mutation ledger was not emptied: ${errorMessage(ledgerResetError)}`);
    }
  }

  async getTransportStatus(): Promise<TransportStatusSnapshot> {
    try {
      const health = await this.request<HealthResponse>(
        'GET',
        '/v1/health',
        undefined,
        WHATSMEOW_HEALTH_REQUEST_TIMEOUT_MS
      );
      const userWid = platformBotWidFromUserJid(health.userJid);
      const ready = health.ready && Boolean(userWid) && (!this.eventAbortController || this.streamHealthy) && !this.streamHalted;
      this.readinessKnown = true;
      this.ready = ready;
      const message = ready
        ? undefined
        : health.connected
          ? this.streamHalted || (this.eventAbortController && !this.streamHealthy)
            ? 'Whatsmeow event stream is stalled or disconnected.'
            : 'Whatsmeow daemon is connected but not paired yet.'
          : 'Whatsmeow daemon is not connected.';
      return {
        mode: 'hybrid',
        ...(ready ? { activeProviderId: 'whatsmeow' as const } : {}),
        fallbackActive: false,
        ...(message ? { fallbackReason: message } : {}),
        components: [
          {
            providerId: 'whatsmeow',
            role: 'primary',
            ready,
            connected: health.connected,
            state: ready ? 'ready' : health.connected ? 'starting' : 'disconnected',
            ...(health.ingestionHealthy !== undefined ? { ingestion: {
              healthy: health.ingestionHealthy,
              failureCount: health.ingestionFailureCount ?? 0,
              ...(health.lastIngestionFailureAt ? { lastFailureAt: health.lastIngestionFailureAt } : {})
            } } : {}),
            ...((health.lastConnectedAt || health.lastCallbackAt) ? { connectionEvidence: {
              ...(health.lastConnectedAt ? { lastConnectedAt: health.lastConnectedAt } : {}),
              ...(health.lastCallbackAt ? { lastCallbackAt: health.lastCallbackAt } : {})
            } } : {}),
            ...(userWid ? { userWid } : {}),
            // Conversation labels exist only on WhatsApp Business accounts.
            accountFeatures: { chatLabels: health.businessAccount === true, quickReplies: health.businessAccount === true },
            ...(message ? { message } : {})
          }
        ]
      };
    } catch (error) {
      this.ready = false;
      this.readinessKnown = true;
      const message = error instanceof Error ? error.message : String(error);
      return {
        mode: 'hybrid',
        fallbackActive: false,
        fallbackReason: message,
        components: [
          {
            providerId: 'whatsmeow',
            role: 'primary',
            ready: false,
            connected: false,
            state: 'unavailable',
            message
          }
        ]
      };
    }
  }

  async getCurrentBotWid(): Promise<string> {
    const health = await this.request<HealthResponse>(
      'GET',
      '/v1/health',
      undefined,
      WHATSMEOW_HEALTH_REQUEST_TIMEOUT_MS
    );
    const botWid = platformBotWidFromUserJid(health.userJid);
    if (!botWid) {
      throw new Error('Whatsmeow daemon is not paired yet.');
    }
    return botWid;
  }

  async sendText(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult> {
    let result: OutboundSendResult | undefined;
    const chunks = splitTemplateTransportText(text, options);
    for (const [index, chunk] of chunks.entries()) {
      const chunkKey = chunks.length > 1
        ? transportIdempotencyKeyForPart(options?.idempotencyKey, `chunk:${index}`)
        : options?.idempotencyKey;
      const chunkOptions = chunkKey && chunkKey !== options?.idempotencyKey
        ? { ...chunk.options, idempotencyKey: chunkKey }
        : chunk.options;
      result = await this.sendWithPrivateDeliveryFallback({
        operation: 'sendText',
        requestedChatId: chatId,
        options: chunkOptions,
        send: (targetChatId, sendOptions) => this.sendTextOnce(targetChatId, chunk.text, sendOptions),
        fallbackSend: (fallback, sendOptions) => this.sendTextOnce(
          fallback.chatId,
          formatPrivateDeliveryFallbackText(chunk.text, fallback.mentionedWids),
          {
            ...sendOptions,
            mentionedWids: [...new Set([...(sendOptions?.mentionedWids ?? []), ...fallback.mentionedWids])],
            quotePolicy: fallback.quotePolicy,
            quotedMessageId: fallback.quotedMessageId,
            waitForServerAck: sendOptions?.waitForServerAck ?? true,
            privateDeliveryFallback: undefined
          }
        )
      });
    }
    return result ?? {};
  }

  sendPoll(chatId: string, question: string, options: string[], config?: SendPollConfig): Promise<OutboundSendResult> {
    const content = preparePollContent(question, options);
    const addressingOptions = config?.requiredRemoteChatId
      ? { requiredRemoteChatId: config.requiredRemoteChatId }
      : undefined;
    return this.sendWithPrivateAddressing('sendPoll', chatId, addressingOptions, (targetChatId) =>
      this.request<OutboundSendResult>('POST', '/v1/send/poll', {
        chatId: targetChatId,
        question: content.question,
        options: content.options,
        ...(config?.idempotencyKey ? { idempotencyKey: config.idempotencyKey } : {}),
        ...(config?.historyHoldOwner !== undefined ? { historyHoldOwner: config.historyHoldOwner } : {}),
        ...(config?.notAfter ? { notAfter: config.notAfter.toISOString() } : {}),
        allowMultipleAnswers: Boolean(config?.allowMultipleAnswers)
      }, 30000, true)
    );
  }

  async getPollSendReceipt(
    chatId: string,
    idempotencyKey: string,
    _options?: PollSendReceiptOptions
  ): Promise<PollSendReceipt> {
    const params = new URLSearchParams({ chatId, idempotencyKey });
    const receipt = await this.request<PollSendReceipt>(
      'GET',
      `/v1/send/poll/receipt?${params.toString()}`
    );
    if (!['found', 'absent', 'unknown'].includes(receipt.status) || receipt.providerId !== 'whatsmeow') {
      throw new Error('Whatsmeow returned an invalid outbound poll receipt.');
    }
    if (receipt.status === 'found' && (!receipt.messageId || !receipt.acceptedAt)) {
      throw new Error('Whatsmeow returned an incomplete accepted poll receipt.');
    }
    return receipt;
  }

  async releasePollSendReceipt(
    chatId: string,
    idempotencyKey: string,
    historyHoldOwner: string,
    _options?: PollSendReceiptOptions
  ): Promise<boolean> {
    await this.ensureDaemon();
    const params = new URLSearchParams({ chatId, idempotencyKey, historyHoldOwner });
    const response = await this.request<{ released?: unknown }>(
      'DELETE',
      `/v1/send/poll/receipt?${params.toString()}`
    );
    if (typeof response.released !== 'boolean') {
      throw new Error('Whatsmeow returned an invalid outbound poll receipt release result.');
    }
    return response.released;
  }

  async releasePollSendReceiptsByOwner(
    historyHoldOwner: string,
    _options?: PollSendReceiptOptions
  ): Promise<number> {
    await this.ensureDaemon();
    const params = new URLSearchParams({ historyHoldOwner });
    const response = await this.request<{ released?: unknown }>(
      'DELETE',
      `/v1/send/poll/receipts?${params.toString()}`
    );
    if (!Number.isSafeInteger(response.released) || Number(response.released) < 0) {
      throw new Error('Whatsmeow returned an invalid owner-wide poll receipt release result.');
    }
    return Number(response.released);
  }

  async reactivatePollSendHistoryOwner(
    historyHoldOwner: string,
    _options?: PollSendReceiptOptions
  ): Promise<boolean> {
    await this.ensureDaemon();
    const response = await this.request<{ reactivated?: unknown }>(
      'POST',
      '/v1/send/poll/history-owner/reactivate',
      { historyHoldOwner }
    );
    if (typeof response.reactivated !== 'boolean') {
      throw new Error('Whatsmeow returned an invalid poll history owner reactivation result.');
    }
    return response.reactivated;
  }

  getPrivateProbeStatuses(): Promise<TransportPrivateProbeHealthReport> {
    return this.unsupported('getPrivateProbeStatuses');
  }

  async voteInPoll(chatId: string, messageId: string, options: string[], maximumSelections: number): Promise<boolean> {
    const result = await this.request<{ completed: boolean }>(
      'POST', '/v1/polls/vote', { chatId, messageId, options, maximumSelections }
    );
    if (typeof result.completed !== 'boolean') throw new Error('Whatsmeow returned an invalid vote receipt.');
    return result.completed;
  }

  async getPollVotes(
    pollWaMsgId: string,
    options?: PollVoteReadbackOptions
  ): Promise<PollVoteReadback> {
    const asOfQuery = options?.asOf
      ? `?asOf=${encodeURIComponent(options.asOf.toISOString())}`
      : '';
    const readback = await this.request<RpcPollVoteReadback>(
      'GET',
      `/v1/polls/${encodeURIComponent(pollWaMsgId)}/votes${asOfQuery}`
    );
    return {
      pollWaMsgId: readback.pollWaMsgId,
      coverage: readback.coverage,
      source: readback.source,
      ...(readback.reason ? { reason: readback.reason } : {}),
      ...(readback.completeThrough
        ? { completeThrough: parseRpcDate(readback.completeThrough, 'poll readback completeThrough') }
        : {}),
      votes: Array.isArray(readback.votes) ? readback.votes.map(normalizeRpcPollVoteSnapshot) : []
    };
  }

  async deleteArchiveShadows(input: ArchiveShadowDeleteInput): Promise<ArchiveShadowMutationResult> {
    const messageIds = uniqueStrings(input.messageIds ?? []);
    const chatIds = uniqueStrings(input.chatIds ?? []);
    if (messageIds.length + chatIds.length > MAX_ARCHIVE_SHADOW_MUTATION_BATCH) {
      throw new Error(
        `Archive shadow deletion is limited to ${MAX_ARCHIVE_SHADOW_MUTATION_BATCH} selectors per request.`
      );
    }
    if (messageIds.length === 0 && chatIds.length === 0) {
      return { deleted: 0, pollCreations: 0, objectStateEvents: 0 };
    }
    return this.request<ArchiveShadowMutationResult>('POST', '/v1/archive-shadows/delete', {
      messageIds,
      chatIds
    });
  }

  pruneArchiveShadows(
    before: Date,
    limit = MAX_ARCHIVE_SHADOW_MUTATION_BATCH
  ): Promise<ArchiveShadowMutationResult> {
    if (!Number.isFinite(before.getTime())) {
      return Promise.reject(new Error('Archive shadow prune cutoff must be a valid date.'));
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ARCHIVE_SHADOW_MUTATION_BATCH) {
      return Promise.reject(new Error(
        `Archive shadow prune limit must be between 1 and ${MAX_ARCHIVE_SHADOW_MUTATION_BATCH}.`
      ));
    }
    return this.request<ArchiveShadowMutationResult>('POST', '/v1/archive-shadows/prune', {
      before: before.toISOString(),
      limit
    });
  }

  async syncChatHistory(chatId: string): Promise<boolean> {
    const response = await this.requestChatHistorySync(chatId);
    return response.started;
  }

  async prepareChatHistoryForArchive(chatId: string, options: ChatHistoryPreparationOptions = {}): Promise<ChatHistoryPreparationResult> {
    let historySync: ChatHistoryPreparationResult['historySync'];
    if (options.syncHistory !== false) {
      try {
        const response = await this.requestChatHistorySync(chatId, options.syncMessageCount, options.oldestMessage, options.exactAnchor);
        historySync = {
          requested: response.requested,
          started: response.started,
          ...(response.error ? { error: response.error } : {})
        };
        if (response.started) {
          await delay(normalizeHistoryPreparationWaitMs(options.syncWaitMs));
        }
      } catch (error) {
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

  async getChatMessages(chatId: string, options: ChatMessageFetchOptions = {}): Promise<NormalizedMessage[]> {
    const response = await this.requestChatHistoryArchiveReadback(chatId, options, false);
    return response.messages;
  }

  async getChatHistoryForArchive(
    chatId: string,
    options: ChatMessageFetchOptions = {}
  ): Promise<ChatHistoryArchiveReadback> {
    return this.requestChatHistoryArchiveReadback(chatId, options, true);
  }

  async getPendingObjectStateUpdates(limit = MAX_ARCHIVE_SHADOW_MUTATION_BATCH): Promise<ObjectStateEventReadback> {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ARCHIVE_SHADOW_MUTATION_BATCH) {
      throw new Error(
        `Object state recovery limit must be between 1 and ${MAX_ARCHIVE_SHADOW_MUTATION_BATCH}.`
      );
    }
    const response = await this.request<ObjectStateEventsResponse>(
      'GET',
      `/v1/object-state/pending?limit=${limit}`
    );
    return normalizeObjectStateEventReadback(response);
  }

  async acknowledgeObjectStateUpdates(sourceWaMsgIds: string[]): Promise<ObjectStateEventMutationResult> {
    const normalized = [...new Set(sourceWaMsgIds.map((value) => value.trim()).filter(Boolean))];
    if (normalized.length > MAX_ARCHIVE_SHADOW_MUTATION_BATCH) {
      throw new Error(
        `Object state acknowledgement is limited to ${MAX_ARCHIVE_SHADOW_MUTATION_BATCH} messages per request.`
      );
    }
    if (normalized.length === 0) {
      return { deleted: 0 };
    }
    return this.request<ObjectStateEventMutationResult>('POST', '/v1/object-state/ack', {
      sourceWaMsgIds: normalized
    });
  }

  private async requestChatHistoryArchiveReadback(
    chatId: string,
    options: ChatMessageFetchOptions,
    includeObjectState: boolean
  ): Promise<ChatHistoryArchiveReadback> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) {
      params.set('limit', String(Math.max(0, Math.floor(options.limit))));
    }
    if (options.fromMe !== undefined) {
      params.set('fromMe', String(options.fromMe));
    }
    const encodedParams = params.toString();
    const query = encodedParams ? `?${encodedParams}` : '';
    const resource = includeObjectState ? 'archive-history' : 'messages';
    const response = await this.request<ChatMessagesResponse>(
      'GET',
      `/v1/chats/${encodeURIComponent(chatId)}/${resource}${query}`
    );
    const messages = response.messages
      .map((message) => normalizeRpcMessage(message, chatId))
      .sort((left, right) => left.timestamp.getTime() - right.timestamp.getTime());
    return { messages, ...normalizeObjectStateEventReadback(response) };
  }

  async getQuotedMessageChain(message: NormalizedMessage, options: QuotedMessageChainOptions = {}): Promise<NormalizedMessage[]> {
    const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? 6));
    if (!message.replyTo?.messageId || maxDepth === 0) {
      return [];
    }
    let messages = await this.getChatMessages(message.chatId, {
      limit: options.fetchLimit ?? 80
    });
    let chain = quotedMessageChainFromMessages(message, messages, maxDepth);
    if (chain.length === 0 && options.syncIfMissing) {
      await this.syncChatHistory(message.chatId).catch((error) => {
        logger.debug({ error, chatId: message.chatId }, 'Unable to sync chat history before whatsmeow quoted chain fallback');
        return false;
      });
      messages = await this.getChatMessages(message.chatId, {
        limit: options.fetchLimit ?? 80
      });
      chain = quotedMessageChainFromMessages(message, messages, maxDepth);
    }
    return chain;
  }

  async sendMedia(chatId: string, file: TransportFile, options?: SendMediaOptions): Promise<OutboundSendResult> {
    assertStickerSendable(file, options);
    const sticker = options?.sticker ? { sticker: true } : {};
    let stickerBytes = await loadTransportFileBuffer(file, {
      operation: 'sendMedia',
      maxBytes: NODE_BASE64_MAX_INPUT_BYTES
    });
    // One selected pack sticker uses this path. Packs already resize each file.
    // WhatsApp drops a lone sticker that is not 512×512 or under the size cap.
    if (options?.sticker && stickerBytes.length >= 12
      && stickerBytes.toString('ascii', 0, 4) === 'RIFF'
      && stickerBytes.toString('ascii', 8, 12) === 'WEBP') {
      try {
        stickerBytes = (await conformStickerForPack(stickerBytes)).buffer;
      } catch (error) {
        logger.warn({ operation: 'sendMedia', reason: error instanceof Error ? error.message : 'sticker-conform' },
          'Sticker could not be resized for WhatsApp; sending the original file');
      }
    }
    const dataBase64 = stickerBytes.toString('base64');
    return this.sendWithPrivateDeliveryFallback({
      operation: 'sendMedia',
      requestedChatId: chatId,
      options,
      send: (targetChatId, sendOptions) => this.sendMediaOnce('/v1/send/media', targetChatId, file, dataBase64, { ...sendOptions, ...sticker }),
      ...(!options?.caption ? { fallbackNotice: (fallback, sendOptions) => this.sendTextOnce(
        fallback.chatId,
        formatPrivateDeliveryFallbackText('', fallback.mentionedWids),
        {
          ...sendOptions,
          mentionedWids: fallback.mentionedWids,
          quotePolicy: fallback.quotePolicy,
          quotedMessageId: fallback.quotedMessageId,
          waitForServerAck: sendOptions?.waitForServerAck ?? true,
          privateDeliveryFallback: undefined
        }
      ) } : {}),
      fallbackSend: (fallback, sendOptions) => this.sendMediaOnce('/v1/send/media', fallback.chatId, file, dataBase64, {
        ...sendOptions,
        ...sticker,
        caption: options?.caption ? formatPrivateDeliveryFallbackText(options.caption, fallback.mentionedWids) : undefined,
        mentionedWids: fallback.mentionedWids,
        quotePolicy: fallback.quotePolicy,
        quotedMessageId: fallback.quotedMessageId,
        waitForServerAck: sendOptions?.waitForServerAck ?? true,
        privateDeliveryFallback: undefined
      })
    });
  }

  async sendStickerPack(chatId: string, pack: StickerPackInput, options?: SendTextOptions): Promise<OutboundSendResult> {
    if (!pack.stickers.length || pack.stickers.length > MAX_STICKER_PACK_STICKERS) {
      throw new Error(`Sticker packs must contain 1-${MAX_STICKER_PACK_STICKERS} stickers.`);
    }
    if (!pack.name.trim()) {
      throw new Error('Sticker packs need a name.');
    }
    const stickers: Array<{ dataBase64: string; emojis?: string[] }> = [];
    for (const sticker of pack.stickers) {
      assertStickerSendable(sticker.file, { sticker: true });
      const data = await loadTransportFileBuffer(sticker.file, { operation: 'sendStickerPack', maxBytes: NODE_BASE64_MAX_INPUT_BYTES });
      // WhatsApp drops or blanks pack stickers outside its rules (512x512,
      // 100 KB still / 500 KB animated); resize and recompress them first.
      const conformed = await conformStickerForPack(data);
      if (!conformed.withinLimit) {
        logger.warn({ operation: 'sendStickerPack', sizeBytes: conformed.buffer.length, animated: conformed.animated },
          'Sticker still exceeds the WhatsApp pack size limit after conversion');
      }
      stickers.push({ dataBase64: conformed.buffer.toString('base64'), ...(sticker.emojis?.length ? { emojis: sticker.emojis } : {}) });
    }
    const body = (targetChatId: string, sendOptions: SendTextOptions | undefined) => {
      const context = rpcSendContext(sendOptions);
      return {
        chatId: targetChatId,
        packId: pack.id,
        name: pack.name,
        ...(pack.publisher ? { publisher: pack.publisher } : {}),
        ...(pack.description ? { description: pack.description } : {}),
        stickers,
        ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        ...(context.quotedMessageId ? { quotedMessageId: context.quotedMessageId } : {}),
        ...(context.quoteRequired ? { quoteRequired: true } : {})
      };
    };
    // Two uploads plus the send can take longer than a single media message.
    const send = (targetChatId: string, sendOptions: SendTextOptions | undefined) =>
      this.request<OutboundSendResult>('POST', '/v1/send/sticker-pack', body(targetChatId, sendOptions), 90_000, true);
    return this.sendWithPrivateDeliveryFallback({
      operation: 'sendStickerPack',
      requestedChatId: chatId,
      options,
      send,
      fallbackNotice: (fallback, sendOptions) => this.sendTextOnce(
        fallback.chatId,
        formatPrivateDeliveryFallbackText('', fallback.mentionedWids),
        {
          ...sendOptions,
          mentionedWids: fallback.mentionedWids,
          quotePolicy: fallback.quotePolicy,
          quotedMessageId: fallback.quotedMessageId,
          waitForServerAck: sendOptions?.waitForServerAck ?? true,
          privateDeliveryFallback: undefined
        }
      ),
      fallbackSend: (fallback, sendOptions) => send(fallback.chatId, {
        ...sendOptions,
        waitForServerAck: sendOptions?.waitForServerAck ?? true,
        privateDeliveryFallback: undefined
      })
    });
  }

  async sendContacts(chatId: string, contacts: ContactCardInput[], options?: SendTextOptions): Promise<OutboundSendResult> {
    const cards = contactCardVcards(contacts);
    // The daemon's chat content operation (#279) builds the ContactMessage, or a ContactsArrayMessage for several cards.
    const send = (targetChatId: string, sendOptions: SendTextOptions | undefined) => {
      const context = rpcSendContext(sendOptions);
      return this.request<OutboundSendResult>('POST', '/v1/chats/operate', {
        chatId: targetChatId,
        kind: 'contacts',
        vcards: cards.map((card) => card.vcard),
        ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        // The chat operation quotes like every send (fields added to its request on top of #279).
        ...(context.quotedMessageId ? { quotedMessageId: context.quotedMessageId } : {}),
        ...(context.quoteRequired ? { quoteRequired: true } : {})
      }, 30_000, true, 'sendContacts');
    };
    return this.sendWithPrivateDeliveryFallback({
      operation: 'sendContacts',
      requestedChatId: chatId,
      options,
      send,
      fallbackNotice: (fallback, sendOptions) => this.sendTextOnce(
        fallback.chatId,
        formatPrivateDeliveryFallbackText('', fallback.mentionedWids),
        {
          ...sendOptions,
          mentionedWids: fallback.mentionedWids,
          quotePolicy: fallback.quotePolicy,
          quotedMessageId: fallback.quotedMessageId,
          waitForServerAck: sendOptions?.waitForServerAck ?? true,
          privateDeliveryFallback: undefined
        }
      ),
      fallbackSend: (fallback, sendOptions) => send(fallback.chatId, {
        ...sendOptions,
        waitForServerAck: sendOptions?.waitForServerAck ?? true,
        privateDeliveryFallback: undefined
      })
    });
  }

  async sendDocument(chatId: string, file: TransportFile, options?: SendDocumentOptions): Promise<OutboundSendResult> {
    const dataBase64 = (await loadTransportFileBuffer(file, {
      operation: 'sendDocument',
      maxBytes: Math.min(OUTBOUND_DOCUMENT_MAX_BYTES, NODE_BASE64_MAX_INPUT_BYTES)
    })).toString('base64');
    return this.sendWithPrivateDeliveryFallback({
      operation: 'sendDocument',
      requestedChatId: chatId,
      options,
      send: (targetChatId, sendOptions) => this.sendMediaOnce('/v1/send/document', targetChatId, file, dataBase64, {
        ...sendOptions,
        forceDocument: true
      }),
      ...(!options?.caption ? { fallbackNotice: (fallback, sendOptions) => this.sendTextOnce(
        fallback.chatId,
        formatPrivateDeliveryFallbackText('', fallback.mentionedWids),
        {
          ...sendOptions,
          mentionedWids: fallback.mentionedWids,
          quotePolicy: fallback.quotePolicy,
          quotedMessageId: fallback.quotedMessageId,
          waitForServerAck: sendOptions?.waitForServerAck ?? true,
          privateDeliveryFallback: undefined
        }
      ) } : {}),
      fallbackSend: (fallback, sendOptions) => this.sendMediaOnce('/v1/send/document', fallback.chatId, file, dataBase64, {
        ...sendOptions,
        caption: options?.caption ? formatPrivateDeliveryFallbackText(options.caption, fallback.mentionedWids) : undefined,
        mentionedWids: fallback.mentionedWids,
        quotePolicy: fallback.quotePolicy,
        quotedMessageId: fallback.quotedMessageId,
        waitForServerAck: sendOptions?.waitForServerAck ?? true,
        privateDeliveryFallback: undefined,
        forceDocument: true
      })
    });
  }

  async downloadMedia(messageId: string): Promise<DownloadedMedia | null> {
    const response = await this.request<DownloadedMediaResponse>('GET', `/v1/messages/${encodeURIComponent(messageId)}/media`);
    const files = (response.files ?? []).flatMap((file): DownloadedMediaFile[] => {
      if (!file.dataBase64) {
        return [];
      }
      const buffer = Buffer.from(file.dataBase64, 'base64');
      if (buffer.length === 0) {
        return [];
      }
      const item: DownloadedMediaFile = {
        ...(file.filename ? { filename: file.filename } : {}),
        mimeType: file.mimeType || 'application/octet-stream',
        buffer
      };
      if (file.role === 'thumbnail' || file.role === 'sticker') {
        item.role = file.role;
      }
      return [item];
    });
    if (files.length > 0) {
      return {
        ...(response.filename ? { filename: response.filename } : {}),
        mimeType: response.mimeType || files[0]?.mimeType || 'application/octet-stream',
        buffer: response.dataBase64 ? Buffer.from(response.dataBase64, 'base64') : Buffer.alloc(0),
        files
      };
    }
    if (!response.found || !response.dataBase64 || !response.mimeType) {
      return null;
    }
    return {
      ...(response.filename ? { filename: response.filename } : {}),
      mimeType: response.mimeType,
      buffer: Buffer.from(response.dataBase64, 'base64')
    };
  }

  async downloadMediaToFile(
    messageId: string,
    destinationPath: string,
    options: DownloadMediaToFileOptions = {}
  ): Promise<DownloadMediaToFileResult> {
    if (this.readinessKnown && !this.ready) {
      throw new TransportProviderUnavailableError('whatsmeow', 'Whatsmeow daemon is connected but not paired yet.');
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), MEDIA_FILE_DOWNLOAD_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(
        `${this.baseUrl}/v1/messages/${encodeURIComponent(messageId)}/media-file`,
        { method: 'GET', signal: controller.signal }
      );
      if (response.status === 404) {
        return { ok: false, reason: 'not-found' };
      }
      if (!response.ok || !response.body) {
        const detail = await response.text().catch(() => '');
        throw new Error(
          detail.trim() || `Whatsmeow media-file request failed with HTTP ${response.status}.`
        );
      }

      const declaredSize = positiveIntegerHeader(response.headers.get('content-length'));
      if (options.maxBytes !== undefined && declaredSize !== undefined && declaredSize > options.maxBytes) {
        return { ok: false, reason: 'too-large', sizeBytes: declaredSize };
      }

      let sizeBytes = 0;
      const limiter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          sizeBytes += chunk.length;
          if (options.maxBytes !== undefined && sizeBytes > options.maxBytes) {
            callback(new MediaDownloadTooLargeError(sizeBytes));
            return;
          }
          callback(null, chunk);
        }
      });
      try {
        await pipeline(
          Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream),
          limiter,
          createWriteStream(destinationPath, { flags: 'wx' })
        );
      } catch (error) {
        await rm(destinationPath, { force: true }).catch(() => undefined);
        if (error instanceof MediaDownloadTooLargeError) {
          return { ok: false, reason: 'too-large', sizeBytes: declaredSize ?? error.sizeBytes };
        }
        throw error;
      }
      return {
        ok: true,
        ...decodedMediaFilename(response.headers),
        mimeType: response.headers.get('content-type')?.trim() || 'application/octet-stream',
        sizeBytes
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  async downloadProfilePicture(wid: string): Promise<DownloadedMedia | null> {
    const result = await this.readProfilePicture(wid);
    return result.status === 'found' ? { mimeType: result.mimeType, buffer: result.buffer } : null;
  }

  async readProfilePicture(wid: string): Promise<ProfilePictureResult> {
    const response = await this.request<DownloadedMediaResponse>(
      'GET',
      `/v1/contacts/${encodeURIComponent(wid)}/picture`
    );
    if (!response.found || !response.dataBase64 || !response.mimeType) {
      return { status: response.profilePictureAbsent === true ? 'absent' : 'unavailable' };
    }
    return {
      status: 'found',
      mimeType: response.mimeType,
      buffer: Buffer.from(response.dataBase64, 'base64')
    };
  }

  async deleteMessage(messageId: string): Promise<import('./transportTypes').MessageDeletionResult> {
    const result = await this.request<{ notice?: RpcEvent }>('POST', '/v1/messages/delete', { messageId });
    await this.recordAcceptedChatNotice(result.notice);
    return { status: 'submitted', provider: 'whatsmeow' };
  }

  async markMessageRead(messageId: string, readAt: Date): Promise<void> {
    await this.postOk('/v1/messages/read', { messageId, readAt: readAt.toISOString() });
  }

  async editMessage(messageId: string, text: string, options?: EditMessageOptions): Promise<void> {
    await this.postOk('/v1/messages/edit', { messageId, text, editCaption: options?.editCaption,
      mentionedWids: options?.mentionedWids, mentionAll: options?.mentionAll,
      groupMentions: options?.groupMentions });
  }

  pinMessage(messageId: string, durationSeconds: number, options: { reportState: true }): Promise<AcceptedMessageActionResult>;
  pinMessage(messageId: string, durationSeconds: number): Promise<void>;
  async pinMessage(messageId: string, durationSeconds: number, options?: { reportState: true }): Promise<AcceptedMessageActionResult | void> {
    const result = await this.request<{ notice?: RpcEvent }>('POST', '/v1/messages/pin', { messageId, durationSeconds });
    const recorded = await this.recordAcceptedMessageAction('pin-message', result);
    if (options?.reportState) return recorded;
  }

  unpinMessage(messageId: string, options: { reportState: true }): Promise<AcceptedMessageActionResult>;
  unpinMessage(messageId: string): Promise<void>;
  async unpinMessage(messageId: string, options?: { reportState: true }): Promise<AcceptedMessageActionResult | void> {
    const result = await this.request<{ notice?: RpcEvent }>('POST', '/v1/messages/unpin', { messageId });
    const recorded = await this.recordAcceptedMessageAction('unpin-message', result);
    if (options?.reportState) return recorded;
  }

  getContactAliases(wid: string): Promise<string[]> {
    return this.request<string[]>('GET', `/v1/contact-aliases?wid=${encodeURIComponent(wid)}`);
  }

  async getKnownChats(): Promise<KnownChat[]> {
    const result = await this.request<{
      ready: boolean;
      chats: Array<Omit<KnownChat, 'lastMessageAt'> & { lastMessageAt?: string }>;
    }>('GET', '/v1/chats');
    if (!result.ready) {
      throw new TransportProviderUnavailableError('whatsmeow', 'A complete linked-device chat list is not available yet.');
    }
    return result.chats.map(({ lastMessageAt, ...chat }) => ({
      ...chat,
      ...(lastMessageAt ? { lastMessageAt: new Date(lastMessageAt) } : {})
    }));
  }

  async getArchiveRecoveryMessages(window: { from: number; until: number; cursor?: string }): Promise<ArchiveRecoveryMessagePage> {
    const query = new URLSearchParams({
      from: new Date(window.from).toISOString(),
      until: new Date(window.until).toISOString()
    });
    if (window.cursor) query.set('cursor', window.cursor);
    const result = await this.request<{
      messages: Array<{ chatId: string; id: string; timestamp: string }>;
      nextCursor?: string;
    }>('GET', `/v1/messages/archive-recovery?${query}`, undefined, 10_000);
    return {
      messages: result.messages.map(message => ({
        ...message,
        timestamp: parseRpcDate(message.timestamp, 'archive recovery timestamp')
      })),
      nextCursor: result.nextCursor
    };
  }

  getKnownGroups(): Promise<KnownGroup[]> {
    return this.request<KnownGroup[]>('GET', '/v1/groups');
  }

  getCommunityLinkedGroups(parentCommunityJid: string): Promise<CommunityLinkedGroup[]> {
    return this.request<CommunityLinkedGroup[]>('GET', `/v1/communities/${encodeURIComponent(parentCommunityJid)}/linked-groups`);
  }

  async getBusinessCatalog(wid: string, cursor?: string): Promise<unknown> {
    const jid = String(wid).trim();
    if (jid.endsWith('@c.us')) {
      throw new Error('Business catalogs are read for authoritative JIDs. Route identity addresses through IdentityAddressService.');
    }
    return readBusinessCatalog(await this.requireProtocolSocket(), jid, cursor);
  }

  operateCommunitySuggestions(communityJid: string, hintGroupJid: string, operation: CommunitySuggestionOperation): Promise<unknown> {
    return this.community.operateCommunitySuggestions(communityJid, hintGroupJid, operation);
  }

  listCommunityGroupSuggestions(
    communityJid: string,
    joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestion[]> {
    return this.community.listCommunityGroupSuggestions(communityJid, joinedSubgroupHintJid);
  }

  rejectCommunityGroupSuggestion(
    suggestion: CommunityGroupSuggestion,
    joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestionRejectionResult> {
    return this.community.rejectCommunityGroupSuggestion(suggestion, joinedSubgroupHintJid);
  }

  async getKnownContacts(): Promise<KnownContact[]> {
    const contacts = await this.request<KnownContactResponse[]>('GET', '/v1/contacts');
    return contacts.map((contact) => ({
      wid: contact.wid,
      ...(contact.displayName ? { displayName: contact.displayName } : {}),
      ...(contact.firstName ? { firstName: contact.firstName } : {})
    }));
  }

  async getUserProfileNames(wids: string[]): Promise<WhatsAppUserProfileNames[]> {
    const requestedWids = [...new Set(wids.map((wid) => wid.trim()).filter(Boolean))];
    const profiles: UserProfileNamesResponse[] = [];
    for (let offset = 0; offset < requestedWids.length; offset += 512) {
      profiles.push(...await this.request<UserProfileNamesResponse[]>(
        'POST',
        '/v1/contacts/profile-names',
        { wids: requestedWids.slice(offset, offset + 512) }
      ));
    }
    return profiles.map((profile) => ({
      wid: profile.wid,
      ...(profile.pushName?.trim() ? { pushName: profile.pushName.trim() } : {}),
      ...(profile.username?.trim() ? { username: profile.username.trim() } : {})
    }));
  }

  async isKnownContact(wid: string): Promise<boolean> {
    const response = await this.request<IsKnownContactResponse>('GET', `/v1/is-known-contact?wid=${encodeURIComponent(wid)}`);
    return response.known;
  }

  operateNativeContact(wid: string, kind: 'inspect' | 'block' | 'unblock' | 'remove'): Promise<Record<string, unknown>> {
    return this.request('POST', '/v1/contacts/settings', { wid, kind });
  }

  sendNativeAlbumPart(chatId:string,requestId:string,part:Parameters<NonNullable<TransportAdapter['sendNativeAlbumPart']>>[2]):Promise<OutboundSendResult> {
    if (part.kind === 'parent') {
      return this.request('POST', '/v1/send/album-part', {
        chatId, requestId, kind: part.kind, images: part.images, videos: part.videos, ...rpcSendContext(part)
      }, 90_000, true);
    }
    const { buffer, caption, index, filename, mimeType } = part;
    return this.request('POST', '/v1/send/album-part', {
      chatId, requestId, kind: part.kind, index, filename, mimeType, caption,
      dataBase64: buffer.toString('base64'), ...rpcSendContext(part)
    }, 90_000, true);
  }

  sendNativePrompt(chatId: string, prompt: NativePrompt | PreparedFormReply, requestId: string): Promise<OutboundSendResult> {
    return this.request('POST','/v1/send/native-prompt',{chatId,idempotencyKey:requestId,...(prompt.kind === 'inline-form-response' ? encodeFormReply(prompt) : encodeNativePrompt(prompt))});
  }

  operateNativeAccount(operation: import('../whatsappControls/accountOperations').NativeAccountOperation): Promise<unknown> {
    return this.request('POST', '/v1/account/native', operation);
  }

  async operateContact(wid: string, operation: ContactOperation): Promise<unknown> {
    if (operation.kind === 'common-groups') return this.request('POST', '/v1/contacts/settings', { wid, kind: 'common-groups' });
    if (operation.kind === 'save') return this.saveContactToAddressBook(wid, operation.name).then(() => ({ completed: true }));
    return this.operateNativeContact(wid, operation.kind);
  }

  async subscribeChatPresence(chatId: string): Promise<void> {
    await this.request('POST', '/v1/chats/presence-subscription', { chatId }, 3000, false, 'subscribeChatPresence');
  }

  async operateChat(chatId: string, operation: ChatOperation): Promise<unknown> {
    switch (operation.kind) {
      case 'typing':
      case 'recording':
      case 'clear-presence':
        return this.request('POST', '/v1/chats/operate', { chatId, ...operation }, 3000, false, 'operateChat');
      case 'delete':
        return this.deleteChat(chatId).then((completed) => ({ completed }));
      case 'mute':
        return this.operateNativeChatSettings(chatId, { kind: 'mute', until: operation.until });
      case 'unmute':
        return this.operateNativeChatSettings(chatId, { kind: 'unmute' });
      case 'pinned-messages':
        return Promise.reject(new Error('Pinned messages are read from the chat archive.'));
      case 'location':
      case 'contacts':
        // A location or contact card is a send: a refusal means nothing was sent.
        return this.request('POST', '/v1/chats/operate', { chatId, ...operation }, 60_000, true, 'operateChat');
      case 'message':
        if (operation.action === 'reactions') return Promise.reject(new Error('Reactions are read from the chat archive.'));
        if (operation.action === 'vote') {
          return Promise.reject(new Error('Poll votes are cast with voteInPoll.'));
        }
        const result = await this.request<{ completed?: boolean; notice?: RpcEvent; messageStar?: unknown }>('POST', '/v1/chats/operate', { chatId, ...operation });
        if (['star', 'unstar', 'keep', 'unkeep'].includes(operation.action)) {
          if (result.completed === false) return result;
          return this.recordAcceptedMessageAction(operation.action, result);
        }
        await this.recordAcceptedChatNotice(result.notice);
        return result;
      default:
        return this.request('POST', '/v1/chats/operate', { chatId, ...operation });
    }
  }

  async canRenderNativeCarousel(chatId: string, imageIds: string[]): Promise<boolean> {
    const response = await this.request<{ available?: boolean }>('POST', '/v1/messages/carousel-images', { chatId, imageIds });
    return response.available === true;
  }

  sendNativeWebMessage(chatId: string, operation: NativeWebMessage, stanzaId?: string): Promise<OutboundSendResult> {
    switch (operation.kind) {
      case 'carousel':
        return this.request('POST', '/v1/send/carousel', {
          chatId, body: operation.body, cards: operation.cards, ...(stanzaId ? { stanzaId } : {})
        }, 90_000, true, 'sendNativeWebMessage');
      case 'event.rsvp':
        return this.request('POST', '/v1/events/respond', { messageId: operation.messageId, response: operation.response },
          30_000, true, 'sendNativeWebMessage');
      case 'event.cancel':
        return this.request('POST', '/v1/events/edit', { messageId: operation.messageId, cancel: true }, 30_000, true, 'sendNativeWebMessage');
      case 'event.edit': {
        const { kind: _kind, messageId, ...details } = operation;
        return this.request('POST', '/v1/events/edit', { messageId, ...details }, 60_000, true, 'sendNativeWebMessage');
      }
    }
  }

  async operateNativeChatSettings(chatId: string, operation: NativeChatSettingsOperation): Promise<unknown> {
    const result = await this.request<Record<string, unknown>>('POST', '/v1/chats/settings', { chatId, ...operation }, 30_000, false, 'operateNativeChatSettings');
    if (result && typeof result === 'object' && 'organization' in result) {
      const { organization, ...settings } = result;
      try {
        await this.chatStateObserver?.onOrganization?.(chatOrganizationSnapshotSchema.parse(organization));
      } catch (error) {
        logger.warn({ error }, 'Could not persist the verified WhatsApp organization snapshot');
      }
      return settings;
    }
    return result;
  }

  operateNativeGroupSettings(chatId: string, operation: NativeGroupSettingsOperation): Promise<unknown> {
    if (operation.kind === 'advanced-chat-privacy') {
      return this.request('POST', '/v1/groups/settings/native/advanced-chat-privacy', { chatId, enabled: operation.enabled });
    }
    return this.request('POST', '/v1/groups/settings/workflow', { chatId, ...operation });
  }

  async saveContactToAddressBook(wid: string, contactName: string, profile?: {
    firstName: string;
    syncToAddressBook?: boolean | undefined;
  }): Promise<void> {
    await this.postOk('/v1/contacts/save', { wid, contactName, ...profile });
  }

  listQuickReplies() {
    return this.request<Array<{ shortcut: string; text: string }>>('GET', '/v1/business/quick-replies', undefined, 90_000, false, 'listQuickReplies');
  }

  async listFavoriteStickers(offset=0) {
    return this.request<{items:Array<{id:string;mimeType:string;width:number;height:number}>;hasMore:boolean;nextOffset:number;total:number}>('GET',`/v1/stickers/favorites?offset=${Math.max(0,Math.floor(offset))}`,undefined,90000);
  }
  async getFavoriteSticker(id:string):Promise<DownloadedMedia> {
    if(!/^[a-f0-9]{64}$/u.test(id))throw new Error('Invalid sticker ID.');
    const value=await this.request<{mimeType:string;filename:string;dataBase64:string}>('GET',`/v1/stickers/favorites/${id}`,undefined,90000);
    return {buffer:Buffer.from(value.dataBase64,'base64'),mimeType:value.mimeType,filename:value.filename};
  }
  async setFavoriteStickers(files: TransportFile[], favorite: boolean): Promise<{ count: number }> {
    if (!files.length || files.length > MAX_FAVORITE_STICKERS_PER_REQUEST) {
      throw new Error(`Favourite 1-${MAX_FAVORITE_STICKERS_PER_REQUEST} stickers per request.`);
    }
    const stickers: Array<{ dataBase64: string }> = [];
    for (const file of files) {
      assertStickerSendable(file, { sticker: true });
      const data = await loadTransportFileBuffer(file, { operation: 'setFavoriteStickers', maxBytes: 1 << 20 });
      stickers.push({ dataBase64: data.toString('base64') });
    }
    const response = await this.request<{ count: number }>('POST', '/v1/stickers/favorites', { stickers, favorite }, 90_000);
    return { count: response.count };
  }

  async getAppStateStatus(collection: string): Promise<TransportAppStateStatus> {
    return this.request<TransportAppStateStatus>(
      'GET', `/v1/app-state/status?collection=${encodeURIComponent(collection)}`, undefined, WHATSMEOW_APP_STATE_STATUS_TIMEOUT_MS
    );
  }

  async setAccountDisplayName(displayName: string): Promise<void> {
    await this.postOk('/v1/account/display-name', { displayName });
  }

  async createGroup(title: string, participantWids: string[], options?: CreateGroupOptions): Promise<CreatedGroup> {
    const nativeMutationPacing = await this.nativeGroupMutationPolicy();
    const response = await this.request<RpcCreatedGroupResponse>(
      'POST',
      '/v1/groups/create',
      {
        title,
        participantWids,
        messageTimer: options?.messageTimer,
        autoSendInviteV4: options?.autoSendInviteV4,
        comment: options?.comment,
        memberAddMode: options?.memberAddMode,
        membershipApprovalMode: options?.membershipApprovalMode,
        isRestrict: options?.isRestrict,
        isAnnounce: options?.isAnnounce,
        nativeMutationPacing
      },
      nativeGroupMutationRequestTimeoutMs(
        nativeMutationPacing,
        1
          + (options?.memberAddMode !== undefined ? 1 : 0)
          + (options?.autoSendInviteV4 === false ? 0 : participantWids.length)
      ),
      false,
      'createGroup'
    );
    const hasExplicitRateLimitObservation = response.rateLimitObservation !== undefined;
    const created = normalizeSuccessfulRpcRateLimitObservation(
      response,
      'createGroup'
    );
    return hasExplicitRateLimitObservation
      ? created
      : observeCreatedGroupParticipantRateLimit(created, 'whatsmeow', 'createGroup');
  }

  createCommunitySubgroupCandidate(
    title: string,
    parentCommunityJid: string,
    creatorEvidence: GroupParticipantIdentityEvidence,
    membershipApprovalMode = false,
    options: { hidden?: boolean | undefined } = {}
  ): Promise<CreatedCommunitySubgroupCandidate> {
    return this.community.createCommunitySubgroupCandidate(
      title, parentCommunityJid, creatorEvidence, membershipApprovalMode, options
    );
  }

  async createCommunity(title: string, options?: CreateCommunityOptions): Promise<CreatedCommunity> {
    const nativeMutationPacing = await this.nativeGroupMutationPolicy();
    const response = await this.request<RpcCreatedCommunityResponse>(
      'POST',
      '/v1/communities/create',
      {
        title,
        description: options?.description,
        nativeMutationPacing
      },
      nativeGroupMutationRequestTimeoutMs(nativeMutationPacing, 2),
      false,
      'createCommunity'
    );
    return normalizeSuccessfulRpcRateLimitObservation(response, 'createCommunity');
  }

  async deactivateCommunity(chatId: string): Promise<void> {
    await this.postOk('/v1/communities/deactivate', { chatId }, 'deactivateCommunity');
  }

  getGroupMetadataSnapshot(
    chatId: string,
    options: GroupControlReadOptions = {}
  ): Promise<GroupMetadataSnapshot> {
    return this.request<GroupMetadataSnapshot>(
      'GET',
      `/v1/groups/${encodeURIComponent(chatId)}/metadata`,
      undefined,
      WHATSMEOW_GROUP_READ_REQUEST_TIMEOUT_MS,
      false,
      undefined,
      options.signal
    );
  }

  getGroupParticipants(
    chatId: string,
    options: GroupControlReadOptions = {}
  ): Promise<GroupParticipant[]> {
    return this.request<GroupParticipant[]>(
      'GET',
      `/v1/groups/${encodeURIComponent(chatId)}/participants`,
      undefined,
      WHATSMEOW_GROUP_READ_REQUEST_TIMEOUT_MS,
      false,
      undefined,
      options.signal
    );
  }

  async getGroupParticipantSnapshot(
    chatId: string,
    options?: GroupParticipantSnapshotOptions
  ): Promise<GroupParticipantSnapshot> {
    const snapshot = await this.request<{
      participants: GroupParticipant[];
      providerId: string;
      observedAt: string;
      botWid: string;
      metadata: GroupMetadataSnapshot;
      capabilities?: GroupCapabilities | undefined;
    }>(
      'GET',
      `/v1/groups/${encodeURIComponent(chatId)}/participant-snapshot`,
      undefined,
      WHATSMEOW_GROUP_READ_REQUEST_TIMEOUT_MS,
      false,
      undefined,
      options?.signal
    );
    if (snapshot.providerId !== 'whatsmeow' || !snapshot.botWid.trim()
      || !snapshot.metadata || snapshot.metadata.source !== 'whatsmeow.GetGroupInfo') {
      throw new Error('Whatsmeow returned an invalid authoritative participant snapshot.');
    }
    return {
      participants: Array.isArray(snapshot.participants) ? snapshot.participants : [],
      providerId: snapshot.providerId,
      observedAt: parseRpcDate(snapshot.observedAt, 'group participant snapshot observedAt'),
      botWid: snapshot.botWid,
      metadata: snapshot.metadata,
      ...(snapshot.capabilities ? { capabilities: snapshot.capabilities } : {})
    };
  }

  getGroupMembershipRequests(chatId: string): Promise<import('../../../packages/plugin-sdk/src/transport').GroupMembershipRequest[]> {
    return this.request('GET', `/v1/groups/${encodeURIComponent(chatId)}/requests`, undefined, WHATSMEOW_GROUP_READ_REQUEST_TIMEOUT_MS);
  }

  async joinGroupByInvite(inviteLink: string): Promise<{chatId:string;status:'joined'|'requested'}> {
    const nativeMutationPacing=await this.nativeGroupMutationPolicy();
    return this.request('POST', '/v1/groups/join', {inviteLink,nativeMutationPacing},30000,false,'joinGroupByInvite');
  }

  getGroupCapabilities(
    chatId: string,
    options: GroupControlReadOptions = {}
  ): Promise<GroupCapabilities> {
    return this.request<GroupCapabilities>(
      'GET',
      `/v1/groups/${encodeURIComponent(chatId)}/capabilities`,
      undefined,
      WHATSMEOW_GROUP_READ_REQUEST_TIMEOUT_MS,
      false,
      undefined,
      options.signal
    );
  }

  /** Whether WhatsApp lets this account share recent messages with members it adds to the group. */
  async canSendGroupHistoryBundle(chatId: string): Promise<boolean> {
    if (!chatId.endsWith('@g.us')) return false;
    const response = await this.request<{ enabled?: boolean }>(
      'POST', '/v1/group-history/gate', { chatId }, WHATSMEOW_GROUP_READ_REQUEST_TIMEOUT_MS, false, 'canSendGroupHistoryBundle'
    );
    return response.enabled === true;
  }

  async sendGroupHistoryBundle(
    chatId: string,
    participantWids: string[],
    options: SendGroupHistoryBundleOptions
  ): Promise<SendGroupHistoryBundleResult> {
    const count = groupHistoryMessageCount(options.selectedMessageCount);
    const requested = [...new Set(participantWids)];
    if (!requested.length) {
      return { ...skippedGroupHistoryBundle(chatId, [], count, 'no-participants'), providerId: 'whatsmeow' };
    }
    return this.groupHistoryMutations.run(() => this.shareGroupHistory(chatId, requested, count));
  }

  /**
   * The native history share: the daemon reads the audience and selects and sends the bundle; the
   * runtime adds what only it holds, the chat archive and its retained files.
   */
  private async shareGroupHistory(
    chatId: string,
    requested: string[],
    count: GroupHistoryMessageCount,
    addStartedAt?: number
  ): Promise<SendGroupHistoryBundleResult> {
    const skip = (reason: SendGroupHistoryBundleSkipReason, messageSources?: GroupHistoryMessageSources) => ({
      ...skippedGroupHistoryBundle(chatId, requested, count, reason),
      providerId: 'whatsmeow' as const,
      ...(messageSources ? { messageSources } : {})
    });
    const audience = await this.request<GroupHistoryAudienceResponse>(
      'POST', '/v1/group-history/audience',
      { chatId, requested, ...(addStartedAt !== undefined ? { addStartedAt } : {}) },
      GROUP_HISTORY_STEP_TIMEOUT_MS, false, 'sendGroupHistoryBundle'
    );
    if (audience.skippedReason || !audience.shareToken || !audience.audience) {
      return skip(audience.skippedReason ?? 'history-disabled');
    }
    const { joinTime, windowSeconds, maxMessages, disappearing } = audience.audience;
    const limit = Math.min(count, maxMessages);
    // An archived record does not carry the live expiration, so a group with disappearing messages reads none.
    let archivedRows: ArchivedGroupHistoryMessage[] = [];
    let archiveRead = false;
    if (this.readArchivedGroupHistory && !disappearing && (audience.cachedEligible ?? 0) < limit) {
      try {
        archivedRows = await this.readArchivedGroupHistory(chatId, {
          since: new Date((joinTime - windowSeconds) * 1000), until: new Date(joinTime * 1000), limit
        });
        archiveRead = true;
      } catch (error) {
        logger.warn({ chatId, error: errorMessage(error) }, 'Could not read the chat archive for the native history share');
      }
    }
    const prepared = await this.request<GroupHistoryPrepareResponse>(
      'POST', '/v1/group-history/prepare',
      { shareToken: audience.shareToken, count, archived: archivedRows.map(groupHistoryArchivedRow), archiveRead },
      GROUP_HISTORY_STEP_TIMEOUT_MS, false, 'sendGroupHistoryBundle'
    );
    if (prepared.skippedReason) return skip(prepared.skippedReason, prepared.messageSources);
    const uploadedMedia = await this.uploadArchivedGroupHistoryMedia(chatId, prepared.archivedMediaToUpload ?? [], archivedRows);
    const sent = await this.request<GroupHistorySendResponse>(
      'POST', '/v1/group-history/send', { shareToken: audience.shareToken, uploadedMedia },
      GROUP_HISTORY_SEND_TIMEOUT_MS, false, 'sendGroupHistoryBundle'
    );
    if (sent.skippedReason) return skip(sent.skippedReason, sent.messageSources);
    return {
      chatId,
      requestedParticipantWids: requested,
      selectedMessageCount: count,
      historyReceiverCount: sent.historyReceiverCount ?? 0,
      nonHistoryReceiverCount: sent.nonHistoryReceiverCount ?? 0,
      ...(sent.sharedMessageCount !== undefined ? { sharedMessageCount: sent.sharedMessageCount } : {}),
      ...(sent.messageSources ? { messageSources: sent.messageSources } : {}),
      ...(sent.archiveCoverage ? { archiveCoverage: sent.archiveCoverage } : {}),
      providerId: 'whatsmeow',
      ...(sent.bundleMessageId ? { bundleMessageId: sent.bundleMessageId } : {}),
      ...(sent.noticeMessageId ? { noticeMessageId: sent.noticeMessageId } : {})
    };
  }

  /** Newest first, within the per-file, total and time budgets. A failed upload leaves that record out. */
  private async uploadArchivedGroupHistoryMedia(
    chatId: string,
    ids: readonly string[],
    rows: readonly ArchivedGroupHistoryMessage[]
  ): Promise<GroupHistoryUploadedMedia[]> {
    const byId = new Map(rows.map((row) => [row.id, row]));
    const uploaded: GroupHistoryUploadedMedia[] = [];
    const deadline = Date.now() + ARCHIVED_MEDIA_UPLOAD_BUDGET_MS;
    let bytes = 0;
    for (const id of ids) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || bytes >= ARCHIVED_MEDIA_MAX_TOTAL_BYTES) break;
      const media = byId.get(id)?.media;
      if (!media) continue;
      const maxBytes = Math.min(ARCHIVED_MEDIA_MAX_FILE_BYTES, ARCHIVED_MEDIA_MAX_TOTAL_BYTES - bytes);
      try {
        if (media.sizeBytes !== undefined && media.sizeBytes > maxBytes) continue;
        const file = await media.read();
        if (!file?.length || file.length > maxBytes) continue;
        const upload = await this.request<Omit<GroupHistoryUploadedMedia, 'id'>>(
          'POST', `/v1/media/upload?kind=${encodeURIComponent(media.kind)}`, new Uint8Array(file),
          Math.min(ARCHIVED_MEDIA_UPLOAD_TIMEOUT_MS, remaining), false, 'sendGroupHistoryBundle'
        );
        uploaded.push({ id, ...upload });
        bytes += file.length;
      } catch (error) {
        logger.warn({ chatId, kind: media.kind, error: errorMessage(error) },
          'Could not upload an archived file for the native history share');
        if (findTransportRateLimitError(error)) break;
      }
    }
    return uploaded;
  }

  async addParticipant(chatId: string, participantWid: string): Promise<AddParticipantResult> {
    const nativeMutationPacing = await this.nativeGroupMutationPolicy();
    const result = await this.request<{
      participantWid?: string | undefined;
      statusCode?: number | undefined;
      message?: string | undefined;
      isInviteV4Sent?: boolean | undefined;
    }>(
      'POST',
      '/v1/groups/participants/add',
      {
        chatId,
        participantWid,
        autoSendInviteV4: true,
        nativeMutationPacing
      },
      nativeGroupMutationRequestTimeoutMs(nativeMutationPacing, 2),
      false,
      'addParticipant'
    );
    const statusCode = result.statusCode ?? 200;
    const isInviteV4Sent = result.isInviteV4Sent === true;
    if (statusCode === 429) {
      throw new TransportRateLimitError({
        providerId: 'whatsmeow',
        method: 'addParticipant',
        source: 'provider',
        outcome: 'rejected',
        message: result.message || `WhatsApp rate-limited participant ${participantWid}.`
      });
    }
    if (statusCode !== 200 && !isInviteV4Sent) {
      throw new Error(result.message || `WhatsApp rejected participant ${participantWid} with status ${statusCode}.`);
    }
    return {
      participantWid: result.participantWid || participantWid,
      status: isInviteV4Sent ? 'invited' : 'added',
      ...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
      ...(result.message ? { message: result.message } : {}),
      isInviteV4Sent
    };
  }

  async claimRequiredGroupCreatorAdd(
    chatId: string,
    creatorEvidenceInput: GroupParticipantIdentityEvidence,
    idempotencyKey: string,
    mode: RequiredGroupCreatorAddClaimMode
  ): Promise<RequiredGroupCreatorAddClaim> {
    const creatorEvidence = groupParticipantIdentityEvidenceSchema.parse(creatorEvidenceInput);
    const creatorIdentityId = creatorEvidence.identityId;
    const providerWid = creatorEvidence.targets.storageJid;
    const claim = await this.request<unknown>(
      'POST',
      '/v1/groups/required-creator/claim',
      { chatId, creatorIdentityId, providerWid, idempotencyKey, mode }
    );
    if (!isObjectRecord(claim) || typeof claim.status !== 'string') {
      throw new Error('Whatsmeow returned an invalid required-creator claim result.');
    }
    const claimedIdentityId = optionalNonEmptyString(claim.creatorIdentityId);
    const frozenProviderWid = optionalNonEmptyString(claim.providerWid);
    if (claimedIdentityId && claimedIdentityId !== creatorIdentityId.trim()) {
      throw new Error('Whatsmeow returned a required-creator claim for a mismatched identity principal.');
    }
    if (
      claim.status === 'absent'
      && claim.creatorIdentityId === undefined
      && claim.providerWid === undefined
      && claim.claimToken === undefined
      && claim.result === undefined
    ) {
      return { status: 'absent' };
    }
    if (
      claim.status === 'claimed_pre_execute'
      && claimedIdentityId
      && frozenProviderWid
      && typeof claim.claimToken === 'string'
      && claim.claimToken.trim()
    ) {
      return {
        status: 'claimed_pre_execute',
        creatorIdentityId: claimedIdentityId,
        providerWid: frozenProviderWid,
        claimToken: claim.claimToken
      };
    }
    if (claim.status === 'completed' && frozenProviderWid) {
      const result = normalizeRequiredGroupCreatorAddResult(claim.result);
      if (
        result.providerWid !== frozenProviderWid
        || (claimedIdentityId && result.creatorIdentityId !== claimedIdentityId)
        || (!claimedIdentityId && result.creatorIdentityId)
      ) {
        throw new Error('Whatsmeow returned a completed required-creator receipt with a mismatched principal.');
      }
      return {
        status: 'completed',
        ...(claimedIdentityId ? { creatorIdentityId: claimedIdentityId } : {}),
        providerWid: frozenProviderWid,
        result
      };
    }
    if (
      claim.status === 'executing_ambiguous'
      && frozenProviderWid
      && typeof claim.message === 'string'
      && claim.message.trim()
    ) {
      return {
        status: 'executing_ambiguous',
        ...(claimedIdentityId ? { creatorIdentityId: claimedIdentityId } : {}),
        providerWid: frozenProviderWid,
        message: claim.message
      };
    }
    throw new Error('Whatsmeow returned an invalid required-creator claim result.');
  }

  async addRequiredGroupCreatorOnce(
    chatId: string,
    creatorIdentityId: string,
    providerWid: string,
    idempotencyKey: string,
    claimToken: string
  ): Promise<RequiredGroupCreatorAddResult> {
    const nativeMutationPacing = await this.nativeGroupMutationPolicy();
    const result = await this.request<unknown>(
      'POST',
      '/v1/groups/required-creator/add-once',
      {
        chatId,
        creatorIdentityId,
        providerWid,
        idempotencyKey,
        claimToken,
        nativeMutationPacing
      },
      nativeGroupMutationRequestTimeoutMs(nativeMutationPacing, 2),
      false,
      'addRequiredGroupCreatorOnce'
    );
    const normalized = normalizeRequiredGroupCreatorAddResult(result);
    if (
      normalized.creatorIdentityId !== creatorIdentityId.trim()
      || normalized.providerWid !== providerWid.trim()
    ) {
      throw new Error('Whatsmeow returned a required-creator result for a mismatched principal.');
    }
    return normalized;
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
    const addedAfter = Math.floor(Date.now() / 1000);
    const participants: AddParticipantWithHistoryResult[] = [];
    let rateLimit: TransportRateLimitError | undefined;
    const nativeMutationPacing = await this.nativeGroupMutationPolicy();
    for (const participantWid of requested) {
      let row: { participantWid?: string; statusCode?: number; message?: string; isInviteV4Sent?: boolean };
      try {
        row = await this.request(
          'POST', '/v1/groups/participants/add',
          {
            chatId,
            participantWid,
            autoSendInviteV4: options.autoSendInviteV4 !== false,
            ...(options.comment ? { inviteComment: options.comment } : {}),
            nativeMutationPacing
          },
          nativeGroupMutationRequestTimeoutMs(nativeMutationPacing, 2), false, 'addParticipantsWithHistory'
        );
      } catch (error) {
        rateLimit = findTransportRateLimitError(error) ?? undefined;
        if (!rateLimit) throw error;
        participants.push({ participantWid, code: 429, message: rateLimit.message, isInviteV4Sent: false, historyRequested: false });
        break;
      }
      const code = Number(row.statusCode ?? 200);
      if (code === 429) {
        rateLimit = new TransportRateLimitError({
          providerId: 'whatsmeow', method: 'addParticipantsWithHistory', source: 'provider', outcome: 'rejected',
          message: row.message || `WhatsApp rate-limited participant ${participantWid}.`
        });
        participants.push({ participantWid, code: 429, message: rateLimit.message, isInviteV4Sent: false, historyRequested: false });
        break;
      }
      const isInviteV4Sent = row.isInviteV4Sent === true;
      participants.push({
        participantWid,
        code: Number.isFinite(code) ? code : 200,
        isInviteV4Sent,
        historyRequested: false,
        // A refused add whose invitation could not be sent says why, as before.
        ...(code === 403 && options.autoSendInviteV4 !== false && !isInviteV4Sent && row.message
          ? { message: `Not added. The invitation was not sent: ${row.message}` } : {})
      });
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
        const delivered = await this.groupHistoryMutations.run(() => this.shareGroupHistory(chatId, added, count, addedAfter));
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

  async removeParticipant(chatId: string, participantWid: string): Promise<void> {
    await this.postOk(
      '/v1/groups/participants/remove',
      { chatId, participantWid },
      'removeParticipant'
    );
  }

  async promoteParticipant(chatId: string, participantWid: string): Promise<void> {
    await this.postOk(
      '/v1/groups/participants/promote',
      { chatId, participantWid },
      'promoteParticipant'
    );
  }

  async demoteParticipant(chatId: string, participantWid: string): Promise<void> {
    await this.postOk(
      '/v1/groups/participants/demote',
      { chatId, participantWid },
      'demoteParticipant'
    );
  }

  async setGroupMemberTag(chatId: string, tag: string): Promise<void> {
    await this.postOk('/v1/groups/member-tag', { chatId, tag }, 'setGroupMemberTag');
  }

  async approveMembershipRequest(chatId: string, participantWid: string): Promise<void> {
    await this.postOk(
      '/v1/groups/membership/approve',
      { chatId, participantWid },
      'approveMembershipRequest'
    );
  }

  async rejectMembershipRequest(chatId: string, participantWid: string): Promise<void> {
    await this.postOk(
      '/v1/groups/membership/reject',
      { chatId, participantWid },
      'rejectMembershipRequest'
    );
  }

  async setGroupMessagesAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    await this.postOk('/v1/groups/messages-admins-only', { chatId, enabled }, 'setGroupMessagesAdminsOnly');
  }

  async setGroupInfoAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    await this.postOk('/v1/groups/info-admins-only', { chatId, enabled }, 'setGroupInfoAdminsOnly');
  }

  async setGroupAddMembersAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    await this.postOk('/v1/groups/add-members-admins-only', { chatId, enabled }, 'setGroupAddMembersAdminsOnly');
  }

  async setGroupInviteLinkAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    await this.postOk('/v1/groups/invite-link-admins-only', { chatId, enabled }, 'setGroupInviteLinkAdminsOnly');
  }

  async setGroupMembershipApprovalMode(chatId: string, enabled: boolean): Promise<void> {
    await this.postOk('/v1/groups/membership-approval', { chatId, enabled }, 'setGroupMembershipApprovalMode');
  }

  async setGroupDisappearingMessages(chatId: string, durationSeconds: number): Promise<void> {
    await this.postOk('/v1/groups/disappearing-messages', { chatId, durationSeconds }, 'setGroupDisappearingMessages');
  }

  async reconcileGroupSettings(
    chatId: string,
    settings: GroupSettingsPatch
  ): Promise<GroupSettingsReconciliationResult> {
    const nativeMutationPacing = await this.nativeGroupMutationPolicy();
    return this.request<GroupSettingsReconciliationResult>(
      'POST',
      '/v1/groups/settings/reconcile',
      { chatId, settings, nativeMutationPacing },
      nativeGroupMutationRequestTimeoutMs(
        nativeMutationPacing,
        Object.values(settings).filter((value) => value !== undefined).length
      ),
      false,
      'reconcileGroupSettings'
    );
  }

  async setGroupReportToAdminMode(chatId: string, enabled: boolean): Promise<void> {
    await this.postOk('/v1/groups/settings/native/report-to-admin', { chatId, enabled }, 'setGroupReportToAdminMode');
  }

  async setGroupHistoryShareMode(chatId: string, mode: 'all_member_share' | 'admin_share'): Promise<void> {
    await this.postOk('/v1/groups/settings/native/history-share', { chatId, mode }, 'setGroupHistoryShareMode');
  }

  async setCommunityMemberAddEveryoneAllowed(chatId: string, enabled: boolean): Promise<void> {
    await this.postOk('/v1/groups/settings/native/community-member-add', { chatId, enabled }, 'setCommunityMemberAddEveryoneAllowed');
  }

  async setCommunityGroupCreateEveryoneAllowed(chatId: string, enabled: boolean): Promise<void> {
    await this.postOk('/v1/groups/settings/native/community-group-create', { chatId, enabled }, 'setCommunityGroupCreateEveryoneAllowed');
  }

  async setGroupSubject(chatId: string, subject: string): Promise<void> {
    await this.postOk('/v1/groups/subject', { chatId, text: subject }, 'setGroupSubject');
  }

  async setGroupDescription(chatId: string, description: string, expectedDescriptionSha256?: string): Promise<void> {
    await this.postOk('/v1/groups/description', { chatId, text: description, expectedDescriptionSha256 }, 'setGroupDescription');
  }

  async setGroupPicture(chatId: string, file: TransportFile): Promise<void> {
    const buffer = await loadTransportFileBuffer(file, {
      operation: 'setGroupPicture',
      maxBytes: NODE_BASE64_MAX_INPUT_BYTES
    });
    await this.postOk('/v1/groups/picture', {
      chatId,
      filename: file.filename,
      mimeType: whatsappOutboundMimeType(file.mimeType),
      dataBase64: buffer.toString('base64')
    }, 'setGroupPicture');
  }

  async deleteGroupPicture(chatId: string): Promise<void> {
    await this.postOk('/v1/groups/delete-picture', { chatId }, 'deleteGroupPicture');
  }

  async getGroupInviteCode(chatId: string): Promise<string | null> {
    const response = await this.request<InviteCodeResponse>(
      'POST',
      '/v1/groups/invite-code',
      { chatId },
      30000,
      false,
      'getGroupInviteCode'
    );
    return response.code;
  }

  async revokeGroupInvite(chatId: string): Promise<string | null> {
    const response = await this.request<InviteCodeResponse>(
      'POST',
      '/v1/groups/revoke-invite',
      { chatId },
      30000,
      false,
      'revokeGroupInvite'
    );
    return response.code;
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

  probeCommunitySubgroupLink(
    childGroupJid: string,
    parentCommunityJid: string,
    expectedParticipantEvidence: readonly GroupParticipantIdentityEvidence[] = []
  ): Promise<CommunitySubgroupLinkProbe> {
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

  unlinkCommunityGroup(childGroupJid: string, parentCommunityJid: string): Promise<void> {
    return this.community.unlinkCommunityGroup(childGroupJid, parentCommunityJid);
  }

  async leaveGroup(chatId: string): Promise<void> {
    await this.postOk('/v1/groups/leave', { chatId }, 'leaveGroup');
  }

  async deleteChat(chatId: string): Promise<boolean> {
    await this.postOk('/v1/chats/delete', { chatId }, 'deleteChat');
    return true;
  }

  sendScheduledEvent(chatId: string, event: ScheduledEventInput, idempotencyKey?: string): Promise<OutboundSendResult | null> {
    return this.request('POST', '/v1/send/event', {
      chatId,
      title: event.title,
      startsAt: event.startsAt.toISOString(),
      ...(event.endsAt ? { endsAt: event.endsAt.toISOString() } : {}),
      ...(event.description ? { description: event.description } : {}),
      ...(event.location ? { location: event.location } : {}),
      // Absent call: an event without a call link, as on WhatsApp Web.
      call: event.call ?? 'none',
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(event.extraGuestsAllowed !== undefined ? { extraGuestsAllowed: event.extraGuestsAllowed } : {})
    }, 60_000, true, 'sendScheduledEvent');
  }

  private sendTextOnce(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult> {
    return this.request<OutboundSendResult>('POST', '/v1/send/text', {
      chatId,
      text,
      ...rpcSendContext(options),
      ...(options?.urlPreview && text.includes(options.urlPreview.url) ? { urlPreview: options.urlPreview } : {}),
      ...(options?.sensitiveContent ? { sensitiveContent: options.sensitiveContent } : {}),
      ...(options?.quotedMessageText ? { quotedMessageText: options.quotedMessageText } : {}),
      ...(options?.notAfter ? { notAfter: options.notAfter.toISOString() } : {})
    }, normalizeOutboundRequestTimeout(options?.requestTimeoutMs), true);
  }

  private sendMediaOnce(
    path: '/v1/send/media' | '/v1/send/document',
    chatId: string,
    file: TransportFile,
    dataBase64: string,
    options?: WhatsmeowMediaSendOptions
  ): Promise<OutboundSendResult> {
    return this.request<OutboundSendResult>('POST', path, {
      chatId,
      filename: file.filename,
      mimeType: whatsappOutboundMimeType(file.mimeType),
      dataBase64,
      caption: options?.caption,
      voice: options?.voice,
      gif: options?.gif,
      viewOnce: options?.viewOnce,
      forceDocument: options?.forceDocument,
      ...(options?.sticker && !options.forceDocument ? { sticker: true } : {}),
      ...rpcSendContext(options)
    }, 30000, true);
  }

  private async sendWithPrivateDeliveryFallback(input: SendWithPrivateDeliveryFallbackInput): Promise<OutboundSendResult> {
    try {
      return await this.sendWithPrivateAddressing(input.operation, input.requestedChatId, input.options, input.send);
    } catch (error) {
      if (isTransportProviderUnavailableError(error)) {
        throw error;
      }
      if (!isPrivateAddressUnavailableTransportError(error)) {
        throw error;
      }
      const fallback = normalizePrivateDeliveryFallback(input.options?.privateDeliveryFallback);
      if (!fallback || !isPrivateWid(input.requestedChatId)) {
        throw error;
      }
      const fallbackOptions = fallbackVerifyOptions(input.options);
      if (input.fallbackNotice) {
        await this.sendWithPrivateAddressing(`${input.operation}.fallbackNotice`, fallback.chatId, fallbackOptions, (targetChatId, sendOptions) =>
          input.fallbackNotice?.({ ...fallback, chatId: targetChatId }, sendOptions) ?? Promise.resolve({})
        );
      }
      const fallbackResult = await this.sendWithPrivateAddressing(input.operation, fallback.chatId, fallbackOptions, (targetChatId, sendOptions) =>
        input.fallbackSend({ ...fallback, chatId: targetChatId }, sendOptions)
      );
      return {
        ...fallbackResult,
        privateDeliveryFallback: {
          ...fallback,
          reason: errorMessage(error)
        }
      };
    }
  }

  private async sendWithPrivateAddressing(
    operation: string,
    requestedChatId: string,
    options: SendTextOptions | undefined,
    send: (targetChatId: string, options: SendTextOptions | undefined) => Promise<OutboundSendResult>
  ): Promise<OutboundSendResult> {
    if (options?.requiredRemoteChatId && options.requiredRemoteChatId !== requestedChatId) {
      throw new TransportDeliveryError(
        `Pinned outbound address ${options.requiredRemoteChatId} does not match requested address ${requestedChatId}.`,
        'not_sent',
        'private_address_unavailable'
      );
    }
    const candidate: PrivateOutboundCandidate = {
      addressMode: addressModeForWid(requestedChatId),
      chatId: requestedChatId
    };
    const attempts: OutboundSendAttempt[] = [];
    let lastError: unknown;
    let result: OutboundSendResult | undefined;
    try {
      result = await send(candidate.chatId, options);
      const verified = verifyOutboundSendResult(operation, candidate.chatId, result, options);
      attempts.push({ ...outboundAttemptFieldsFromResult(verified), ...candidate });
      return withPrivateSendMetadata(verified, candidate, attempts, requestedChatId);
    } catch (error) {
      if (isTransportProviderUnavailableError(error)) throw error;
      lastError = error;
      attempts.push({ ...candidate, ...outboundAttemptFieldsFromResult(result), error: errorMessage(error) });
      if (error instanceof TransportDeliveryError && (error.code === 'poll_content_invalid' || error.name === 'SendQuoteUnavailableError')) throw error;
      if (!isDefinitelyNotSentTransportError(error)) {
        if (error instanceof TransportDeliveryError) throw error;
        throw deliveryUnknownError(privateDeliveryFailureMessage(operation, requestedChatId, attempts, error), error);
      }
    }

    const message = privateDeliveryFailureMessage(operation, requestedChatId, attempts, lastError);
    if (isPrivateWid(requestedChatId)) {
      throw new TransportDeliveryError(message, 'not_sent', 'private_address_unavailable', { cause: lastError });
    }
    if (lastError instanceof TransportDeliveryError) {
      throw lastError;
    }
    throw new TransportDeliveryError(message, 'not_sent', 'http_client_rejected', { cause: lastError });
  }

  private ensureDaemon(): Promise<void> {
    this.daemonStart ??= this.startAccountDaemon().finally(() => { this.daemonStart = undefined; });
    return this.daemonStart;
  }

  private async startAccountDaemon(): Promise<void> {
    const binding = this.companion;
    if ((!binding || !this.spawnDaemon || this.daemonProcess) && await this.isDaemonHealthy()) return;
    if (binding && this.daemonProcess) {
      // A busy daemon still owns this account. Never start a second process behind its live sockets.
      await this.waitForDaemon();
      return;
    }
    if (!this.spawnDaemon) throw new Error('The configured Whatsmeow daemon is unavailable for this account.');
    const child = spawn(this.command, [], {
      env: {
        ...process.env,
        DATABASE_URL: this.config.DATABASE_URL,
        WABP_WHATSMEOW_ADDR: binding ? '127.0.0.1:0' : listenAddressFromBaseUrl(this.baseUrl),
        WABP_WHATSMEOW_STORE_DSN: whatsmeowStoreDsn(this.config),
        ...(binding ? {
          WABP_COMPANION_SLOT: String(binding.slot),
          WABP_COMPANION_ACCOUNT: binding.accountId ?? '',
          WABP_COMPANION_SESSION: binding.sessionId ?? '',
          WABP_COMPANION_ROUTE_KEY: binding.routeKey,
          WABP_COMPANION_ENFORCE: companionRoutingRequired(binding.slot) ? '1' : '0'
        } : {})
      },
      stdio: 'pipe'
    });
    this.daemonProcess = child;
    child.on('error', () => { if (this.daemonProcess === child) this.daemonProcess = undefined; });
    child.stderr.on('data', chunk => logger.warn({ message: chunk.toString('utf8').trim() }, 'Whatsmeow daemon stderr'));
    child.once('exit', (code, signal) => {
      logger.info({ code, signal }, 'Whatsmeow daemon exited');
      if (this.daemonProcess === child) this.daemonProcess = undefined;
    });
    const output = createInterface({ input: child.stdout });
    try {
      if (binding) {
        this.baseUrl = await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => finish(new Error('Timed out waiting for the account daemon')), 15000);
          const finish = (error?: Error, address?: string) => {
            clearTimeout(timer);
            child.off('error', finish);
            output.off('close', closed);
            output.off('line', line);
            if (address) resolve(address); else reject(error);
          };
          const closed = () => finish(new Error('Account daemon stopped before binding its RPC socket'));
          const line = (value: string) => {
            const match = /^WABP_LISTEN (127\.0\.0\.1:\d+)$/.exec(value);
            if (match) finish(undefined, 'http://' + match[1]);
          };
          child.once('error', finish);
          output.once('close', closed);
          output.on('line', line);
        });
      }
      await this.waitForDaemon();
    } catch (error) {
      child.kill('SIGTERM');
      throw error;
    } finally {
      output.close();
      child.stdout.on('data', chunk => logger.info({ message: chunk.toString('utf8').trim() }, 'Whatsmeow daemon stdout'));
    }
  }

  private async isDaemonHealthy(): Promise<boolean> {
    try {
      const health = await this.request<HealthResponse>('GET', '/v1/health', undefined, 500);
      const binding = this.companion;
      return health.providerId === 'whatsmeow' && (!binding || (health.companionSlot === binding.slot &&
        health.companionBinding === createHash('sha256').update(binding.routeKey).digest('hex') &&
        Boolean(health.companionRouted) === companionRoutingRequired(binding.slot)));
    } catch {
      return false;
    }
  }

  private async waitForDaemon(): Promise<void> {
    // Bootstrap may spend up to eight seconds refreshing the WhatsApp version.
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (await this.isDaemonHealthy()) {
        return;
      }
      await delay(100);
    }
    throw new Error(`Whatsmeow daemon did not become ready at ${this.baseUrl}.`);
  }

  private async startEventStream(): Promise<void> {
    this.eventAbortController?.abort();
    if (this.eventStreamTask) {
      await this.eventStreamTask;
      this.eventStreamTask = undefined;
    }
    const controller = new AbortController();
    this.eventAbortController = controller;
    let connected = false;
    let resolveConnected: (() => void) | undefined;
    const firstConnection = new Promise<void>((resolve) => {
      resolveConnected = resolve;
    });
    const eventStreamTask = this.consumeEventStreamLoop(controller, () => {
      if (connected) {
        return;
      }
      connected = true;
      resolveConnected?.();
    });
    this.eventStreamTask = eventStreamTask;
    void eventStreamTask.then(
      () => {
        if (this.eventStreamTask === eventStreamTask) {
          this.eventStreamTask = undefined;
        }
      },
      () => {
        if (this.eventStreamTask === eventStreamTask) {
          this.eventStreamTask = undefined;
        }
      }
    );
    await Promise.race([
      firstConnection,
      eventStreamTask.then(() => { throw new Error('Whatsmeow event stream stopped before connecting.'); })
    ]);
  }

  private async consumeEventStreamLoop(
    controller: AbortController,
    onConnected: () => void
  ): Promise<void> {
    let reconnects = 0;
    while (!controller.signal.aborted) {
      let receivedHeartbeatOrEvent = false;
      let recoveryRecorded = false;
      try {
        await this.consumeEventStream(controller, onConnected, () => {
          receivedHeartbeatOrEvent = true;
          if (reconnects > 0 && !recoveryRecorded) {
            recoveryRecorded = true;
            void this.recordWatchdogIncident('stream_recovered', 'reconnected');
          }
        });
        if (controller.signal.aborted) {
          return;
        }
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        logger.warn({ error }, 'Whatsmeow daemon event stream failed');
      }
      this.streamHealthy = false;
      // A connected comment alone does not prove that a reconnect restored the
      // stream. Count successive attempts that never deliver a heartbeat/event.
      reconnects = receivedHeartbeatOrEvent ? 1 : reconnects + 1;
      if (reconnects >= 3) {
        await this.requestRuntimeRestart('stream_reconnect_exhausted');
        return;
      }
      void this.recordWatchdogIncident('stream_reconnect', 'retrying');
      const retryInMs = eventStreamReconnectDelayMs(reconnects);
      logger.warn({ retryInMs, reconnects }, 'Whatsmeow daemon event stream ended; reconnecting');
      await delayWithAbort(retryInMs, controller.signal);
    }
  }

  private async consumeEventStream(
    controller: AbortController,
    onConnected: () => void,
    onHeartbeatOrEvent: () => void = () => undefined
  ): Promise<void> {
    const streamController = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let rejectStall: ((reason: Error) => void) | undefined;
    const stalled = new Promise<never>((_resolve, reject) => { rejectStall = reject; });
    const abortStream = () => {
      streamController.abort();
      void reader?.cancel().catch(() => undefined);
    };
    controller.signal.addEventListener('abort', abortStream, { once: true });
    const pet = (chunk: string) => {
      if (timeout) clearTimeout(timeout);
      if (chunk.startsWith(': heartbeat')) {
        this.lastHeartbeatAt = new Date().toISOString();
        onHeartbeatOrEvent();
      } else if (chunk.includes('data:')) {
        this.lastEventAt = new Date().toISOString();
        onHeartbeatOrEvent();
      }
      if (chunk) this.streamHealthy = true;
      timeout = setTimeout(() => {
        this.streamHealthy = false;
        void this.recordWatchdogIncident('stream_stalled', 'reconnecting');
        rejectStall?.(new Error('Whatsmeow event stream had no complete frame for 75 seconds.'));
        abortStream();
      }, EVENT_STREAM_STALL_MS);
    };
    pet('');
    try {
      const response = await Promise.race([
        this.fetchImpl(`${this.baseUrl}/v1/events`, { method: 'GET', signal: streamController.signal }),
        stalled
      ]);
      if (!response.ok || !response.body) {
        throw new Error(`Whatsmeow event stream failed with HTTP ${response.status}.`);
      }
      onConnected();
      this.reconcileChatState(streamController.signal);
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!controller.signal.aborted) {
        const result = await Promise.race([reader.read(), stalled]);
        if (result.done) return;
        buffer += decoder.decode(result.value, { stream: true });
        const chunks = buffer.split('\n\n');
        buffer = chunks.pop() ?? '';
        for (const chunk of chunks) {
          if (chunk.startsWith(': heartbeat') || chunk.startsWith(': connected') || chunk.split('\n').some((line) => line.startsWith('data:'))) {
            pet(chunk);
          }
          this.handleSseChunk(chunk);
        }
      }
    } finally {
      if (timeout) clearTimeout(timeout);
      controller.signal.removeEventListener('abort', abortStream);
      abortStream();
    }
  }

  private reconcileChatState(signal: AbortSignal): void {
    const observer = this.chatStateObserver;
    if (!observer || signal.aborted) return;
    const task = this.eventHandlerContext.run(true, async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const result = await this.request<unknown>('GET', '/v1/chats/state', undefined, 30_000, false, undefined, signal);
          if (!signal.aborted) await observer.onState(chatStateObservationSchema.array().parse(result));
          return;
        } catch (error) {
          if (signal.aborted) return;
          if (attempt === 1) throw error;
          await delayWithAbort(1000, signal);
        }
      }
    });
    this.activeHandlers.add(task);
    void task.catch(error => {
      if (!signal.aborted) logger.warn({ error }, 'Could not reconcile local WhatsApp chat settings');
    }).finally(() => this.activeHandlers.delete(task));
  }

  private handleSseChunk(chunk: string): void {
    const data = chunk
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trimStart())
      .join('\n');
    if (!data) {
      return;
    }
    let event: RpcEvent;
    try { event = JSON.parse(data) as RpcEvent; }
    catch (error) { logger.warn({ error }, 'Invalid whatsmeow SSE frame'); return; }
    this.lastEventId = event.deliveryId ?? event.sourceEventId ?? event.type;
    if (event.type === 'message' && event.deliveryId) {
      this.wakePendingDrain();
      return;
    }
    if (event.type === 'message') {
      void this.enqueueMessage(() => this.handleVolatileMessage(event)).catch((error) => {
        logger.error({ error, sourceEventId: event.sourceEventId }, 'Volatile whatsmeow message handler failed');
      });
      return;
    }
    const task = this.eventHandlerContext.run(true, () => this.handleEvent(event));
    this.activeHandlers.add(task);
    void task.catch((error) => logger.error({ error, eventType: event.type }, 'Whatsmeow event handler failed')).finally(() => this.activeHandlers.delete(task));
  }

  private enqueueMessage<T>(work: () => Promise<T>): Promise<T | undefined> {
    const task = this.messageSequence.then(async () => {
      if (!this.streamHalted) return await work();
      return undefined;
    });
    this.messageSequence = task.then(() => undefined, (error) => logger.error({ error }, 'Whatsmeow message sequence failed'));
    return task;
  }

  private async handleMessageWithDeadline(event: RpcEvent): Promise<{ status: 'completed' | 'suppressed'; reason?: string | undefined } | void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const handler = this.eventHandlerContext.run(true, () => this.handleEvent(event));
      const deadline = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('Inbound message handler exceeded 180 seconds.')), MESSAGE_HANDLER_DEADLINE_MS);
      });
      return await Promise.race([handler, deadline]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private async handleVolatileMessage(event: RpcEvent): Promise<void> {
    if (event.fallbackDeliveryId && this.completedMessageIds.has(event.fallbackDeliveryId)) return;
    this.activeDeliveryId = event.sourceEventId;
    this.activeStage = 'handler';
    try {
      await this.handleMessageWithDeadline(event);
      if (event.fallbackDeliveryId) {
        this.rememberCompletedMessage(event.fallbackDeliveryId);
        await this.request('POST', '/v1/messages/fallback-complete', { deliveryId: event.fallbackDeliveryId }, 10_000)
          .catch((error) => logger.warn({ error, deliveryId: event.fallbackDeliveryId }, 'Unable to reconcile live fallback with durable inbox'));
      }
    } catch (error) {
      if (error instanceof TransportIngressClosedError) return;
      if (error instanceof PluginHandlerInterrupted) {
        logger.error({ error }, 'Worker interrupted during volatile delivery');
        await this.recordWatchdogIncident('handler_failed', 'worker_interrupted');
        return;
      }
      this.streamHalted = true;
      await this.requestRuntimeRestart('handler_failed');
    } finally {
      this.activeDeliveryId = undefined;
      this.activeStage = undefined;
    }
  }

  private wakePendingDrain(): void {
    if (!this.ready || this.pendingDrainTask || this.streamHalted || !this.isIngressOpen() || !this.eventAbortController || this.eventAbortController.signal.aborted) return;
    const task = this.enqueueMessage(() => this.drainPendingMessages());
    this.pendingDrainTask = task;
    void task.catch((error) => logger.warn({ error }, 'Unable to drain durable whatsmeow messages')).finally(() => {
      if (this.pendingDrainTask === task) this.pendingDrainTask = undefined;
    });
  }

  private async drainPendingMessages(): Promise<void> {
    if (!this.streamHalted && this.isIngressOpen() && !this.eventAbortController?.signal.aborted) {
      const pending = await this.request<PendingRpcMessagesResponse>('GET', '/v1/messages/pending', undefined, 10_000);
      if (!Array.isArray(pending.messages)) throw new Error('Whatsmeow pending message response is invalid.');
      if (!pending.messages.length) return;
      for (const item of pending.messages) {
        if (!this.isIngressOpen() || this.streamHalted || this.eventAbortController?.signal.aborted) return;
        const deliveryId = item.event.deliveryId;
        if (!deliveryId) continue;
        const continued = await this.processDurableMessage(item.event, deliveryId);
        if (!continued) return;
      }
    }
  }

  private async processDurableMessage(event: RpcEvent, deliveryId: string): Promise<boolean> {
    if (!this.isIngressOpen() || this.streamHalted || this.eventAbortController?.signal.aborted) return false;
    this.activeDeliveryId = deliveryId;
    this.activeStage = 'claim';
    let started = false;
    try {
      const receipt = await this.request<{ updated: boolean }>('POST', '/v1/messages/start', { deliveryId }, 10_000);
      if (!receipt.updated) return true;
      started = true;
      if (this.completedMessageIds.has(deliveryId)) {
        await this.request('POST', '/v1/messages/ack', { deliveryId, status: 'completed', reason: 'completed through live fallback' }, 10_000);
        return true;
      }
      this.activeStage = 'handler';
      const outcome = await this.handleMessageWithDeadline(event);
      this.activeStage = 'acknowledge';
      await this.request('POST', '/v1/messages/ack', { deliveryId, status: outcome?.status ?? 'completed', reason: outcome?.reason }, 10_000);
      this.rememberCompletedMessage(deliveryId);
      return true;
    } catch (error) {
      if (error instanceof TransportIngressClosedError) {
        if (started) await this.request('POST', '/v1/messages/requeue', { deliveryId }, 10_000).catch((requeueError) => {
          logger.error({ requeueError, deliveryId }, 'Unable to requeue message refused by closed runtime ingress');
        });
        return false;
      }
      if (!started) throw error;
      const interrupted = error instanceof PluginHandlerInterrupted;
      if (!interrupted) this.streamHalted = true;
      await this.request('POST', '/v1/messages/review', {
        deliveryId,
        reason: error instanceof Error ? error.message : String(error)
      }, 10_000).catch((reviewError) => logger.error({ reviewError, deliveryId }, 'Unable to flag uncertain message for review'));
      if (interrupted) return true; // leave ambiguous sends for review, the supervisor recovers the worker
      await this.requestRuntimeRestart('handler_failed');
      return false;
    } finally {
      this.activeDeliveryId = undefined;
      this.activeStage = undefined;
    }
  }

  private rememberCompletedMessage(deliveryId: string): void {
    this.completedMessageIds.add(deliveryId);
    if (this.completedMessageIds.size > 1000) {
      const oldest = this.completedMessageIds.values().next().value;
      if (oldest) this.completedMessageIds.delete(oldest);
    }
  }

  private async requestRuntimeRestart(kind: string): Promise<void> {
    this.streamHalted = true;
    const evidence = {
      kind,
      ...(this.lastHeartbeatAt ? { lastHeartbeatAt: this.lastHeartbeatAt } : {}),
      ...(this.lastEventAt ? { lastEventAt: this.lastEventAt } : {}),
      ...(this.lastEventId ? { lastEventId: this.lastEventId } : {}),
      ...(this.activeDeliveryId ? { activeDeliveryId: this.activeDeliveryId } : {}),
      ...(this.activeStage ? { activeStage: this.activeStage } : {})
    };
    try {
      const result = await this.request<{ allowed: boolean; restartCount: number }>('POST', '/v1/watchdog/restart', evidence, 10_000);
      if (result.allowed) this.restartRuntime();
      else logger.error({ kind, restartCount: result.restartCount }, 'Whatsmeow watchdog restart limit reached');
    } catch (error) {
      logger.error({ error, kind }, 'Unable to persist watchdog restart decision');
    }
  }

  private async recordWatchdogIncident(kind: string, outcome: string): Promise<void> {
    await this.request('POST', '/v1/watchdog/incidents', {
      kind,
      outcome,
      ...(this.lastHeartbeatAt ? { lastHeartbeatAt: this.lastHeartbeatAt } : {}),
      ...(this.lastEventAt ? { lastEventAt: this.lastEventAt } : {}),
      ...(this.lastEventId ? { lastEventId: this.lastEventId } : {}),
      ...(this.activeDeliveryId ? { activeDeliveryId: this.activeDeliveryId } : {}),
      ...(this.activeStage ? { activeStage: this.activeStage } : {})
    }, 10_000).catch((error) => logger.error({ error, kind }, 'Unable to persist whatsmeow watchdog incident'));
  }

  private async recordAcceptedChatNotice(notice?: RpcEvent): Promise<void> {
    if (notice) await this.handlers.onMessage?.(normalizeRpcMessageObservation(notice));
  }

  private async recordAcceptedMessageAction(action: string, result: { notice?: RpcEvent; messageStar?: unknown }): Promise<AcceptedMessageActionResult> {
    try {
      if (action === 'star' || action === 'unstar') {
        if (!this.chatStateObserver?.onMessageStar) throw new Error('Message star recorder is unavailable.');
        await this.chatStateObserver.onMessageStar(messageStarSchema.parse(result.messageStar));
      } else {
        if (!result.notice) throw new Error('Message action receipt is unavailable.');
        const observation = normalizeRpcMessageObservation(result.notice);
        await this.handlers.onMessage?.(observation);
        if (!observation.archived) throw new Error('Message action receipt was not archived.');
      }
      return { completed: true, state: 'recorded' };
    } catch (error) {
      logger.warn({ error, action }, 'WhatsApp accepted a message action but its state could not be recorded');
      return { completed: true, state: 'unknown' };
    }
  }

  private async handleEvent(event: RpcEvent): Promise<{ status: 'completed' | 'suppressed'; reason?: string | undefined } | void> {
    if (event.type === 'qr' && event.qr) {
      await this.handlers.onQrCode?.({
        value: event.qr,
        receivedAt: event.at,
        matrix: qrCodeMatrix(event.qr)
      });
      return;
    }
    if (event.type === 'pairing_code' && event.code) {
      await this.emitPairingCode(event.code);
      return;
    }
    if (event.type === 'pair_success') {
      // A new pairing starts with an empty community mutation ledger.
      await this.community.resetLedger().catch((error: unknown) => {
        logger.warn({ error: errorMessage(error) }, 'Could not empty the community mutation ledger after a new pairing');
      });
      return;
    }
    if (event.type === 'ready') {
      const botWid = platformBotWidFromUserJid(event.botWid);
      if (!botWid) {
        return;
      }
      this.readinessKnown = true;
      this.ready = true;
      this.wakeReadyWaiters();
      // The SSE connection for initial startup can precede the daemon opening its device store.
      if (this.eventAbortController) this.reconcileChatState(this.eventAbortController.signal);
      await this.emitReady(botWid, event.displayName);
      return;
    }
    if (event.type === 'message') {
      const observation = normalizeRpcMessageObservation(event);
      await this.handlers.onMessage?.(observation);
      if (event.chatStates && this.chatStateObserver) {
        try {
          await this.chatStateObserver.onState(chatStateObservationSchema.array().parse(event.chatStates));
        } catch (error) {
          logger.warn({ error }, 'Could not record the primary phone read marker');
        }
      }
      return { status: observation.processingReceiptStatus ?? 'completed', reason: observation.processingReceiptReason };
    }
    if (event.type === 'chat_presence') {
      const presence = chatPresenceSchema.safeParse(event.chatPresence);
      if (presence.success) this.chatStateObserver?.onPresence?.(presence.data);
      return;
    }
    if (event.type === 'group_message_sent' && this.chatStateObserver) {
      await this.chatStateObserver.onGroupMessageSent(groupMessageSentSchema.parse(event.groupMessageSent));
      return;
    }
    if (event.type === 'picture' && this.onPictureChanged && typeof event.chatId === 'string' &&
        /^[0-9]+(?:-[0-9]+)?@(?:c\.us|s\.whatsapp\.net|lid|g\.us)$/u.test(event.chatId)) {
      const timestamp = Date.parse(event.at ?? '');
      await this.onPictureChanged(event.chatId, event.pictureRemoved === true
        ? new Date(Number.isFinite(timestamp) && timestamp > 0 ? Math.min(timestamp, Date.now()) : Date.now()) : undefined);
      return;
    }
    if (event.type === 'receipt' && this.chatStateObserver) {
      await this.chatStateObserver.onReceipts(chatReceiptSchema.array().parse(event.receipts));
      return;
    }
    if (event.type === 'chat_organization' && this.chatStateObserver?.onOrganization) {
      await this.chatStateObserver.onOrganization(chatOrganizationActionSchema.array().parse(event.chatOrganization));
      return;
    }
    if (event.type === 'message_star' && this.chatStateObserver?.onMessageStar) {
      await this.chatStateObserver.onMessageStar(messageStarSchema.parse(event.messageStar));
      return;
    }
    if (event.type === 'chat_state' && this.chatStateObserver) {
      await this.chatStateObserver.onState(chatStateObservationSchema.array().parse(event.chatStates));
      return;
    }
    if (event.type === 'poll_vote' && event.pollVote) {
      const vote = normalizeRpcPollVoteEvent(event.pollVote);
      await this.handlers.onPollVote?.(vote);
      return;
    }
    if (event.type === 'object_state_update' && event.objectStateUpdate) {
      await this.handlers.onObjectStateUpdate?.(parseObjectStateUpdate(event.objectStateUpdate));
      return;
    }
    if ((event.type === 'reachout_timelock' || event.type === 'temporary_ban') && event.reachoutTimelock) {
      if (typeof event.reachoutTimelock.active !== 'boolean') return;
      const enforcementType = event.reachoutTimelock.enforcementType;
      const endsAt = typeof event.reachoutTimelock.endsAt === 'string' ? Date.parse(event.reachoutTimelock.endsAt) : Number.NaN;
      await this.onReachoutTimelock?.({ active: event.reachoutTimelock.active,
        ...(event.type === 'temporary_ban' ? { temporary: true } : {}),
        ...(typeof enforcementType === 'string' ? { enforcementType } : {}), ...(Number.isFinite(endsAt) ? { endsAt } : {}) });
      return;
    }
    if (event.type === 'participant_change' && event.participantChange) {
      await this.handlers.onParticipantChange?.(normalizeRpcParticipantChange(event.participantChange));
      return;
    }
    if (event.type === 'disconnected') {
      this.readinessKnown = true;
      this.ready = false;
      if (event.reason === WHATSMEOW_TRANSIENT_DISCONNECT_REASON) {
        // whatsmeow reconnects by itself. The old protocol session is no longer current, but the lifecycle
        // generation stays: queued community mutations wait for the reconnected session instead of failing.
        this.protocolSocketState = undefined;
      } else {
        this.advanceSessionGeneration();
      }
      await this.handlers.onDisconnected?.(event.reason || event.message || 'disconnected');
    }
  }

  private async emitReady(botWid: string, displayName?: string | undefined): Promise<void> {
    if (!botWid || this.emittedReadyWid === botWid) {
      return;
    }
    this.emittedReadyWid = botWid;
    const cleanDisplayName = displayName?.trim();
    if (cleanDisplayName) {
      await this.handlers.onReady?.(botWid, { displayName: cleanDisplayName });
    } else {
      await this.handlers.onReady?.(botWid);
    }
  }

  private async emitPairingCode(code: string): Promise<void> {
    if (!code || this.emittedPairingCode === code) {
      return;
    }
    this.emittedPairingCode = code;
    await this.handlers.onPairingCode?.(code);
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 30000,
    deliveryOperation = false,
    transportMethod?: string | undefined,
    callerSignal?: AbortSignal | undefined
  ): Promise<T> {
    if (this.readinessKnown && !this.ready && !isWhatsmeowLifecyclePath(path)) {
      throw new TransportProviderUnavailableError('whatsmeow', 'Whatsmeow daemon is connected but not paired yet.');
    }
    let quoteDropped = false;
    if (deliveryOperation && this.resolveSendQuote && body && typeof body === 'object'
      && 'quotedMessageId' in body && typeof body.quotedMessageId === 'string' && body.quotedMessageId
      && !('quotedMessageText' in body && body.quotedMessageText)) {
      const { quotedMessageId, ...send } = body;
      const quote = await this.resolveSendQuote(quotedMessageId).catch(error => {
        logger.warn({ error }, 'Could not resolve the archived send quote');
        return { quoteUnavailable: true } as const;
      });
      if (quote && 'quoteUnavailable' in quote) {
        if ('quoteRequired' in send && send.quoteRequired) throw new SendQuoteUnavailableError();
        logger.warn({ path }, 'Optional quoted message is unavailable. Sending without the quote.');
        body = send;
        quoteDropped = true;
      } else if (quote) {
        body = { ...body, ...quote };
      }
    }
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) {
      abortFromCaller();
    } else {
      callerSignal?.addEventListener('abort', abortFromCaller, { once: true });
    }
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const init: RequestInit = {
        method,
        signal: controller.signal
      };
      if (body instanceof Uint8Array) {
        init.headers = { 'content-type': 'application/octet-stream' };
        // fetch takes views over an ArrayBuffer only; a view over a SharedArrayBuffer is copied.
        init.body = body.buffer instanceof ArrayBuffer ? (body as Uint8Array<ArrayBuffer>) : new Uint8Array(body);
      } else if (body !== undefined) {
        init.headers = { 'content-type': 'application/json' };
        init.body = JSON.stringify(body);
      }
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init
      });
      let parsed: unknown;
      try {
        parsed = await readJsonResponse(response);
      } catch (error) {
        if (deliveryOperation) {
          const certainty = response.status >= 400 && response.status < 500 ? 'not_sent' : 'unknown';
          const code = certainty === 'not_sent' ? 'http_client_rejected' : 'delivery_unknown';
          throw new TransportDeliveryError(
            `Whatsmeow daemon returned an unreadable HTTP ${response.status} response for ${method} ${path}.`,
            certainty,
            code,
            { cause: error }
          );
        }
        throw error;
      }
      if (!response.ok) {
        const message = isRpcErrorResponse(parsed) && parsed.message
          ? parsed.message
          : `Whatsmeow daemon request ${method} ${path} failed with HTTP ${response.status}.`;
        if (isRpcErrorResponse(parsed) && parsed.code === 'group_not_found') {
          throw new TransportGroupNotFoundError(message);
        }
        if (isRpcErrorResponse(parsed) && parsed.code === 'group_not_member') {
          throw new TransportGroupNotMemberError(message);
        }
        if (isRpcErrorResponse(parsed) && parsed.code === 'reachout_timelock') {
          // WhatsApp refused it (463): not sent. The pace gate pauses people who never wrote (cause.code).
          throw new TransportDeliveryError(message, 'not_sent', 'delivery_rejected', { cause: parsed });
        }
        if (isRpcErrorResponse(parsed) && parsed.code === 'rate_overlimit') {
          throw new TransportRateLimitError({
            providerId: 'whatsmeow',
            method: transportMethod ?? `${method} ${path}`,
            source: 'provider',
            outcome: rpcRateLimitOutcome(parsed.outcome),
            ...rpcRateLimitRetryDetails(parsed, response.headers),
            message,
            cause: parsed
          });
        }
        if (deliveryOperation && isRpcErrorResponse(parsed) && parsed.code === 'poll_content_invalid') {
          throw new TransportDeliveryError(message, 'not_sent', 'poll_content_invalid');
        }
        if (deliveryOperation && isRpcErrorResponse(parsed) && parsed.code === 'quote_unavailable') {
          throw new SendQuoteUnavailableError(message);
        }
        if (deliveryOperation && isRpcErrorResponse(parsed) && parsed.code === 'send_constraint_expired') {
          throw new TransportSendConstraintExpiredError(message);
        }
        if (deliveryOperation && isRpcErrorResponse(parsed) && parsed.code === 'history_hold_owner_fenced') {
          throw new TransportDeliveryError(message, 'not_sent', 'history_hold_owner_fenced');
        }
        if (deliveryOperation && isRpcErrorResponse(parsed) && parsed.code === 'poll_receipt_released') {
          throw new TransportDeliveryError(message, 'not_sent', 'poll_receipt_released');
        }
        if (deliveryOperation && isRpcErrorResponse(parsed) && parsed.code === 'delivery_outcome_unknown') {
          throw new TransportDeliveryError(message, 'unknown', 'delivery_unknown');
        }
        if (deliveryOperation) {
          const certainty = response.status >= 400 && response.status < 500 ? 'not_sent' : 'unknown';
          throw new TransportDeliveryError(
            message,
            certainty,
            certainty === 'not_sent' ? 'http_client_rejected' : 'delivery_unknown'
          );
        }
        throw new Error(message);
      }
      return (quoteDropped && parsed && typeof parsed === 'object' ? { ...parsed, quoteDropped } : parsed) as T;
    } catch (error) {
      if (
        !deliveryOperation
        || error instanceof TransportDeliveryError
        || error instanceof TransportRateLimitError
        || isTransportProviderUnavailableError(error)
      ) {
        throw error;
      }
      throw deliveryUnknownError(
        `Whatsmeow daemon request ${method} ${path} failed with unknown delivery state: ${errorMessage(error)}`,
        error
      );
    } finally {
      clearTimeout(timeout);
      callerSignal?.removeEventListener('abort', abortFromCaller);
    }
  }

  private advanceSessionGeneration(): void {
    this.sessionGeneration += 1;
    this.protocolSocketState = undefined;
    this.wakeReadyWaiters();
  }

  private wakeReadyWaiters(): void {
    for (const wake of [...this.readyWaiters]) {
      wake();
    }
  }

  /** Resolves on the daemon's next ready event, a lifecycle change, or after `ms`. */
  private nextReadySignal(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.readyWaiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.readyWaiters.add(wake);
    });
  }

  /** The protocol session for the current generation: the daemon's bridge, as the logged-in account. */
  private async requireProtocolSocket(): Promise<ProtocolSocket> {
    const generation = this.sessionGeneration;
    if (this.protocolSocketState?.generation === generation && this.ready) {
      return this.protocolSocketState.socket;
    }
    let health = await this.request<HealthResponse>('GET', '/v1/health', undefined, WHATSMEOW_HEALTH_REQUEST_TIMEOUT_MS);
    // A paired session that is still connecting is awaited.
    const deadline = Date.now() + WHATSMEOW_READY_WAIT_TIMEOUT_MS;
    while (
      !health.ready &&
      health.userJid &&
      this.running &&
      generation === this.sessionGeneration &&
      Date.now() < deadline
    ) {
      await this.nextReadySignal(Math.min(WHATSMEOW_READY_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())));
      if (generation !== this.sessionGeneration) {
        break;
      }
      health = await this.request<HealthResponse>('GET', '/v1/health', undefined, WHATSMEOW_HEALTH_REQUEST_TIMEOUT_MS);
    }
    if (generation !== this.sessionGeneration) {
      throw new TransportProviderUnavailableError('whatsmeow', 'The whatsmeow session changed while it was being opened.');
    }
    if (!health.ready || !health.userJid) {
      throw new TransportProviderUnavailableError(
        'whatsmeow',
        health.userJid
          ? 'Timed out waiting for the paired whatsmeow session to become ready.'
          : 'Whatsmeow daemon is connected but not paired yet.'
      );
    }
    this.readinessKnown = true;
    this.ready = true;
    // The daemon reports its own account the platform's way (number@c.us); the protocol code reads the
    // connected identity as WhatsApp writes it (number@s.whatsapp.net, number@lid).
    const userLid = health.lid ? jidNormalizedUser(health.lid) : '';
    const socket = createBridgeProtocolSocket({
      user: { id: jidNormalizedUser(health.userJid), ...(userLid ? { lid: userLid } : {}) },
      sendIq: (node, timeoutMs) => this.request<BridgeIqResponse>(
        'POST',
        '/v1/protocol/iq',
        { node, timeoutMs },
        timeoutMs + WHATSMEOW_PROTOCOL_IQ_HTTP_MARGIN_MS,
        false,
        'protocolIq'
      )
    });
    this.protocolSocketState = { generation, socket };
    return socket;
  }

  private async readTrustedContactPrivacyToken(
    evidenceInput: GroupParticipantIdentityEvidence
  ): Promise<Uint8Array | undefined> {
    const evidence = groupParticipantIdentityEvidenceSchema.parse(evidenceInput);
    // IAS selects the storage address WhatsApp itself uses: the current LID when known, else the PN.
    const storageJid = evidence.targets.storageJid;
    if (!evidence.correlationWids.includes(storageJid)) {
      throw new Error(
        `IAS trusted-contact storage JID ${storageJid} is outside identity evidence ${evidence.identityId}.`
      );
    }
    const response = await this.request<{ token?: string | undefined }>(
      'POST',
      '/v1/protocol/privacy-token',
      { jid: storageJid }
    );
    return response.token ? new Uint8Array(Buffer.from(response.token, 'base64')) : undefined;
  }

  private unsupported(method: string): Promise<never> {
    return Promise.reject(new Error(`Whatsmeow RPC transport does not support ${method} yet.`));
  }

  private async postOk(
    path: string,
    body: unknown,
    transportMethod?: string | undefined
  ): Promise<void> {
    await this.request<Record<string, unknown>>(
      'POST',
      path,
      body,
      30000,
      false,
      transportMethod
    );
  }

  private requestChatHistorySync(
    chatId: string,
    count: number = 50,
    oldestMessage?: ChatHistorySyncSeedMessage | undefined,
    exactAnchor = false
  ): Promise<SyncChatHistoryResponse> {
    const body: {
      exactAnchor?: boolean;
      chatId: string;
      count: number;
      oldestMessage?: {
        chatId: string;
        messageId: string;
        fromMe: boolean;
        timestamp: string;
        senderWid?: string | undefined;
      } | undefined;
    } = {
      chatId,
      count: normalizeHistorySyncMessageCount(count)
    };
    if (oldestMessage) {
      if (exactAnchor) body.exactAnchor = true;
      body.oldestMessage = {
        chatId: oldestMessage.chatId,
        messageId: oldestMessage.messageId,
        fromMe: oldestMessage.fromMe,
        timestamp: oldestMessage.timestamp.toISOString(),
        ...(oldestMessage.senderWid ? { senderWid: oldestMessage.senderWid } : {})
      };
    }
    return this.request<SyncChatHistoryResponse>('POST', '/v1/chats/history-sync', body);
  }
}

function isWhatsmeowLifecyclePath(path: string): boolean {
  return path === '/v1/health' ||
    path === '/v1/chats/state' ||
    path === '/v1/start' ||
    path === '/v1/stop' ||
    path === '/v1/pairing-code' ||
    path === '/v1/unpair' ||
    path.startsWith('/v1/messages/') ||
    path.startsWith('/v1/watchdog/') ||
    // Owner-wide poll history maintenance only touches the daemon's durable
    // registry. Verified account startup must be able to reconcile it while
    // the provider readiness signal is still settling.
    path.startsWith('/v1/send/poll/receipts?') ||
    path === '/v1/send/poll/history-owner/reactivate';
}

function platformBotWidFromUserJid(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.replace(/^([^:@]+):\d+@(lid|c\.us|s\.whatsapp\.net)$/i, '$1@$2');
}

async function readJsonResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return {};
  }
  return JSON.parse(text) as unknown;
}

function isRpcErrorResponse(value: unknown): value is RpcErrorResponse {
  return !!value && typeof value === 'object' && 'message' in value;
}

function rpcRateLimitOutcome(value: unknown): 'not_attempted' | 'rejected' | 'unknown' {
  return value === 'not_attempted' || value === 'rejected' || value === 'unknown'
    ? value
    : 'unknown';
}

const BASE_WHATSMEOW_MUTATION_TIMEOUT_MS = 30_000;
const MAX_WHATSMEOW_REQUEST_TIMEOUT_MS = 2_147_000_000;

export function nativeGroupMutationRequestTimeoutMs(
  policy: NativeGroupMutationPacingPolicy,
  plannedPrimitiveMutations: number
): number {
  if (
    !Number.isSafeInteger(policy.quietPeriodMs)
    || policy.quietPeriodMs < 0
    || !Number.isSafeInteger(policy.jitterMs)
    || policy.jitterMs < 0
    || !Number.isSafeInteger(plannedPrimitiveMutations)
    || plannedPrimitiveMutations < 0
  ) {
    throw new Error('Invalid native group mutation pacing timeout inputs.');
  }
  const maximumPacingDelay = plannedPrimitiveMutations
    * (policy.quietPeriodMs + policy.jitterMs);
  const timeoutMs = BASE_WHATSMEOW_MUTATION_TIMEOUT_MS + maximumPacingDelay;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs > MAX_WHATSMEOW_REQUEST_TIMEOUT_MS) {
    throw new Error('Native group mutation request timeout exceeds the supported bound.');
  }
  return timeoutMs;
}

function normalizeSuccessfulRpcRateLimitObservation<
  T extends CreatedGroup | CreatedCommunity
>(
  response: T & { rateLimitObservation?: RpcRateLimitObservation | undefined },
  method: 'createGroup' | 'createCommunity'
): T {
  if (!isObjectRecord(response)) {
    throw new Error(`Whatsmeow returned an invalid ${method} result.`);
  }
  const observation = response.rateLimitObservation;
  const result = { ...response };
  delete result.rateLimitObservation;
  if (observation === undefined) {
    return result;
  }
  if (
    !isObjectRecord(observation)
    || observation.code !== 'rate_overlimit'
    || (observation.outcome !== 'rejected' && observation.outcome !== 'unknown')
    || (observation.message !== undefined && typeof observation.message !== 'string')
  ) {
    throw new Error(`Whatsmeow returned an invalid ${method} rate-limit observation.`);
  }
  return observeTransportRateLimit(result, new TransportRateLimitError({
    providerId: 'whatsmeow',
    method,
    source: 'provider',
    outcome: observation.outcome,
    ...(observation.message ? { message: observation.message } : {}),
    cause: observation
  }));
}

function rpcRateLimitRetryDetails(
  response: RpcErrorResponse,
  headers: Headers
): { retryAfterMs?: number | undefined; retryAt?: Date | undefined } {
  const retryAfterMs = finiteNonNegativeNumber(response.retryAfterMs);
  const retryAt = parseOptionalRpcDate(response.retryAt);
  if (retryAfterMs !== undefined || retryAt !== undefined) {
    return {
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(retryAt !== undefined ? { retryAt } : {})
    };
  }

  const retryAfter = headers.get('retry-after')?.trim();
  if (!retryAfter) {
    return {};
  }
  if (/^\d+$/.test(retryAfter)) {
    const seconds = Number(retryAfter);
    const milliseconds = seconds * 1000;
    return Number.isSafeInteger(milliseconds) ? { retryAfterMs: milliseconds } : {};
  }
  const headerDateMs = Date.parse(retryAfter);
  if (!Number.isFinite(headerDateMs)) {
    return {};
  }
  const retryAtFromHeader = new Date(headerDateMs);
  return {
    retryAfterMs: Math.max(0, headerDateMs - Date.now()),
    retryAt: retryAtFromHeader
  };
}

function finiteNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function parseOptionalRpcDate(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !value.trim()) {
    return undefined;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp) : undefined;
}

class MediaDownloadTooLargeError extends Error {
  constructor(readonly sizeBytes: number) {
    super('WhatsApp media exceeded the bounded file download limit.');
    this.name = 'MediaDownloadTooLargeError';
  }
}

function positiveIntegerHeader(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function decodedMediaFilename(headers: Headers): { filename?: string | undefined } {
  const encoded = headers.get('x-wabp-filename-base64')?.trim();
  if (!encoded) {
    return {};
  }
  try {
    const filename = Buffer.from(encoded, 'base64').toString('utf8').trim();
    return filename ? { filename } : {};
  } catch {
    return {};
  }
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

export function whatsmeowStoreDsn(config: Pick<AppConfig, 'DATABASE_URL' | 'WA_WHATSMEOW_STORE_DSN'>): string {
  const configured = config.WA_WHATSMEOW_STORE_DSN.trim();
  if (configured) {
    return configured;
  }
  return postgresUrlWithSchema(config.DATABASE_URL, 'whatsmeow');
}

function listenAddressFromBaseUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  return `${parsed.hostname}:${port}`;
}

function postgresUrlWithSchema(raw: string, schema: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
      return raw;
    }
    parsed.searchParams.set('schema', schema);
    return parsed.toString();
  } catch {
    return raw;
  }
}

function eventStreamReconnectDelayMs(reconnects: number): number {
  const exponent = Math.min(Math.max(reconnects - 1, 0), 7);
  return Math.min(
    EVENT_STREAM_RECONNECT_MAX_DELAY_MS,
    EVENT_STREAM_RECONNECT_BASE_DELAY_MS * (2 ** exponent)
  );
}

async function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return;
  }
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if ((error as { name?: string }).name !== 'AbortError') {
      throw error;
    }
  }
}

function normalizeRpcMessage(message: RpcNormalizedMessage, fallbackChatId: string): NormalizedMessage {
  const chatId = message.chatId || fallbackChatId;
  const { reaction, payload, archive, nativeContent, fromPrimaryPhone, privacy, albumAssociation, archiveContent, ...rpcFields } = message;
  const parsedNative = nativeContentSchema.safeParse(nativeContent);
  const parsedContent = archiveMessageContentSchema.safeParse(archiveContent);
  const albumItemIndex = albumAssociation?.itemIndex;
  const messageWithoutReaction = rpcFields as Omit<
    NormalizedMessage,
    'timestamp' | 'reaction' | 'payload' | 'archive'
  >;
  const normalizedArchive = archive === undefined
    ? undefined
    : {
        ...normalizedMessageArchiveMetadataSchema.parse(archive),
        providerId: 'whatsmeow'
      };
  const normalized: NormalizedMessage = {
    ...messageWithoutReaction,
    ...(parsedContent.success ? { archiveContent: parsedContent.data } : {}),
    ...(typeof albumAssociation?.parentStanzaId === 'string' && /^[^_\s]{1,128}$/u.test(albumAssociation.parentStanzaId)
      ? { albumAssociation: {
          parentStanzaId: albumAssociation.parentStanzaId,
          ...(typeof albumItemIndex === 'number' && Number.isInteger(albumItemIndex) && albumItemIndex >= 0 && albumItemIndex <= 0x7fffffff
            ? { itemIndex: albumItemIndex } : {})
        } } : {}),
    ...(fromPrimaryPhone === true && message.fromMe && (chatId.endsWith('@g.us') || message.context === 'private') && { fromPrimaryPhone: true }),
    ...(parsedNative.success ? {nativeContent:parsedNative.data} : {}),
    ...(typeof privacy?.viewOnce === 'boolean' && typeof privacy.disappearing === 'boolean'
      ? { privacy: { viewOnce: privacy.viewOnce, disappearing: privacy.disappearing } } : {}),
    chatId,
    timestamp: new Date(message.timestamp),
    context: message.context === 'group' || chatId.endsWith('@g.us') ? 'group' : 'private',
    links: Array.isArray(message.links) ? message.links : [],
    mentions: Array.isArray(message.mentions) ? message.mentions : [],
    hasMedia: Boolean(message.hasMedia),
    ...(payload !== undefined ? { payload: parseNormalizedMessagePayload(payload) } : {}),
    ...(normalizedArchive ? { archive: normalizedArchive } : {}),
    ...(reaction
      ? {
          reaction: {
            targetMessageId: reaction.targetMessageId,
            emoji: reaction.emoji,
            removed: reaction.removed,
            ...(reaction.senderTimestamp
              ? { senderTimestamp: new Date(reaction.senderTimestamp) }
              : {})
          }
        }
      : {}),
    transportProviderId: 'whatsmeow'
  };
  return normalized;
}

function normalizeRpcMessageObservation(event: RpcEvent): TransportMessageObservation {
  const sourceEventId = event.sourceEventId?.trim();
  if (!sourceEventId) {
    throw new Error('Whatsmeow message event is missing sourceEventId.');
  }
  if (!isTransportMessageObservationKind(event.messageKind)) {
    throw new Error('Whatsmeow message event has an invalid messageKind.');
  }
  if (!event.normalizedMessage) {
    throw new Error('Whatsmeow message event is missing normalizedMessage.');
  }
  const message = normalizeRpcMessage(event.normalizedMessage, event.normalizedMessage.chatId);
  return {
    sourceEventId,
    kind: event.messageKind,
    message: message.archive
      ? {
          ...message,
          archive: normalizedMessageArchiveMetadataSchema.parse({
            ...message.archive,
            providerId: 'whatsmeow',
            observationKind: event.messageKind,
            sourceEventId
          })
        }
      : message
  };
}

function isTransportMessageObservationKind(value: unknown): value is TransportMessageObservationKind {
  return value === 'content' || value === 'update' || value === 'system';
}

function normalizeRpcPollVoteSnapshot(vote: RpcPollVoteSnapshot): PollVoteSnapshot {
  const { interactedAt, receivedAt, ...rest } = vote;
  return {
    ...rest,
    selectedOptions: Array.isArray(vote.selectedOptions) ? vote.selectedOptions : [],
    selectedOptionIds: Array.isArray(vote.selectedOptionIds) ? vote.selectedOptionIds : [],
    selectedOptionNames: Array.isArray(vote.selectedOptionNames) ? vote.selectedOptionNames : [],
    selectedOptionNumbers: Array.isArray(vote.selectedOptionNumbers) ? vote.selectedOptionNumbers : [],
    ...(interactedAt ? { interactedAt: parseRpcDate(interactedAt, 'poll vote interactedAt') } : {}),
    ...(receivedAt ? { receivedAt: parseRpcDate(receivedAt, 'poll vote receivedAt') } : {})
  };
}

function parseRpcDate(value: string, field: string): Date {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error(`Whatsmeow returned an invalid ${field}.`);
  }
  return parsed;
}

function normalizeRpcPollVoteEvent(vote: RpcPollVoteEvent): PollVoteEvent {
  const sourceWaMsgId = typeof vote.sourceWaMsgId === 'string' ? vote.sourceWaMsgId.trim() : '';
  if (!sourceWaMsgId) {
    throw new Error('Whatsmeow poll vote event is missing sourceWaMsgId.');
  }
  return {
    ...normalizeRpcPollVoteSnapshot(vote),
    sourceWaMsgId
  };
}

function normalizeObjectStateEventReadback(response: ObjectStateEventsResponse): ObjectStateEventReadback {
  const pollVotes = Array.isArray(response.pollVotes)
    ? response.pollVotes.map(normalizeRpcPollVoteEvent).sort(comparePollVoteEvents)
    : [];
  const objectStateUpdates: ObjectStateUpdate[] = Array.isArray(response.objectStateUpdates)
    ? response.objectStateUpdates.map(parseObjectStateUpdate).sort(compareObjectStateUpdates)
    : [];
  return { pollVotes, objectStateUpdates };
}

function comparePollVoteEvents(left: PollVoteEvent, right: PollVoteEvent): number {
  return comparePollVoteRevisions(left, right);
}

function compareObjectStateUpdates(left: ObjectStateUpdate, right: ObjectStateUpdate): number {
  return compareHistoryStateUpdates(
    left.occurredAt,
    left.sourceWaMsgId,
    right.occurredAt,
    right.sourceWaMsgId
  );
}

function compareHistoryStateUpdates(
  leftAt: Date | undefined,
  leftId: string | undefined,
  rightAt: Date | undefined,
  rightId: string | undefined
): number {
  const leftTime = leftAt?.getTime();
  const rightTime = rightAt?.getTime();
  if (leftTime !== undefined && rightTime !== undefined && leftTime !== rightTime) {
    return leftTime - rightTime;
  }
  return (leftId ?? '').localeCompare(rightId ?? '');
}

function normalizeRpcParticipantChange(event: RpcParticipantChangeEvent): NormalizedParticipantChangeEvent {
  return {
    ...event,
    affectedWids: Array.isArray(event.affectedWids) ? event.affectedWids : [],
    timestamp: new Date(event.timestamp)
  };
}

function quotedMessageChainFromMessages(
  message: NormalizedMessage,
  messages: NormalizedMessage[],
  maxDepth: number
): NormalizedMessage[] {
  const byId = new Map<string, NormalizedMessage>();
  for (const candidate of messages) {
    byId.set(candidate.id, candidate);
  }
  const chain: NormalizedMessage[] = [];
  const seen = new Set<string>([message.id]);
  let nextId: string | undefined = message.replyTo?.messageId;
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

function normalizeHistoryPreparationWaitMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 1500;
  }
  return Math.max(0, Math.floor(value));
}

function normalizeHistorySyncMessageCount(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 50;
  }
  return Math.max(1, Math.floor(value));
}

function rpcSendContext(options?: SendTextOptions | undefined): RpcSendContext {
  const policy = options?.quotePolicy ?? quotePolicyFromQuotedMessageId(options?.quotedMessageId);
  const quotedMessageId = quotedMessageIdFromQuotePolicy(policy);
  return {
    ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(quotedMessageId ? { quotedMessageId } : {}),
    ...(policy?.mode === 'required' ? { quoteRequired: true } : {}),
    ...(options?.mentionedWids?.length ? { mentionedWids: uniqueStrings(options.mentionedWids) } : {}),
    ...(options?.mentionAll ? { mentionAll: true } : {}),
    ...(options?.groupMentions?.length ? { groupMentions: options.groupMentions } : {})
  };
}

function normalizeOutboundRequestTimeout(value: number | undefined): number {
  if (value === undefined) return 30_000;
  if (!Number.isSafeInteger(value) || value < 1 || value > 30_000) {
    throw new Error('Outbound transport request timeout must be an integer between 1 and 30000 ms.');
  }
  return value;
}

function fallbackVerifyOptions(options?: SendTextOptions | undefined): SendTextOptions {
  return {
    waitForServerAck: options?.waitForServerAck ?? true,
    ...(options?.deliveryAckTimeoutMs ? { deliveryAckTimeoutMs: options.deliveryAckTimeoutMs } : {})
  };
}

function verifyOutboundSendResult(
  operation: string,
  requestedChatId: string,
  result: OutboundSendResult,
  options?: SendTextOptions | undefined
): OutboundSendResult {
  const requiredRemoteChatId = options?.requiredRemoteChatId;
  if (requiredRemoteChatId) {
    if (!result.messageId) {
      throw remoteVerificationError(`${operation} did not return a WhatsApp message id for ${requestedChatId}.`);
    }
    if (!result.remoteChatId) {
      throw remoteVerificationError(
        `${operation} could not verify the WhatsApp remote for ${result.messageId}; expected ${requiredRemoteChatId}.`
      );
    }
    if (result.remoteChatId !== requiredRemoteChatId) {
      throw remoteVerificationError(
        `${operation} returned remote ${result.remoteChatId} for ${requestedChatId}; expected ${requiredRemoteChatId}.`
      );
    }
  }
  return options?.waitForServerAck
    ? { ...result, ack: result.ack ?? 1 }
    : result;
}

function withPrivateSendMetadata(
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

function outboundAttemptFieldsFromResult(result: OutboundSendResult | undefined): Partial<OutboundSendAttempt> {
  return {
    ...(result?.messageId ? { messageId: result.messageId } : {}),
    ...(result?.remoteChatId ? { remoteChatId: result.remoteChatId } : {}),
    ...(result?.ack !== undefined ? { ack: result.ack } : {})
  };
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

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function normalizeRequiredGroupCreatorAddResult(value: unknown): RequiredGroupCreatorAddResult {
  if (!isObjectRecord(value)) {
    throw new Error('Whatsmeow returned an invalid required-creator receipt result.');
  }
  const status = value.status;
  const creatorIdentityId = optionalNonEmptyString(value.creatorIdentityId);
  const providerWid = optionalNonEmptyString(value.providerWid);
  const providerObservation = normalizeRequiredGroupCreatorProviderObservation(value.providerObservation);
  const actionReason = value.actionReason;
  const inviteDeliveryStatus = value.inviteDeliveryStatus;
  if (
    !['added', 'invited', 'action_required', 'outcome_ambiguous'].includes(String(status))
    || !providerWid
    || (value.creatorIdentityId !== undefined && !creatorIdentityId)
    || (value.providerObservation !== undefined && !providerObservation)
    || ((status === 'invited' || status === 'action_required') && !providerObservation)
    || typeof value.isInviteV4Sent !== 'boolean'
    || typeof value.replayed !== 'boolean'
    || (value.statusCode !== undefined && !Number.isInteger(value.statusCode))
    || (value.message !== undefined && typeof value.message !== 'string')
    || (actionReason !== undefined && !['privacy_restriction', 'provider_rejection'].includes(String(actionReason)))
    || (inviteDeliveryStatus !== undefined && ![
      'sent',
      'failed_before_send',
      'outcome_uncertain'
    ].includes(String(inviteDeliveryStatus)))
    || (status === 'invited') !== value.isInviteV4Sent
    || (status === 'invited' && (
      actionReason !== 'privacy_restriction'
      || inviteDeliveryStatus !== 'sent'
    ))
    || (status === 'action_required' && !(
      (actionReason === 'provider_rejection' && inviteDeliveryStatus === undefined)
      || (
        actionReason === 'privacy_restriction'
        && (inviteDeliveryStatus === 'failed_before_send' || inviteDeliveryStatus === 'outcome_uncertain')
      )
    ))
    || ((status === 'added' || status === 'outcome_ambiguous') && (
      actionReason !== undefined || inviteDeliveryStatus !== undefined
    ))
  ) {
    throw new Error('Whatsmeow returned an invalid required-creator receipt result.');
  }
  const typedStatus = status as RequiredGroupCreatorAddResult['status'];
  return {
    ...(creatorIdentityId ? { creatorIdentityId } : {}),
    providerWid,
    ...(providerObservation ? { providerObservation } : {}),
    status: typedStatus,
    ...(typeof value.statusCode === 'number' ? { statusCode: value.statusCode } : {}),
    ...(typeof value.message === 'string' && value.message ? { message: value.message } : {}),
    ...(actionReason === 'privacy_restriction' || actionReason === 'provider_rejection'
      ? { actionReason }
      : {}),
    ...(inviteDeliveryStatus === 'sent'
      || inviteDeliveryStatus === 'failed_before_send'
      || inviteDeliveryStatus === 'outcome_uncertain'
      ? { inviteDeliveryStatus }
      : {}),
    isInviteV4Sent: value.isInviteV4Sent,
    replayed: value.replayed
  };
}

function normalizeRequiredGroupCreatorProviderObservation(
  value: unknown
): RequiredGroupCreatorAddResult['providerObservation'] {
  if (!isObjectRecord(value)) {
    return undefined;
  }
  const allowedKeys = new Set(['jid', 'phoneNumber', 'lid']);
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) {
    return undefined;
  }
  const jid = exactProviderAlias(value.jid, /^(?:\d+:\d+|\d+)@(?:s\.whatsapp\.net|lid)$/);
  const phoneNumber = value.phoneNumber === undefined
    ? undefined
    : exactProviderAlias(value.phoneNumber, /^(?:\d+:\d+|\d+)@s\.whatsapp\.net$/);
  const lid = value.lid === undefined
    ? undefined
    : exactProviderAlias(value.lid, /^(?:\d+:\d+|\d+)@lid$/);
  if (
    !jid
    || (value.phoneNumber !== undefined && !phoneNumber)
    || (value.lid !== undefined && !lid)
  ) {
    return undefined;
  }
  return {
    jid,
    ...(phoneNumber ? { phoneNumber } : {}),
    ...(lid ? { lid } : {})
  };
}

function exactProviderAlias(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === 'string' && value === value.trim() && pattern.test(value)
    ? value
    : undefined;
}

function optionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
  return wid.endsWith('@s.whatsapp.net');
}

function isLidWid(wid: string): boolean {
  return wid.endsWith('@lid');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function deliveryUnknownError(message: string, cause: unknown): TransportDeliveryError {
  return new TransportDeliveryError(message, 'unknown', 'delivery_unknown', { cause });
}

function remoteVerificationError(message: string): TransportDeliveryError {
  return new TransportDeliveryError(message, 'unknown', 'remote_verification_failed');
}
