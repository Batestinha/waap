import { setTimeout as delay } from 'node:timers/promises';
import { MESSAGE_SEARCH_PAGE, messageSearchSnippet, operatorMessageSearchQuery, usesRecentMessageWindow, type MessageSearchCursor, type MessageSearchRow } from './operatorMessageSearch';
import { messageStanzaSql, pinnedMessagesQuery, starredMessagesQuery, type StarCursor } from '../chatState/messageMarkerReads';
import type { readRuntimeAccountIdentityMatcher } from '../identity/identityAddressService';
import { archiveMessageContentSchema, type ArchiveMessageContent } from '../transport/archiveMessageContent';
import { archiveAvatarMime, archiveAvatarToken, avatarAddresses, chooseArchiveAvatars } from './archiveAvatarChoice';
import { nativeContentSchema, type NativeContent } from '../whatsappControls/nativeContent';
import { publicMessageText } from './chatArchiveMessagePreview';
import { isActivePinNotice, legacyPinDurationMs } from './pinNotice';
import type { ArchivedStickerMessage } from './archivedStickerSend';
import { ChatArchiveSkipReason, ChatArchiveReplayResult } from '../../../packages/plugin-sdk/src/archive-policy';
export { type ChatArchiveSkipReason, type ChatArchiveReplayResult } from '../../../packages/plugin-sdk/src/archive-policy';
import { createHash, randomUUID } from 'node:crypto';
import { isSuppressedArchiveMessageId, SensitiveMessageSuppressionService } from './sensitiveMessageSuppression';
import { ChatContext as PrismaChatContext, EnrollmentStatus, Prisma, BotProfileKind, type PrismaClient, type BotProfile } from '@prisma/client';
import { lineageBindings, type ArchiveView } from './chatArchiveLineage';
import { prisma } from '../db/prisma';
import { logger } from '../logging/logger';
import {
  isPollVoteEvent,
  normalizedMessagePayloadSchema,
  type ChatContext,
  type ChatHistoryArchiveReadback,
  type ChatHistoryPreparationResult,
  type ChatHistorySyncResult,
  type ChatHistorySyncSeedMessage,
  type DownloadedMedia,
  type NormalizedMessage,
  type NormalizedLocation,
  type NormalizedMessageMention,
  type NormalizedMessagePayload,
  type ObjectStateUpdate,
  type PollVoteEvent,
  type PollVoteUpdate,
  type TransportAdapter
} from '../transport/transportTypes';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../tenancy/accountTenant';
import { parseSerializedWhatsAppMessageId, serializeWhatsAppMessageKey, whatsAppMessageIdLookup } from '../transport/messageIds';
import { archiveMessageKey } from './chatArchiveMessageKey';
import { archiveAlbumKey, archiveAlbumQuotes } from './chatArchiveAlbumQuotes';
import { archiveLiveOverlap } from './chatArchiveLiveWindow';
import type { ArchiveBindingWindow } from './chatArchiveWebMessageQuery';
import { comparePollVoteRevisions } from '../transport/pollVoteOrdering';
import { LocalChatArchiveMediaStore, type ChatArchiveMediaStore } from './chatArchiveMediaStore';
import {
  eventResponseStateAt,
  liveLocationStateAt,
  parseChatArchiveObjectStatePayload,
  pollStateAt,
  type ChatArchiveEventResponseState,
  type ChatArchiveLiveLocationState,
  type ChatArchiveObjectStateEvent,
  type ChatArchiveObjectStateEventKind,
  type ChatArchiveObjectStatePayload,
  type ChatArchivePollState
} from './chatArchiveObjectState';
import { buildChatArchiveObjectView, promptOptionLabels, type ChatArchiveObjectView } from './chatArchiveObjectView';
import {
  classifyChatArchiveRow,
  type ChatArchiveDisposition,
  type ChatArchiveRowDisposition
} from './chatArchiveVisibility';
import {
  IdentityAddressService,
  type StableIdentityAddressResolution
} from '../identity/identityAddressService';

export type ChatArchiveSearchMode = 'literal' | 'tokens';







export interface ChatArchiveMessageOptions {
  chatDisplayName?: string | undefined;
  groupId?: string | undefined;
  receivedAt?: Date | undefined;
  language?: string | undefined;
  downloadMedia?: ((messageId: string) => Promise<DownloadedMedia | null>) | undefined;
  downloadProfilePicture?: ((wid: string) => Promise<DownloadedMedia | null>) | undefined;
}

export interface ChatArchiveServiceOptions {
  mediaStore?: ChatArchiveMediaStore | undefined;
  runtimeBindingId?: string | undefined;
  archiveShadowStore?: Pick<TransportAdapter, 'deleteArchiveShadows'> | undefined;
  identityAddresses?: Pick<IdentityAddressService, 'contactLookupAddresses' | 'resolvePersistedStableIdentities'> | undefined;
  /** Archive succession and crew sharing (chatArchiveLineage.ts): whose archive this bot reads. */
  lineage?: (() => Promise<ArchiveView>) | undefined;
}

export type ChatArchiveWriteResult =
  | {
      archived: true;
      waMessageId: string;
      searchDocumentId?: string | undefined;
      chatId: string;
      archiveDisposition?: ChatArchiveDisposition | undefined;
      expiresAt?: Date | undefined;
    }
  | {
      archived: false;
      reason: ChatArchiveSkipReason;
      chatId: string;
    };

export type ChatArchiveEligibleWriteResult =
  | (Extract<ChatArchiveWriteResult, { archived: true }> & {
      groupId?: string | undefined;
      unitIds: string[];
    })
  | Extract<ChatArchiveWriteResult, { archived: false }>;

export type ChatArchiveObjectStateWriteResult =
  | {
      archived: true;
      eventId: string;
      chatId: string;
      sourceWaMsgId: string;
      targetWaMsgId: string;
    }
  | {
      archived: false;
      reason: 'invalid-event' | 'target-not-archived' | 'target-redacted' | 'target-expired';
      sourceWaMsgId: string;
      targetWaMsgId: string;
    };

export interface ChatArchiveObjectStateRecoveryResult {
  supported: boolean;
  fetched: number;
  archived: number;
  acknowledged: number;
  deferred: number;
}

interface ChatArchiveObjectStateCandidate {
  occurredAt?: Date | undefined;
  receivedAt?: Date | undefined;
  sourceWaMsgId: string;
  targetWaMsgId: string;
  archive: () => Promise<ChatArchiveObjectStateWriteResult>;
}

export interface ArchiveObjectStateEventInput {
  sourceWaMsgId: string;
  targetWaMsgId: string;
  chatId?: string | undefined;
  eventKind: ChatArchiveObjectStateEventKind;
  actorWid?: string | undefined;
  payload: ChatArchiveObjectStatePayload;
  occurredAt: Date;
  receivedAt?: Date | undefined;
  removed?: boolean | undefined;
}

export interface ChatArchiveSearchInput {
  query: string;
  mode?: ChatArchiveSearchMode | undefined;
  unitId?: string | undefined;
  unitIds?: string[] | undefined;
  chatIds?: string[] | undefined;
  authorWid?: string | undefined;
  mentionedWid?: string | undefined;
  since?: Date | undefined;
  until?: Date | undefined;
  includeExpired?: boolean | undefined;
  includeCommunityRootGroups?: boolean | undefined;
  limit?: number | undefined;
  now?: Date | undefined;
}

export interface ChatArchiveSearchHitCount {
  chatId: string;
  count: number;
}

export interface ChatArchiveSearchSnippetSelection {
  matchCount: number;
  totalMessageCount: number;
  searchDocumentIds: string[];
  matchDocumentId?: string | undefined;
  omittedBefore: boolean;
  omittedAfter: boolean;
  coversFullConversation: boolean;
}

export interface ChatArchiveListMessagesInput {
  query?: string | undefined;
  mode?: ChatArchiveSearchMode | undefined;
  chatId?: string | undefined;
  chatIds?: string[] | undefined;
  authorWid?: string | undefined;
  mentionedWid?: string | undefined;
  userContentOnly?: boolean;
  fromMe?: boolean | undefined;
  hasText?: boolean | undefined;
  mediaOnly?: boolean | undefined;
  snapshotAt?: Date | undefined;
  excludeCommandLike?: boolean | undefined;
  includeTimelineEventTargets?: boolean | undefined;
  includeLiveArrivals?: boolean | undefined;
  since?: Date | undefined;
  until?: Date | undefined;
  includeExpired?: boolean | undefined;
  includeCommunityRootGroups?: boolean | undefined;
  excludeHidden?: boolean | undefined;
  limit?: number | undefined;
  order?: 'asc' | 'desc' | undefined;
  now?: Date | undefined;
}

export interface ChatArchiveMessagePageInput extends Omit<
  ChatArchiveListMessagesInput,
  'includeTimelineEventTargets' | 'limit'
> {
  /** Live view only. Ordinary pages leave this unset and stay message-timestamp scoped. */
  includeTimelineEventTargets?: boolean | undefined;
  pageSize?: number | undefined;
  cursor?: string | undefined;
  bodyPreviewCharacters?: number | undefined;
  maxResponseBytes?: number | undefined;
  snapshotAt?: Date | undefined;
  includeAuthorIdentities?: boolean | undefined;
}

export interface ChatArchiveMessagePageItem {
  searchDocumentId: string;
  waMessageId: string;
  waMsgId: string;
  chatId: string;
  chatDisplayName?: string | null | undefined;
  groupId?: string | null | undefined;
  authorWid?: string | null | undefined;
  authorIdentity?: ChatArchiveAuthorIdentity | undefined;
  fromMe: boolean;
  timestamp: Date;
  messageType: string;
  archiveDisposition?: ChatArchiveDisposition | undefined;
  archiveDiagnosticType?: string | undefined;
  transportProviderId?: string | null | undefined;
  archiveObservationKind?: string | null | undefined;
  archiveSourceEventId?: string | null | undefined;
  archiveDetectedObjectTypes?: string[] | undefined;
  bodyPreview: string;
  bodyLength: number;
  bodyTruncated: boolean;
  hasMedia: boolean;
  media?: ChatArchiveMediaSummary[] | undefined;
}

export interface ChatArchiveMessagePage {
  items: ChatArchiveMessagePageItem[];
  pageInfo: {
    pageSize: number;
    returnedCount: number;
    asOf: Date;
    hasNextPage: boolean;
    nextCursor: string | null;
    hasPreviousPage: boolean;
    previousCursor: string | null;
    byteLimitReached: boolean;
  };
}

export interface ChatArchiveMessageSelectionMetrics {
  messageCount: number;
  bodyCharacterCount: number;
}

interface ArchiveAlbumVisibility {
  now?: Date | undefined;
  includeExpired?: boolean | undefined;
  snapshotAt?: Date | undefined;
  albumWindows?: readonly ArchiveBindingWindow[] | undefined;
}

interface ChatArchiveMessageDetailFilter extends ArchiveAlbumVisibility {
  chatId: string;
  /** Time bounds on quoted originals when the caller has already selected the detail rows. */
  since?: Date | undefined;
  until?: Date | undefined;
  /** The member archive resolves its own originals with its windowed canonical reader. */
  resolveReplyCopies?: boolean | undefined;
  includeActivity?: boolean | undefined;
  /** Maximum event-state time for a separately authorized historical selection. */
  stateAsOf?: Date | undefined;
  includeCommunityRootGroups?: boolean | undefined;
}

export type ChatArchiveMessageDetailInput = ChatArchiveMessageDetailFilter & (
  | {
      searchDocumentId: string;
      waMsgId?: never;
    }
  | {
      searchDocumentId?: never;
      waMsgId: string;
    }
);

export class ChatArchiveMessagePageCursorError extends Error {
  readonly code = 'INVALID_CHAT_ARCHIVE_MESSAGE_PAGE_CURSOR';

  constructor(message = 'Invalid or incompatible chat archive message page cursor.') {
    super(message);
    this.name = 'ChatArchiveMessagePageCursorError';
  }
}

interface ArchiveOwnerPredicate {
  OR?: ArchiveOwnerPredicate[];
  NOT?: ArchiveOwnerPredicate;
  runtimeBindingId?: string | { in: string[] };
  chatId?: { in?: string[]; notIn?: string[]; endsWith?: string };
  timestamp?: { gte?: Date; lt?: Date };
  otherCopies?: {none:{binding:{in:string[]}}};
}

function archiveOwnerSql(rule: ArchiveOwnerPredicate): Prisma.Sql {
  const conditions: Prisma.Sql[] = [];
  const { OR, NOT, runtimeBindingId, chatId, timestamp, otherCopies } = rule;
  if (OR) conditions.push(OR.length ? Prisma.sql`(${Prisma.join(OR.map(archiveOwnerSql), ' OR ')})` : Prisma.sql`FALSE`);
  if (NOT) conditions.push(Prisma.sql`NOT (${archiveOwnerSql(NOT)})`);
  if (typeof runtimeBindingId === 'string') conditions.push(Prisma.sql`d."runtimeBindingId" = ${runtimeBindingId}`);
  else if (runtimeBindingId) conditions.push(Prisma.sql`d."runtimeBindingId" = ANY(${runtimeBindingId.in}::text[])`);
  if (chatId?.in) conditions.push(Prisma.sql`d."chatId" = ANY(${chatId.in}::text[])`);
  if (chatId?.notIn) conditions.push(Prisma.sql`d."chatId" <> ALL(${chatId.notIn}::text[])`);
  if (chatId?.endsWith) conditions.push(Prisma.sql`right(d."chatId", ${chatId.endsWith.length}::int) = ${chatId.endsWith}`);
  if (timestamp?.gte) conditions.push(Prisma.sql`d.timestamp >= ${timestamp.gte}`);
  if (timestamp?.lt) conditions.push(Prisma.sql`d.timestamp < ${timestamp.lt}`);
  if (otherCopies) conditions.push(Prisma.sql`NOT EXISTS (
    SELECT 1 FROM "ArchivePeerCopy" peer WHERE peer."documentId"=d.id
      AND peer.binding=ANY(${otherCopies.none.binding.in}::text[]))`);
  return conditions.length ? Prisma.sql`(${Prisma.join(conditions, ' AND ')})` : Prisma.sql`TRUE`;
}

type ArchivePreviewRow = {
  id: string;
  chatId: string;
  timestamp: Date;
  authorWid: string | null;
  fromMe: boolean;
  bodyText: string;
  messageType: string;
  mentions: Array<{ mentionedWid: string; token: string; startOffset: number | null; length: number | null }>;
};

export interface ChatArchiveChatSummary {
  chatId: string;
  chatDisplayName?: string | null | undefined;
  context: ChatContext;
  groupId?: string | null | undefined;
  groupDisplayName?: string | null | undefined;
  enrollmentStatus?: string | null | undefined;
  communityChatId?: string | null | undefined;
  communityDisplayName?: string | null | undefined;
  archivedMessageCount: number;
  firstMessageAt?: Date | null | undefined;
  lastMessageAt?: Date | null | undefined;
  retired: boolean;
}

export interface ChatArchiveGroupContext {
  chatId: string;
  groupId: string;
  displayName?: string | null | undefined;
  enrollmentStatus?: string | null | undefined;
  unitIds: string[];
}

/** An archived message a native group-history share may carry, with its view-once record (null: not recorded). */
export interface GroupHistoryShareCandidate {
  message: ChatArchiveSearchResult;
  viewOnce: boolean | null;
}

export interface ChatArchiveSearchResult {
  searchDocumentId: string;
  waMessageId: string;
  waMsgId: string;
  chatId: string;
  chatDisplayName?: string | null | undefined;
  groupId?: string | null | undefined;
  authorWid?: string | null | undefined;
  authorIdentity?: ChatArchiveAuthorIdentity | undefined;
  fromMe: boolean;
  timestamp: Date;
  firstArchivedAt?: Date | undefined;
  messageType: string;
  archiveContent?: ArchiveMessageContent | undefined;
  archiveViewOnce?: boolean | undefined;
  archiveDisappearing?: boolean | undefined;
  archiveDisposition?: ChatArchiveDisposition | undefined;
  archiveDiagnosticType?: string | undefined;
  transportProviderId?: string | null | undefined;
  archiveObservationKind?: string | null | undefined;
  archiveSourceEventId?: string | null | undefined;
  archiveDetectedObjectTypes?: string[] | undefined;
  bodyText: string;
  nativeContent?: NativeContent;
  formState?: import('../whatsappControls/formReply').FormState | undefined;
  payload?: NormalizedMessagePayload | undefined;
  mentions: ChatArchiveMention[];
  replyTo?: ChatArchiveReply | undefined;
  reactions: ChatArchiveReaction[];
  /** When a reaction last changed. Removals count, although `reactions` leaves them out. */
  reactionsChangedAt?: Date | undefined;
  objectStateEvents?: ChatArchiveObjectStateEvent[] | undefined;
  pollState?: ChatArchivePollState | undefined;
  eventResponseState?: ChatArchiveEventResponseState | undefined;
  liveLocationState?: ChatArchiveLiveLocationState | undefined;
  objectView?: ChatArchiveObjectView | undefined;
  hasMedia: boolean;
  media?: ChatArchiveMediaSummary[] | undefined;
}

export interface ChatArchiveMention {
  wid: string;
  token: string;
  start?: number | null | undefined;
  length?: number | null | undefined;
  identity?: ChatArchiveAuthorIdentity | undefined;
}

export interface ChatArchiveReply {
  messageId: string;
  authorWid?: string | null | undefined;
  authorIdentity?: ChatArchiveAuthorIdentity | undefined;
  messageType?: string | null | undefined;
  bodyText?: string | null | undefined;
  hasMedia?: boolean | null | undefined;
}

export interface ChatArchiveReaction {
  sourceMessageId: string;
  reactorWid: string;
  reactorIdentity?: ChatArchiveAuthorIdentity | undefined;
  emoji: string;
  removed: boolean;
  timestamp: Date;
}

export interface ChatArchiveAuthorIdentity {
  /** Stable platform principal. All identity comparisons must use this field. */
  identityId: string;
  displayName?: string | undefined;
  canonicalWid?: string | undefined;
  referenceWid?: string | undefined;
  phoneNumber?: string | undefined;
  wids: string[];
  lids: string[];
  /** Authoritative raw address metadata. Never use these values to rederive identity. */
  aliases: string[];
}

export type ChatArchiveAvatarDataUrls = Map<string, string>;
export interface ChatArchiveAvatarLoadOptions {
  maxDataUrlCharacters?: number | undefined;
  prioritizeMessageOrder?: boolean | undefined;
}

export interface ChatArchiveMediaSummary {
  id: string;
  filename?: string | null | undefined;
  mimeType?: string | null | undefined;
  sizeBytes?: number | null | undefined;
  sha256?: string | null | undefined;
  retentionClass: string;
  expiresAt?: Date | null | undefined;
  storedAt: Date;
  hasBinary: boolean;
  availability?: 'retained' | 'oversized' | 'expired' | 'unavailable' | 'capture_missing' | undefined;
}

export interface ChatArchiveStickerMedia {
  mediaId: string;
  messageId: string;
  chatId: string;
  timestamp: Date;
  fromMe: boolean;
  mimeType: string;
  sizeBytes?: number;
  sha256?: string;
}

export interface ChatArchiveMediaDownload {
  media: ChatArchiveMediaSummary;
  chatId: string;
  buffer: Buffer;
}

export interface ChatArchiveMessageTypeSummary {
  messageCount: number;
  messageTypeCounts: Record<string, number>;
  placeholderMessageTypeCounts: Record<string, number>;
}

export interface ChatArchiveDiagnosticSummary {
  total: number;
  byDisposition: Record<string, number>;
  byReason: Record<string, number>;
  byMessageType: Record<string, number>;
  firstSeenAt?: Date | undefined;
  lastSeenAt?: Date | undefined;
  recent: ChatArchiveDiagnosticRecord[];
}

export interface ChatArchiveDiagnosticRecord {
  waMsgId: string;
  chatId: string;
  chatDisplayName?: string | null | undefined;
  timestamp: Date;
  messageType: string;
  disposition: Extract<ChatArchiveDisposition, 'technical_hidden' | 'unsupported_diagnostic'>;
  reason?: string | null | undefined;
  providerId?: string | null | undefined;
  observationKind?: string | null | undefined;
  sourceEventId?: string | null | undefined;
  detectedObjectTypes: string[];
}

export interface ChatArchiveRedactResult {
  redacted: boolean;
  waMsgId: string;
}

export interface ChatArchiveDeleteResult {
  chatId: string;
  deletedMessages: number;
  deletedMedia: number;
  deletedChat: boolean;
}

export interface ChatArchiveReplayOptions {
  since?: Date | undefined;
  until?: Date | undefined;
  limit?: number | undefined;
  fromMe?: boolean | undefined;
  chatDisplayName?: string | undefined;
  syncHistory?: boolean | undefined;
  syncWaitMs?: number | undefined;
}



const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const DEFAULT_MESSAGE_PAGE_LIMIT = 50;
const MAX_MESSAGE_PAGE_LIMIT = 100;
const DEFAULT_MESSAGE_PAGE_BODY_PREVIEW_CHARACTERS = 2_000;
const MAX_MESSAGE_PAGE_BODY_PREVIEW_CHARACTERS = 10_000;
const DEFAULT_MESSAGE_PAGE_MAX_RESPONSE_BYTES = 512 * 1024;
const MIN_MESSAGE_PAGE_MAX_RESPONSE_BYTES = 32 * 1024;
const MAX_MESSAGE_PAGE_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MESSAGE_PAGE_RESPONSE_ENVELOPE_BYTES = 4 * 1024;
const DEFAULT_REPLAY_LIMIT = 500;
const MAX_REPLAY_LIMIT = 5_000;
const HISTORY_SYNC_PAGE_SIZE = 50;
const DEFAULT_REPLAY_SYNC_WAIT_MS = 3_000;
const MAX_MESSAGE_LIST_LIMIT = 25_000;
/** WhatsApp shares at most 100 messages with a new member. */
const GROUP_HISTORY_SHARE_MAX_MESSAGES = 100;
const GROUP_HISTORY_SHARE_MAX_CONTROL_ROWS = 5_000;
const GROUP_HISTORY_DELETE_TYPES = ['message_deleted', 'revoked'];
const GROUP_HISTORY_DISAPPEARING_TYPES = [
  'disappearing', 'disappearing_message', 'disappearing_messages', 'disappearing_mode', 'ephemeral_setting', 'ephemeral_setting_change'
];
const MAX_ARCHIVE_AVATAR_BYTES = 2 * 1024 * 1024;
const ARCHIVE_AVATAR_RETRY_INTERVAL_MS = 60 * 60_000;
const ARCHIVE_AVATAR_BATCH = 4;
type ArchivePicture = import('../transport/transportTypes').ProfilePictureResult;
const ARCHIVE_AVATAR_REFRESH_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const ARCHIVE_AVATAR_DOWNLOAD_CONCURRENCY = 4;
const MAX_STORED_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_OBJECT_STATE_RECOVERY_BATCH = 1_000;
const MISSING_OBJECT_STATE_TARGET_RETRY_MS = 24 * 60 * 60 * 1_000;

export class ChatArchiveService {
  private readonly mediaStore: ChatArchiveMediaStore;
  private readonly sensitiveMessages: SensitiveMessageSuppressionService;
  private readonly runtimeBindingId: string;
  private readonly archiveShadowStore: Pick<TransportAdapter, 'deleteArchiveShadows'> | undefined;
  private readonly identityAddresses: Pick<IdentityAddressService, 'contactLookupAddresses' | 'resolvePersistedStableIdentities'>;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    options: ChatArchiveServiceOptions = {}
  ) {
    this.mediaStore = options.mediaStore ?? new LocalChatArchiveMediaStore();
    this.runtimeBindingId = resolveRuntimeBindingId(options.runtimeBindingId, whatsAppAccountId);
    this.archiveShadowStore = options.archiveShadowStore;
    this.lineageSource = options.lineage;
    this.sensitiveMessages = new SensitiveMessageSuppressionService(db, this.runtimeBindingId, this.whatsAppAccountId);
    this.identityAddresses = options.identityAddresses ?? new IdentityAddressService(db);
  }

  async archiveMessageIfEligible(
    message: NormalizedMessage,
    options: ChatArchiveMessageOptions = {}
  ): Promise<ChatArchiveEligibleWriteResult> {
    if (!await this.sensitiveMessages.sanitize(message)) return skipped(message, 'redacted-message');
    const group = message.context === 'group' ? await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(message.chatId),
      select: { id: true, chatId: true, displayName: true, chatProfiles: { select: { botProfileId: true } } }
    }) : null;
    const groupContext = group ? {
      groupId: group.id, displayName: archiveChatDisplayName(group.displayName, group.chatId),
      unitIds: uniqueStrings(group.chatProfiles.map(link => link.botProfileId))
    } : undefined;
    const result = await this.archiveMessage(message, {
      ...options,
      groupId: groupContext?.groupId,
      chatDisplayName: options.chatDisplayName ?? groupContext?.displayName ?? privateChatDisplayName(message),
    });
    return result.archived
      ? {
          ...result,
          ...(groupContext?.groupId ? { groupId: groupContext.groupId } : {}),
          unitIds: groupContext?.unitIds ?? []
        }
      : result;
  }

  /** Include hidden and redacted rows so recovery cannot recreate removed content. */
  async knownArchiveKeys(chatId: string, messages: Array<Pick<NormalizedMessage, 'timestamp' | 'id'>>): Promise<Set<string>> {
    if (!messages.length) return new Set();
    const group = chatId.endsWith('@g.us');
    const rows = await this.db.waMessage.findMany({
      where: {
        chatId,
        OR: [
          { runtimeBindingId: this.runtimeBindingId, waMsgId: { in: messages.map(m => m.id) } },
          ...(group ? [{ timestamp: { in: messages.map(m => m.timestamp) },
            searchDocument: { is: await this.messageOwnerWhere() } }] : [])
        ]
      },
      select: { waMsgId: true }
    });
    return new Set(rows.map(row => archiveMessageKey(chatId, row.waMsgId)));
  }

  async replayChatHistoryIfEligible(
    transport: TransportAdapter,
    chatId: string,
    options: ChatArchiveReplayOptions = {}
  ): Promise<ChatArchiveReplayResult> {
    const replayLimit = normalizeReplayLimit(options.limit);
    const fetchOptions = {
      limit: replayLimit,
      ...(options.fromMe !== undefined ? { fromMe: options.fromMe } : {})
    };
    const oldestMessage = options.syncHistory === false
      ? undefined
      : await this.oldestArchivedMessageForHistorySync(chatId);
    let historyPreparation = await this.prepareChatHistoryBeforeReplay(transport, chatId, {
      ...options,
      oldestMessage,
      syncMessageCount: replayHistorySyncPageSize(replayLimit),
      syncWaitMs: options.syncWaitMs ?? DEFAULT_REPLAY_SYNC_WAIT_MS
    });
    let historyReadback = await this.readChatHistoryForReplay(transport, chatId, fetchOptions);
    let messages = historyReadback.messages;
    // A successful peer request is asynchronous. On a cold journal, allow one
    // more local read before deciding the phone did not supply a page. An
    // empty page offers no new anchor for another WhatsApp request.
    if (!messages.length && historyPreparation.historySync?.started) {
      const waitMs = Math.min(DEFAULT_REPLAY_SYNC_WAIT_MS, options.syncWaitMs ?? DEFAULT_REPLAY_SYNC_WAIT_MS);
      if (waitMs > 0) await delay(waitMs);
      const refreshed = await this.readChatHistoryForReplay(transport, chatId, fetchOptions);
      if (refreshed.messages.length) {
        historyReadback = refreshed;
        messages = refreshed.messages;
      }
    }
    let progress = replayHistoryProgress(messages);
    const syncRounds = options.syncHistory === false ? 1 : replayHistorySyncRoundLimit(replayLimit);
    for (let round = 1; round < syncRounds; round += 1) {
      if (!messages.length || messages.length >= replayLimit || historyPreparation.historySync?.started !== true) {
        break;
      }
      historyPreparation = await this.prepareChatHistoryBeforeReplay(transport, chatId, {
        ...options,
        oldestMessage,
        syncMessageCount: replayHistorySyncPageSize(replayLimit - messages.length),
        syncWaitMs: options.syncWaitMs ?? DEFAULT_REPLAY_SYNC_WAIT_MS
      });
      const nextReadback = await this.readChatHistoryForReplay(transport, chatId, fetchOptions);
      const nextMessages = nextReadback.messages;
      // Never discard an already fetched page if the provider journal resets.
      if (!nextMessages.length) break;
      const nextProgress = replayHistoryProgress(nextMessages);
      messages = nextMessages;
      historyReadback = nextReadback;
      if (!replayHistoryProgressed(progress, nextProgress)) {
        break;
      }
      progress = nextProgress;
    }
    let considered = 0;
    let archived = 0;
    const skippedReasons: Partial<Record<ChatArchiveSkipReason, number>> = {};

    for (const message of messages) {
      if (message.chatId !== chatId) {
        continue;
      }
      if (options.since && message.timestamp < options.since) {
        continue;
      }
      if (options.until && message.timestamp >= options.until) {
        continue;
      }
      considered += 1;
      const result = await this.archiveMessageIfEligible(message, {
        chatDisplayName: options.chatDisplayName,
        downloadMedia: (messageId) => transport.downloadMedia(messageId),
        ...(transport.downloadProfilePicture
          ? { downloadProfilePicture: (wid) => transport.downloadProfilePicture?.(wid) ?? Promise.resolve(null) }
          : {})
      });
      if (result.archived) {
        archived += 1;
      } else {
        skippedReasons[result.reason] = (skippedReasons[result.reason] ?? 0) + 1;
      }
    }

    await this.reconcileReplayedObjectStateUpdates(transport, historyReadback, {
      chatId,
      since: options.since,
      until: options.until
    });

    await this.reconcileReplayedPollVotes(transport, messages, {
      chatId,
      since: options.since,
      until: options.until
    });

    if (transport.downloadProfilePicture) {
      await this.refreshArchivedChatAvatars(
        chatId,
        (wid) => transport.downloadProfilePicture?.(wid) ?? Promise.resolve(null)
      ).catch(() => undefined);
    }

    return {
      chatId,
      historyPreparation,
      ...(historyPreparation.historySync ? { historySync: historyPreparation.historySync } : {}),
      fetched: messages.length,
      considered,
      archived,
      skipped: considered - archived,
      skippedReasons,
      ...(options.since ? { since: options.since } : {}),
      ...(options.until ? { until: options.until } : {})
    };
  }

  private async readChatHistoryForReplay(
    transport: TransportAdapter,
    chatId: string,
    options: { limit: number; fromMe?: boolean | undefined }
  ): Promise<ChatHistoryArchiveReadback> {
    if (typeof transport.getChatHistoryForArchive === 'function') {
      return transport.getChatHistoryForArchive(chatId, options);
    }
    return {
      messages: await transport.getChatMessages(chatId, options),
      pollVotes: [],
      objectStateUpdates: []
    };
  }

  private async reconcileReplayedObjectStateUpdates(
    transport: TransportAdapter,
    readback: ChatHistoryArchiveReadback,
    input: { chatId: string; since?: Date | undefined; until?: Date | undefined }
  ): Promise<void> {
    const updates = [
      ...readback.pollVotes
        .filter((vote) => !vote.pollChatId || vote.pollChatId === input.chatId)
        .map((vote) => ({
          occurredAt: vote.interactedAt,
          receivedAt: vote.receivedAt,
          sourceWaMsgId: vote.sourceWaMsgId,
          targetWaMsgId: vote.pollWaMsgId,
          archive: () => this.archivePollVote(vote)
        })),
      ...readback.objectStateUpdates
        .filter((update) => update.chatId === input.chatId)
        .map((update) => ({
          occurredAt: update.occurredAt,
          sourceWaMsgId: update.sourceWaMsgId,
          targetWaMsgId: update.targetWaMsgId,
          archive: () => this.archiveTransportObjectStateUpdate(update)
        }))
    ].filter((update) =>
      update.sourceWaMsgId.trim()
      && update.occurredAt instanceof Date
      && Number.isFinite(update.occurredAt.getTime())
      && (!input.since || update.occurredAt >= input.since)
      && (!input.until || update.occurredAt < input.until)
    ).sort(compareObjectStateCandidates);
    await this.archiveAndResolveObjectStateCandidates(transport, updates).catch(() => undefined);
  }

  async recoverPendingObjectStateUpdates(
    transport: TransportAdapter,
    limit = 250,
    now: Date = new Date(),
    onArchived?: (chatId: string) => void
  ): Promise<ChatArchiveObjectStateRecoveryResult> {
    if (!transport.getPendingObjectStateUpdates || !transport.acknowledgeObjectStateUpdates) {
      return { supported: false, fetched: 0, archived: 0, acknowledged: 0, deferred: 0 };
    }
    const boundedLimit = Math.min(MAX_OBJECT_STATE_RECOVERY_BATCH, Math.max(1, Math.floor(limit)));
    const readback = await transport.getPendingObjectStateUpdates(boundedLimit);
    const rawCandidates: ChatArchiveObjectStateCandidate[] = [
      ...readback.pollVotes.map((vote) => ({
        occurredAt: vote.interactedAt,
        receivedAt: vote.receivedAt,
        sourceWaMsgId: vote.sourceWaMsgId,
        targetWaMsgId: vote.pollWaMsgId,
        archive: () => this.archivePollVote(vote)
      })),
      ...readback.objectStateUpdates.map((update) => ({
        occurredAt: update.occurredAt,
        sourceWaMsgId: update.sourceWaMsgId,
        targetWaMsgId: update.targetWaMsgId,
        archive: () => this.archiveTransportObjectStateUpdate(update)
      }))
    ];
    const candidates = rawCandidates
      .filter((candidate) => candidate.sourceWaMsgId.trim())
      .sort(compareObjectStateCandidates);
    const resolved = await this.archiveAndResolveObjectStateCandidates(transport, candidates, now, onArchived);
    return {
      supported: true,
      fetched: rawCandidates.length,
      archived: resolved.archived,
      acknowledged: resolved.acknowledged,
      deferred: resolved.deferred + rawCandidates.length - candidates.length
    };
  }

  private async archiveAndResolveObjectStateCandidates(
    transport: Pick<
      TransportAdapter,
      'acknowledgeObjectStateUpdates' | 'deleteArchiveShadows'
    >,
    candidates: readonly ChatArchiveObjectStateCandidate[],
    now: Date = new Date(),
    onArchived?: (chatId: string) => void
  ): Promise<{ archived: number; acknowledged: number; deferred: number }> {
    const sourcesToAcknowledge: string[] = [];
    const privacyTerminalCandidates: ChatArchiveObjectStateCandidate[] = [];
    const missingTargetRetryCutoff = now.getTime() - MISSING_OBJECT_STATE_TARGET_RETRY_MS;
    let archived = 0;
    let deferred = 0;

    for (const candidate of candidates) {
      try {
        const result = await candidate.archive();
        if (result.archived) {
          archived += 1;
          sourcesToAcknowledge.push(candidate.sourceWaMsgId);
          onArchived?.(result.chatId);
          continue;
        }
        if (result.reason === 'invalid-event') {
          sourcesToAcknowledge.push(candidate.sourceWaMsgId);
          continue;
        }
        if (result.reason === 'target-redacted' || result.reason === 'target-expired') {
          privacyTerminalCandidates.push(candidate);
          continue;
        }
        if (objectStateCandidateTime(candidate) <= missingTargetRetryCutoff) {
          privacyTerminalCandidates.push(candidate);
          continue;
        }
        deferred += 1;
      } catch {
        deferred += 1;
      }
    }

    if (privacyTerminalCandidates.length > 0) {
      try {
        await this.deleteTerminalObjectStateShadows(transport, privacyTerminalCandidates);
        sourcesToAcknowledge.push(...privacyTerminalCandidates.map((candidate) => candidate.sourceWaMsgId));
      } catch {
        deferred += privacyTerminalCandidates.length;
      }
    }

    const uniqueSourceWaMsgIds = uniqueStrings(sourcesToAcknowledge);
    if (uniqueSourceWaMsgIds.length > 0) {
      await transport.acknowledgeObjectStateUpdates?.(uniqueSourceWaMsgIds);
    }
    return {
      archived,
      acknowledged: uniqueSourceWaMsgIds.length,
      deferred
    };
  }

  private async deleteTerminalObjectStateShadows(
    transport: Pick<TransportAdapter, 'deleteArchiveShadows'>,
    candidates: readonly ChatArchiveObjectStateCandidate[]
  ): Promise<void> {
    const shadowStore = transport.deleteArchiveShadows ? transport : this.archiveShadowStore;
    if (!shadowStore?.deleteArchiveShadows) {
      throw new Error('Archive shadow deletion is unavailable for terminal object state cleanup.');
    }
    const targetWaMsgIds = uniqueStrings(candidates.map((candidate) => candidate.targetWaMsgId));
    for (let offset = 0; offset < targetWaMsgIds.length; offset += MAX_OBJECT_STATE_RECOVERY_BATCH) {
      await shadowStore.deleteArchiveShadows({
        messageIds: targetWaMsgIds.slice(offset, offset + MAX_OBJECT_STATE_RECOVERY_BATCH)
      });
    }
  }

  private async reconcileReplayedPollVotes(
    transport: TransportAdapter,
    messages: readonly NormalizedMessage[],
    input: { chatId: string; since?: Date | undefined; until?: Date | undefined }
  ): Promise<void> {
    const pollIds = [...new Set(messages
      .filter((message) => message.chatId === input.chatId)
      .filter((message) => !input.since || message.timestamp >= input.since)
      .filter((message) => !input.until || message.timestamp < input.until)
      .filter((message) => message.payload?.kind === 'poll')
      .map((message) => message.id))];
    for (const pollWaMsgId of pollIds) {
      const readback = await transport.getPollVotes(pollWaMsgId).catch(() => undefined);
      if (!readback || readback.coverage !== 'complete') {
        continue;
      }
      for (const vote of readback.votes.filter(isPollVoteEvent)) {
        if (
          (input.since && (!vote.interactedAt || vote.interactedAt < input.since))
          || (input.until && (!vote.interactedAt || vote.interactedAt >= input.until))
        ) {
          continue;
        }
        await this.archivePollVote(vote).catch(() => undefined);
      }
    }
  }

  private async prepareChatHistoryBeforeReplay(
    transport: TransportAdapter,
    chatId: string,
    options: ChatArchiveReplayOptions & { syncMessageCount?: number | undefined; oldestMessage?: ChatHistorySyncSeedMessage | undefined }
  ): Promise<ChatHistoryPreparationResult> {
    return transport.prepareChatHistoryForArchive(chatId, {
      syncHistory: options.syncHistory,
      syncWaitMs: options.syncWaitMs,
      syncMessageCount: options.syncMessageCount,
      ...(options.oldestMessage ? { oldestMessage: options.oldestMessage } : {})
    });
  }

  private async oldestArchivedMessageForHistorySync(chatId: string): Promise<ChatHistorySyncSeedMessage | undefined> {
    const waMessage = (this.db as unknown as {
      waMessage?: {
        findFirst?: (args: {
          where: { runtimeBindingId: string; chatId: string };
          orderBy: { timestamp: 'asc' };
          select: { chatId: true; waMsgId: true; authorWid: true; fromMe: true; timestamp: true };
        }) => Promise<{
          chatId: string;
          waMsgId: string;
          authorWid: string | null;
          fromMe: boolean;
          timestamp: Date;
        } | null>;
      };
    }).waMessage;
    if (typeof waMessage?.findFirst !== 'function') {
      return undefined;
    }
    const row = await waMessage.findFirst({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        chatId
      },
      orderBy: { timestamp: 'asc' },
      select: {
        chatId: true,
        waMsgId: true,
        authorWid: true,
        fromMe: true,
        timestamp: true
      }
    });
    if (!row) {
      return undefined;
    }
    return {
      chatId: row.chatId,
      messageId: row.waMsgId,
      fromMe: row.fromMe,
      timestamp: row.timestamp,
      ...(row.authorWid ? { senderWid: row.authorWid } : {})
    };
  }

  async archiveMessage(
    message: NormalizedMessage,
    options: ChatArchiveMessageOptions = {}
  ): Promise<ChatArchiveWriteResult> {
    if (!await this.sensitiveMessages.sanitize(message)) return skipped(message, 'redacted-message');
    const bodyText = archiveBodyText(message);
    const searchText = archiveSearchText(message, bodyText);


    const groupId = options.groupId ?? (message.context === 'group' ? await this.resolveGroupId(message.chatId) : undefined);
    const context = toPrismaChatContext(message.context);
    const mentions = normalizedArchiveMentions(message.mentions);
    const incomingArchive = archiveMetadataForMessage(message, bodyText);
    const editMutation = archiveMessageEditMutation(message);
    const parsedNative = nativeContentSchema.safeParse(message.nativeContent);
    // A replay can omit a known projection. An explicit edit replaces it.
    const nativeContentJson = parsedNative.success ? parsedNative.data : editMutation ? Prisma.DbNull : undefined;
    const nativeData = nativeContentJson === undefined ? {} : { nativeContentJson };
    const mediaPlans = message.reaction || !isVisibleArchiveDisposition(incomingArchive.disposition)
      ? null
      : await this.prepareMediaArchive(message, options.downloadMedia);
    const shouldReconcileMedia = Boolean(mediaPlans?.length);
    const writtenStorageKeys: string[] = [];
    const storageKeyByPlanId = new Map<string, string>();
    const oldStorageKeys: string[] = [];

    try {
      for (const plan of mediaPlans ?? []) {
        if (!plan.buffer) {
          continue;
        }
        const storageKey = await this.mediaStore.write({
          whatsAppAccountId: this.whatsAppAccountId,
          mediaId: plan.id,
          buffer: plan.buffer
        });
        storageKeyByPlanId.set(plan.id, storageKey);
        writtenStorageKeys.push(storageKey);
      }
      const result = await runSerializableArchiveTransaction(this.db, async (tx) => {
        const existingMessage = await tx.waMessage.findUnique({
          where: {
            runtimeBindingId_waMsgId: {
              runtimeBindingId: this.runtimeBindingId,
              waMsgId: message.id
            }
          },
          select: {
            chatId: true,
            authorWid: true,
            fromMe: true,
            timestamp: true,
            messageType: true,
            archiveDisposition: true,
            archiveDiagnosticType: true,
            transportProviderId: true,
            archiveObservationKind: true,
            archiveSourceEventId: true,
            archiveDetectedObjectTypes: true,
            payloadJson: true,
            hasMedia: true,
            archiveViewOnce: true,
            archiveContentJson: true,
            archiveDisappearing: true,
            albumParentStanzaId: true,
            searchDocument: {
              select: {
                bodyText: true,
                searchText: true,
                language: true,
                expiresAt: true,
                redactedAt: true
              }
            },
            reply: {
              select: {
                targetWaMsgId: true,
                targetAuthorWid: true,
                targetMessageType: true,
                targetBodyText: true,
                targetHasMedia: true
              }
            }
          }
        });
        if (existingMessage?.searchDocument?.redactedAt) {
          return {
            archived: false as const,
            reason: 'redacted-message' as const,
            chatId: message.chatId
          };
        }
        const existingBodyText = existingMessage?.searchDocument?.bodyText ?? '';
        const existingSearchText = existingMessage?.searchDocument?.searchText ?? existingBodyText;
        const acceptsIncomingBody = Boolean(bodyText) || !existingBodyText;
        const mergedBodyText = bodyText || existingBodyText;
        const mergedSearchText = editMutation
          ? searchText || mergedBodyText
          : richerSearchText(existingSearchText, searchText || mergedBodyText);
        const mergedMessageType = selectArchiveMessageType({
          existingType: existingMessage?.messageType,
          incomingType: message.type,
          existingBodyText,
          incomingBodyText: bodyText,
          existingHasMedia: existingMessage?.hasMedia ?? false,
          incomingHasMedia: message.hasMedia,
          incomingReaction: Boolean(message.reaction)
        });
        const mergedTimestamp = earlierDate(existingMessage?.timestamp, message.timestamp);
        const mergedAuthorWid = existingMessage?.authorWid?.trim() || message.authorWid;
        const mergedHasMedia = Boolean(existingMessage?.hasMedia || message.hasMedia);
        const mergedPayloadJson = selectArchivePayloadJson(existingMessage?.payloadJson, message.payload);
        const previousContent = archiveMessageContentSchema.safeParse(existingMessage?.archiveContentJson).data;
        const observedContent = existingMessage && message.isHistoryMessage ? undefined
          : archiveMessageContentSchema.safeParse(message.archiveContent).data;
        const hidePreview = message.privacy?.viewOnce || existingMessage?.archiveViewOnce;
        const preview = hidePreview ? undefined : observedContent?.linkPreview;
        const archiveContent = Object.fromEntries(Object.entries({
          forwarded: previousContent?.forwarded ?? observedContent?.forwarded,
          forwardingScore: previousContent?.forwardingScore ?? observedContent?.forwardingScore,
          linkPreview: hidePreview || editMutation ? preview : previousContent?.linkPreview ?? preview
        }).filter(([, value]) => value !== undefined)) as Prisma.InputJsonObject;
        const archiveContentJson = Object.keys(archiveContent).length ? archiveContent
          : previousContent ? Prisma.DbNull : undefined;
        const parsedMergedPayload = normalizedMessagePayloadSchema.safeParse(mergedPayloadJson);
        const archiveMetadata = mergeArchiveMetadata({
          incoming: incomingArchive,
          existing: existingMessage
            ? {
                disposition: parseArchiveDisposition(existingMessage.archiveDisposition),
                diagnosticType: existingMessage.archiveDiagnosticType,
                providerId: existingMessage.transportProviderId,
                observationKind: existingMessage.archiveObservationKind,
                sourceEventId: existingMessage.archiveSourceEventId,
                detectedObjectTypes: parseArchiveDetectedObjectTypes(existingMessage.archiveDetectedObjectTypes),
                hasVisibleProjection: Boolean(existingMessage.searchDocument)
              }
            : undefined,
          merged: classifyChatArchiveRow({
            messageType: mergedMessageType,
            bodyText: mergedBodyText,
            hasMedia: mergedHasMedia,
            ...(parsedMergedPayload.success ? { payload: parsedMergedPayload.data } : {})
          })
        });

        await rememberChat(tx, {
          runtimeBindingId: this.runtimeBindingId,
          chatId: message.chatId,
          context,
          timestamp: mergedTimestamp,
          groupId,
          displayName: options.chatDisplayName
        });

        const association = message.albumAssociation;
        const albumFields = association && (!existingMessage?.albumParentStanzaId ||
          existingMessage.albumParentStanzaId === association.parentStanzaId)
          ? { albumParentStanzaId: association.parentStanzaId,
              ...(association.itemIndex !== undefined ? { albumItemIndex: association.itemIndex } : {}) }
          : {};

        const waMessage = await tx.waMessage.upsert({
          where: {
            runtimeBindingId_waMsgId: {
              runtimeBindingId: this.runtimeBindingId,
              waMsgId: message.id
            }
          },
          create: {
            runtimeBindingId: this.runtimeBindingId,
            waMsgId: message.id,
            chatId: message.chatId,
            authorWid: mergedAuthorWid,
            ...(message.fromPrimaryPhone === true && message.fromMe && { fromPrimaryPhone: true }),
            fromMe: message.fromMe,
            timestamp: mergedTimestamp,
            messageType: mergedMessageType,
            archiveDisposition: archiveMetadata.disposition,
            archiveDiagnosticType: archiveMetadata.diagnosticType ?? null,
            transportProviderId: archiveMetadata.providerId ?? null,
            archiveObservationKind: archiveMetadata.observationKind ?? null,
            archiveSourceEventId: archiveMetadata.sourceEventId ?? null,
            archiveDetectedObjectTypes: archiveDetectedObjectTypesJson(archiveMetadata.detectedObjectTypes),
            payloadJson: mergedPayloadJson,
            ...(archiveContentJson === undefined ? {} : { archiveContentJson }),
            bodyHash: mergedBodyText ? hashBody(mergedBodyText) : null,
            hasMedia: mergedHasMedia,
            ...archivePrivacyFields(message.privacy, existingMessage),
            ...(message.archive?.pinExpiresAt ? { archivePinExpiresAt: new Date(message.archive.pinExpiresAt) } : {}),
            ...albumFields,
            processedAt: new Date()
          },
          update: {
            chatId: existingMessage?.chatId || message.chatId,
            authorWid: mergedAuthorWid,
            ...(message.fromPrimaryPhone === true && message.fromMe && { fromPrimaryPhone: true }),
            fromMe: existingMessage?.fromMe ?? message.fromMe,
            timestamp: mergedTimestamp,
            messageType: mergedMessageType,
            archiveDisposition: archiveMetadata.disposition,
            archiveDiagnosticType: archiveMetadata.diagnosticType ?? null,
            transportProviderId: archiveMetadata.providerId ?? null,
            archiveObservationKind: archiveMetadata.observationKind ?? null,
            archiveSourceEventId: archiveMetadata.sourceEventId ?? null,
            archiveDetectedObjectTypes: archiveDetectedObjectTypesJson(archiveMetadata.detectedObjectTypes),
            payloadJson: mergedPayloadJson,
            ...(archiveContentJson === undefined ? {} : { archiveContentJson }),
            bodyHash: mergedBodyText ? hashBody(mergedBodyText) : null,
            hasMedia: mergedHasMedia,
            ...archivePrivacyFields(message.privacy, existingMessage),
            ...(message.archive?.pinExpiresAt ? { archivePinExpiresAt: new Date(message.archive.pinExpiresAt) } : {}),
            ...albumFields,
            processedAt: new Date()
          },
          select: { id: true }
        });

        const editTargetIsAvailable = Boolean(
          editMutation
          && existingMessage?.searchDocument
          && existingMessage.chatId === message.chatId
          && (
            !existingMessage.searchDocument.expiresAt
            || existingMessage.searchDocument.expiresAt.getTime() > (options.receivedAt ?? new Date()).getTime()
          )
        );
        if (editMutation && editTargetIsAvailable) {
          await tx.waObjectStateEvent.upsert({
            where: {
              runtimeBindingId_sourceWaMsgId: {
                runtimeBindingId: this.runtimeBindingId,
                sourceWaMsgId: editMutation.sourceEventId
              }
            },
            create: {
              runtimeBindingId: this.runtimeBindingId,
              sourceWaMsgId: editMutation.sourceEventId,
              targetWaMessageId: waMessage.id,
              targetWaMsgId: message.id,
              eventKind: 'MESSAGE_EDIT',
              actorWid: mergedAuthorWid || null,
              payloadJson: {
                version: 1,
                kind: 'message_edit',
                before: {
                  bodyText: existingBodyText,
                  messageType: existingMessage!.messageType,
                  hasMedia: existingMessage!.hasMedia
                },
                after: {
                  bodyText: mergedBodyText,
                  messageType: mergedMessageType,
                  hasMedia: mergedHasMedia
                }
              },
              occurredAt: editMutation.occurredAt,
              receivedAt: options.receivedAt ?? null,
              receiptOrderingReviewRequired: false,
              removed: false
            },
            update: {}
          });
        }

        if (message.reaction) {
          await tx.waMessageSearchDocument.deleteMany({ where: { waMessageId: waMessage.id } });
          await tx.waMessageReply.deleteMany({ where: { waMessageId: waMessage.id } });
          const reactedAt = message.reaction.senderTimestamp ?? message.timestamp;
          if (message.fromMe) {
            const previous = await tx.waMessageReaction.findUnique({ where: {
              runtimeBindingId_targetWaMsgId_reactorWid: { runtimeBindingId: this.runtimeBindingId,
                targetWaMsgId: message.reaction.targetMessageId, reactorWid: message.senderWid }
            }, select: { reactedAt: true, removed: true } });
            if (previous && (previous.reactedAt > reactedAt || (+previous.reactedAt === +reactedAt && previous.removed && !message.reaction.removed))) {
              return { archived: true as const, waMessageId: waMessage.id, chatId: message.chatId,
                archiveDisposition: archiveMetadata.disposition };
            }
          }
          await tx.waMessageReaction.deleteMany({
            where: {
              OR: [
                { sourceWaMessageId: waMessage.id },
                {
                  runtimeBindingId: this.runtimeBindingId,
                  targetWaMsgId: message.reaction.targetMessageId,
                  reactorWid: message.senderWid
                }
              ]
            }
          });
          await tx.waMessageReaction.create({
            data: {
              runtimeBindingId: this.runtimeBindingId,
              sourceWaMessageId: waMessage.id,
              targetWaMsgId: message.reaction.targetMessageId,
              reactorWid: message.senderWid,
              emoji: message.reaction.emoji,
              removed: message.reaction.removed,
              reactedAt
            }
          });
          return {
            archived: true as const,
            waMessageId: waMessage.id,
            chatId: message.chatId,
            archiveDisposition: archiveMetadata.disposition,
          };
        }

        await tx.waMessageReaction.deleteMany({ where: { sourceWaMessageId: waMessage.id } });

        if (message.replyTo) {
          const snapshot = message.replyTo.snapshot;
          await tx.waMessageReply.upsert({
            where: { waMessageId: waMessage.id },
            create: {
              waMessageId: waMessage.id,
              targetWaMsgId: message.replyTo.messageId,
              targetAuthorWid: snapshot?.authorWid ?? existingMessage?.reply?.targetAuthorWid ?? null,
              targetMessageType: snapshot?.type ?? existingMessage?.reply?.targetMessageType ?? null,
              targetBodyText: snapshot ? archiveBodyText(snapshot) : existingMessage?.reply?.targetBodyText ?? null,
              targetHasMedia: snapshot?.hasMedia ?? existingMessage?.reply?.targetHasMedia ?? null
            },
            update: {
              targetWaMsgId: message.replyTo.messageId,
              targetAuthorWid: snapshot?.authorWid ?? existingMessage?.reply?.targetAuthorWid ?? null,
              targetMessageType: snapshot?.type ?? existingMessage?.reply?.targetMessageType ?? null,
              targetBodyText: snapshot ? archiveBodyText(snapshot) : existingMessage?.reply?.targetBodyText ?? null,
              targetHasMedia: snapshot?.hasMedia ?? existingMessage?.reply?.targetHasMedia ?? null
            }
          });
        }

        if (!isVisibleArchiveDisposition(archiveMetadata.disposition)) {
          await tx.waMessageSearchDocument.deleteMany({
            where: {
              waMessageId: waMessage.id,
              redactedAt: null
            }
          });
          return {
            archived: true as const,
            waMessageId: waMessage.id,
            chatId: message.chatId,
            archiveDisposition: archiveMetadata.disposition,
          };
        }

        const document = await tx.waMessageSearchDocument.upsert({
          where: { waMessageId: waMessage.id },
          create: {
            waMessageId: waMessage.id,
            runtimeBindingId: this.runtimeBindingId,
            chatId: message.chatId,
            authorWid: mergedAuthorWid,
            fromMe: message.fromMe,
            timestamp: mergedTimestamp,
            paginationTimestamp: mergedTimestamp,
            messageType: mergedMessageType,
            bodyText: mergedBodyText,
            searchText: mergedSearchText,
            bodyLength: Array.from(mergedBodyText).length,
            ...nativeData,
            ...(options.language ? { language: options.language } : {}),
          },
          update: {
            runtimeBindingId: this.runtimeBindingId,
            chatId: existingMessage?.chatId || message.chatId,
            authorWid: mergedAuthorWid,
            fromMe: existingMessage?.fromMe ?? message.fromMe,
            timestamp: mergedTimestamp,
            messageType: mergedMessageType,
            bodyText: mergedBodyText,
            searchText: mergedSearchText,
            bodyLength: Array.from(mergedBodyText).length,
            ...nativeData,
            language: options.language ?? existingMessage?.searchDocument?.language ?? null,
            expiresAt: null,
            redactedAt: null,
            storedAt: new Date()
          },
          select: { id: true }
        });

        if (!existingMessage || mentions.length > 0 || (acceptsIncomingBody && Boolean(bodyText))) {
          await tx.waMessageMention.deleteMany({
            where: { searchDocumentId: document.id }
          });
          if (mentions.length > 0) {
            await tx.waMessageMention.createMany({
              data: mentions.map((mention, ordinal) => ({
                searchDocumentId: document.id,
                mentionedWid: mention.wid,
                token: mention.token,
                startOffset: mention.start ?? null,
                length: mention.length ?? null,
                ordinal
              })),
              skipDuplicates: false
            });
          }
        }

        if (shouldReconcileMedia) {
          const existingMedia = await tx.waMessageMedia.findMany({
            where: { waMessageId: waMessage.id },
            select: { storageKey: true }
          });
          const retainedBinary = existingMedia.some((row) => Boolean(row.storageKey));
          if (!retainedBinary || writtenStorageKeys.length > 0) {
            oldStorageKeys.push(...existingMedia.flatMap((row) => row.storageKey ? [row.storageKey] : []));
            await tx.waMessageMedia.deleteMany({ where: { waMessageId: waMessage.id } });
            for (const plan of mediaPlans ?? []) {
              await tx.waMessageMedia.create({
                data: {
                  id: plan.id,
                  runtimeBindingId: this.runtimeBindingId,
                  waMessageId: waMessage.id,
                  filename: plan.filename ?? null,
                  mimeType: plan.mimeType ?? null,
                  sizeBytes: plan.sizeBytes ?? null,
                  sha256: plan.sha256 ?? null,
                  storageKey: storageKeyByPlanId.get(plan.id) ?? null,
                  retentionClass: plan.retentionClass,
                  expiresAt: null,
                  ...(plan.storedAt ? { storedAt: plan.storedAt } : {})
                }
              });
            }
          }
        }

        return {
          archived: true as const,
          waMessageId: waMessage.id,
          searchDocumentId: document.id,
          chatId: message.chatId,
          archiveDisposition: archiveMetadata.disposition,
        };
      });
      const retainedKeys = new Set(writtenStorageKeys);
      await Promise.all(oldStorageKeys
        .filter((key) => !retainedKeys.has(key))
        .map((key) => this.mediaStore.delete(key).catch(() => undefined)));
      if (!result.archived) {
        await Promise.all(writtenStorageKeys.map((key) => this.mediaStore.delete(key).catch(() => undefined)));
      }
      if (result.archived && options.downloadProfilePicture) {
        await Promise.all([message.authorWid, message.chatId].map(wid => this.refreshAuthorAvatar(wid, options.downloadProfilePicture!).catch(() => undefined)));
      }
      return result;
    } catch (error) {
      await Promise.all(writtenStorageKeys.map((key) => this.mediaStore.delete(key).catch(() => undefined)));
      throw error;
    }
  }

  async archivePollVote(vote: PollVoteEvent, receivedAt?: Date): Promise<ChatArchiveObjectStateWriteResult> {
    const sourceWaMsgId = vote.sourceWaMsgId.trim();
    const targetWaMsgId = vote.pollWaMsgId.trim();
    const actorWid = vote.voterWid.trim();
    const selectedOptions = normalizePollVoteSelections(vote);
    const observedAt = receivedAt ?? new Date();
    return this.archiveObjectStateEvent({
      sourceWaMsgId,
      targetWaMsgId,
      ...(vote.pollChatId ? { chatId: vote.pollChatId } : {}),
      eventKind: 'POLL_VOTE',
      ...(actorWid ? { actorWid } : {}),
      payload: {
        version: 1,
        kind: 'poll_vote',
        selectedOptions
      },
      occurredAt: vote.interactedAt ?? observedAt,
      ...(vote.receivedAt || receivedAt ? { receivedAt: vote.receivedAt ?? receivedAt } : {}),
      removed: selectedOptions.length === 0
    });
  }

  async archiveTransportObjectStateUpdate(update: ObjectStateUpdate): Promise<ChatArchiveObjectStateWriteResult> {
    return this.archiveObjectStateEvent({
      sourceWaMsgId: update.sourceWaMsgId,
      targetWaMsgId: update.targetWaMsgId,
      chatId: update.chatId,
      eventKind: update.payload.kind === 'event_response' ? 'EVENT_RESPONSE' : 'LIVE_LOCATION',
      ...(update.actorWid ? { actorWid: update.actorWid } : {}),
      payload: update.payload,
      occurredAt: update.occurredAt,
      removed: update.removed
    });
  }

  async archiveObjectStateEvent(input: ArchiveObjectStateEventInput): Promise<ChatArchiveObjectStateWriteResult> {
    const sourceWaMsgId = input.sourceWaMsgId.trim();
    const targetWaMsgId = input.targetWaMsgId.trim();
    const actorWid = input.actorWid?.trim();
    let payload: ChatArchiveObjectStatePayload;
    try {
      payload = parseChatArchiveObjectStatePayload(input.payload);
    } catch {
      return { archived: false, reason: 'invalid-event', sourceWaMsgId, targetWaMsgId };
    }
    if (
      !sourceWaMsgId
      || !targetWaMsgId
      || !objectStateKindMatchesPayload(input.eventKind, payload)
      || !Number.isFinite(input.occurredAt.getTime())
    ) {
      return { archived: false, reason: 'invalid-event', sourceWaMsgId, targetWaMsgId };
    }

    return runSerializableArchiveTransaction(this.db, async (tx) => {
      const target = await tx.waMessage.findUnique({
        where: {
          runtimeBindingId_waMsgId: {
            runtimeBindingId: this.runtimeBindingId,
            waMsgId: targetWaMsgId
          }
        },
        select: {
          id: true,
          chatId: true,
          messageType: true,
          payloadJson: true,
          searchDocument: {
            select: { expiresAt: true, redactedAt: true }
          }
        }
      });
      if (!target) {
        return { archived: false as const, reason: 'target-not-archived' as const, sourceWaMsgId, targetWaMsgId };
      }
      if (!target.searchDocument || target.searchDocument.redactedAt) {
        return { archived: false as const, reason: 'target-redacted' as const, sourceWaMsgId, targetWaMsgId };
      }
      if (target.searchDocument.expiresAt && target.searchDocument.expiresAt.getTime() <= Date.now()) {
        return { archived: false as const, reason: 'target-expired' as const, sourceWaMsgId, targetWaMsgId };
      }
      if (
        (input.chatId?.trim() && target.chatId !== input.chatId.trim())
        || !archiveTargetSupportsStateKind(target, input.eventKind)
      ) {
        return { archived: false as const, reason: 'invalid-event' as const, sourceWaMsgId, targetWaMsgId };
      }

      const existing = await tx.waObjectStateEvent.findUnique({
        where: {
          runtimeBindingId_sourceWaMsgId: {
            runtimeBindingId: this.runtimeBindingId,
            sourceWaMsgId
          }
        },
        select: {
          targetWaMsgId: true,
          eventKind: true,
          actorWid: true,
          payloadJson: true,
          occurredAt: true,
          receivedAt: true,
          receiptOrderingReviewRequired: true,
          removed: true
        }
      });
      if (
        existing
        && (existing.targetWaMsgId !== targetWaMsgId || existing.eventKind !== input.eventKind)
      ) {
        return { archived: false as const, reason: 'invalid-event' as const, sourceWaMsgId, targetWaMsgId };
      }
      const existingPayload = existing
        ? safeParseChatArchiveObjectStatePayload(existing.payloadJson)
        : undefined;
      const retainExistingObservation = existingPayload !== undefined
        && normalizedPayloadCompleteness(existingPayload) > normalizedPayloadCompleteness(payload);
      const payloadJson = retainExistingObservation
        ? existingPayload as Prisma.InputJsonValue
        : payload as Prisma.InputJsonValue;
      const competingPollRevisions = input.eventKind === 'POLL_VOTE' && actorWid
        ? await tx.waObjectStateEvent.findMany({
            where: {
              runtimeBindingId: this.runtimeBindingId,
              targetWaMsgId,
              eventKind: 'POLL_VOTE',
              actorWid,
              occurredAt: input.occurredAt,
              NOT: { sourceWaMsgId }
            },
            select: { id: true, receivedAt: true }
          })
        : [];
      const receiptOrderingReviewRequired = Boolean(
        existing?.receiptOrderingReviewRequired
        || (
          competingPollRevisions.length > 0
          && (
            !input.receivedAt
            || competingPollRevisions.some((revision) => revision.receivedAt === null)
          )
        )
      );
      if (receiptOrderingReviewRequired && competingPollRevisions.length > 0) {
        await tx.waObjectStateEvent.updateMany({
          where: { id: { in: competingPollRevisions.map((revision) => revision.id) } },
          data: { receiptOrderingReviewRequired: true }
        });
      }
      const event = await tx.waObjectStateEvent.upsert({
        where: {
          runtimeBindingId_sourceWaMsgId: {
            runtimeBindingId: this.runtimeBindingId,
            sourceWaMsgId
          }
        },
        create: {
          runtimeBindingId: this.runtimeBindingId,
          sourceWaMsgId,
          targetWaMessageId: target.id,
          targetWaMsgId,
          eventKind: input.eventKind,
          actorWid: actorWid || null,
          payloadJson,
          occurredAt: input.occurredAt,
          receivedAt: input.receivedAt ?? null,
          receiptOrderingReviewRequired,
          removed: input.removed === true
        },
        update: {
          actorWid: existing?.actorWid || actorWid || null,
          payloadJson,
          occurredAt: existing && existing.occurredAt.getTime() < input.occurredAt.getTime()
            ? existing.occurredAt
            : input.occurredAt,
          receivedAt: existing?.receivedAt ?? input.receivedAt ?? null,
          receiptOrderingReviewRequired,
          removed: retainExistingObservation && existing ? existing.removed : input.removed === true
        },
        select: { id: true }
      });
      return {
        archived: true as const,
        eventId: event.id,
        chatId: target.chatId,
        sourceWaMsgId,
        targetWaMsgId
      };
    });
  }

  async search(input: ChatArchiveSearchInput): Promise<ChatArchiveSearchResult[]> {
    const where = await this.searchWhere(input);
    if (!where) {
      return [];
    }

    const rows = await this.db.waMessageSearchDocument.findMany({
      where,
      include: archiveRowInclude(),
      orderBy: {
        timestamp: 'desc'
      },
      take: clampLimit(input.limit)
    });

    return this.withAuthorIdentities(rows, stateAsOf(input.until, input.now), () => this.searchWhere(input, true), input);
  }

  async searchHitCounts(input: ChatArchiveSearchInput): Promise<ChatArchiveSearchHitCount[]> {
    const where = await this.searchWhere(input);
    if (!where) {
      return [];
    }
    const rows = await this.db.waMessageSearchDocument.groupBy({
      by: ['chatId'],
      where,
      _count: { chatId: true },
      orderBy: { chatId: 'asc' }
    });
    return rows.map((row) => ({
      chatId: row.chatId,
      count: row._count.chatId
    }));
  }

  /** Visible, retained message counts with the same filters as the reader. */
  async inboxMessageCounts(): Promise<Map<string, number>> {
    const where = await this.messageListWhere({}, { excludeHidden: true });
    const counts = new Map<string, number>();
    if (!where) return counts;
    const rows = await this.db.waMessageSearchDocument.groupBy({
      by: ['chatId', 'runtimeBindingId'], where, _count: { chatId: true }, orderBy: { chatId: 'asc' }
    });
    for (const row of rows) {
      const key = row.chatId.endsWith('@g.us') ? row.chatId : row.runtimeBindingId + '|' + row.chatId;
      counts.set(key, (counts.get(key) ?? 0) + row._count.chatId);
    }
    return counts;
  }

  async messageCountsByChat(input: ChatArchiveListMessagesInput = {}): Promise<ChatArchiveSearchHitCount[]> {
    const where = await this.messageListWhere(input, { excludeHidden: true });
    if (!where) return [];
    const rows = await this.db.waMessageSearchDocument.groupBy({
      by: ['chatId'], where, _count: { chatId: true }, orderBy: { chatId: 'asc' }
    });
    return rows.map(row => ({ chatId: row.chatId, count: row._count.chatId }));
  }

  /** Bounded list projections, without attachments, replies or raw transport metadata. */
  async messagePreviewsById(input: { searchDocumentIds: string[]; now?: Date | undefined }) {
    if (input.searchDocumentIds.length > 100) throw new TypeError('At most 100 chat previews are supported.');
    if (!input.searchDocumentIds.length) return [];
    const rows = await this.db.waMessageSearchDocument.findMany({
      where: { runtimeBindingId: this.readBindingFilter(), id: { in: uniqueStrings(input.searchDocumentIds) }, redactedAt: null,
        AND: [expirationPredicate({ now: input.now }), await this.sensitiveMessageExclusion(),
          { message: { is: { archiveDisposition: { notIn: ['technical_hidden', 'unsupported_diagnostic'] } } } }] },
      select: { id: true, chatId: true, timestamp: true, authorWid: true, fromMe: true, bodyText: true, messageType: true,
        mentions: { select: { mentionedWid: true, token: true, startOffset: true, length: true } } }
    });
    return this.formatMessagePreviews(rows);
  }

  private async formatMessagePreviews(rows: ArchivePreviewRow[]) {
    const addresses = uniqueStrings(rows.flatMap(row => [row.authorWid ?? '', ...row.mentions.map(mention => mention.mentionedWid)]));
    const identities = addresses.length ? await this.authorIdentities(addresses) : new Map<string, ChatArchiveAuthorIdentity>();
    return rows.map(row => {
      const authorName = identities.get(row.authorWid ?? '')?.displayName || (row.fromMe ? 'Topo & Maré' : 'Unknown participant');
      const text = publicMessageText(row.bodyText, row.mentions.map(mention => ({ wid: mention.mentionedWid, token: mention.token,
        start: mention.startOffset, length: mention.length, identity: identities.get(mention.mentionedWid) }))).replace(/\s+/gu, ' ').trim();
      const characters = Array.from(text);
      return { searchDocumentId: row.id, chatId: row.chatId, sentAt: row.timestamp.toISOString(), authorName,
        text: characters.slice(0, 160).join('') + (characters.length > 160 ? '…' : ''), type: row.messageType };
    });
  }

  async latestMessagePreviews(input: ChatArchiveListMessagesInput & { chatIds: string[] }) {
    if (input.chatIds.length > 100) throw new TypeError('At most 100 chats are supported.');
    if (!input.chatIds.length) return [];
    const where = await this.messageListWhere(input, { excludeHidden: true });
    if (!where) return [];
    const ids: string[] = [];
    for (let offset = 0; offset < input.chatIds.length; offset += 8) {
      const rows = await Promise.all(input.chatIds.slice(offset, offset + 8).map(chatId => this.db.waMessageSearchDocument.findFirst({
        where: { AND: [where, { chatId }] }, orderBy: [{ timestamp: 'desc' }, { id: 'desc' }], select: { id: true }
      })));
      ids.push(...rows.flatMap(row => row ? [row.id] : []));
    }
    return this.messagePreviewsById({ searchDocumentIds: ids, now: input.now });
  }

  /** A single literal match plus at most 15 visible neighbours on either side.
   * Multiple matches deliberately have no snippet: the caller must refine or export the chat.
   * Select IDs using keyset seeks so large conversations never need loading into memory. */
  async searchSnippetSelection(input: {
    chatId: string; query: string; snapshotAt: Date;
  }): Promise<ChatArchiveSearchSnippetSelection> {
    const empty: ChatArchiveSearchSnippetSelection = {
      matchCount: 0, totalMessageCount: 0, searchDocumentIds: [],
      omittedBefore: false, omittedAfter: false, coversFullConversation: false
    };
    const query = normalizeBodyText(input.query);
    if (!query) return empty;
    const base = await this.messageListWhere({ chatId: input.chatId, snapshotAt: input.snapshotAt }, { excludeHidden: true });
    if (!base) return empty;
    const matchWhere = { AND: [base, searchPredicate(query, 'literal')] };
    const [matchCount, totalMessageCount] = await Promise.all([
      this.db.waMessageSearchDocument.count({ where: matchWhere }),
      this.db.waMessageSearchDocument.count({ where: base })
    ]);
    if (matchCount !== 1) return { ...empty, matchCount, totalMessageCount };
    const match = await this.db.waMessageSearchDocument.findFirst({
      where: matchWhere, select: { id: true, paginationTimestamp: true }
    });
    if (!match) return { ...empty, totalMessageCount };
    const neighbours = (direction: 'lt' | 'gt', order: 'asc' | 'desc') => this.db.waMessageSearchDocument.findMany({
      where: { AND: [base, { OR: [
        { paginationTimestamp: { [direction]: match.paginationTimestamp } },
        { paginationTimestamp: match.paginationTimestamp, id: { [direction]: match.id } }
      ] }] },
      select: { id: true }, orderBy: [{ paginationTimestamp: order }, { id: order }], take: 16
    });
    const [before, after] = await Promise.all([neighbours('lt', 'desc'), neighbours('gt', 'asc')]);
    const searchDocumentIds = [...before.slice(0, 15).reverse(), match, ...after.slice(0, 15)].map(row => row.id);
    return {
      matchCount, totalMessageCount, searchDocumentIds, matchDocumentId: match.id,
      omittedBefore: before.length > 15, omittedAfter: after.length > 15,
      coversFullConversation: searchDocumentIds.length === totalMessageCount
    };
  }

  private async sensitiveMessageExclusion(): Promise<Prisma.WaMessageSearchDocumentWhereInput> {
    const exclusion = await this.sensitiveMessages.archiveExclusion();
    return Object.keys(exclusion).length ? { message: { is: exclusion } } : {};
  }

  private async searchWhere(
    input: ChatArchiveSearchInput,
    forReplyTargets = false
  ): Promise<Prisma.WaMessageSearchDocumentWhereInput | null> {
    const query = normalizeBodyText(input.query);
    if (!query) {
      return null;
    }
    await this.lineage(); // chat resolution below reads the lineage's bots
    const chatIdFilter = await this.resolveSearchChatIds(input);
    if (chatIdFilter.kind === 'none') {
      return null;
    }
    const communityRootExclusion = await this.communityRootGroupSearchPredicate(input);
    const owner = await this.ownerClauses();
    return {
      ...owner.top,
      redactedAt: null,
      AND: [
        ...owner.and,
        ...(!forReplyTargets ? [searchPredicate(query, input.mode ?? 'literal')] : []),
        communityRootExclusion,
        expirationPredicate(input),
        await this.sensitiveMessageExclusion(),
        ...(chatIdFilter.kind === 'some' ? [{ chatId: { in: chatIdFilter.chatIds } }] : []),
        ...(!forReplyTargets && input.authorWid ? [{ authorWid: input.authorWid }] : []),
        ...(!forReplyTargets && input.mentionedWid ? [{ mentions: { some: { mentionedWid: input.mentionedWid } } }] : []),
        ...(input.since ? [{ timestamp: { gte: input.since } }] : []),
        ...(input.until ? [{ timestamp: { lt: input.until } }] : [])
      ]
    };
  }

  async listMessages(input: ChatArchiveListMessagesInput = {}): Promise<ChatArchiveSearchResult[]> {
    const where = await this.messageListWhere(input);
    if (!where) {
      return [];
    }

    const rows = await this.db.waMessageSearchDocument.findMany({
      where,
      include: archiveRowInclude(),
      orderBy: [
        { timestamp: input.order ?? 'asc' },
        { id: input.order ?? 'asc' }
      ],
      ...(input.limit !== undefined ? { take: clampMessageListLimit(input.limit) } : {})
    });

    return this.withAuthorIdentities(rows, stateAsOf(input.until, input.now), () => this.messageListWhere({
      chatId: input.chatId, chatIds: input.chatIds, includeCommunityRootGroups: input.includeCommunityRootGroups,
      includeExpired: input.includeExpired, now: input.now, since: input.since, until: input.until, snapshotAt: input.snapshotAt
    }), input);
  }

  /**
   * Messages a native group-history share may carry, newest first: visible user content in `[since, until)`. Leaves
   * out messages deleted or edited since, those recorded as view-once or disappearing, and those older than the latest
   * change to disappearing messages (their own expiration is not archived). `viewOnce` is null where not recorded.
   */
  async groupHistoryShareCandidates(input: {
    chatId: string; since: Date; until: Date; limit: number; now?: Date | undefined;
    /** The share's own content rules. A candidate they refuse takes no place within the limit. */
    accept?: ((candidate: GroupHistoryShareCandidate) => boolean) | undefined;
  }): Promise<GroupHistoryShareCandidate[]> {
    // One more than a share holds lets a count tell that more messages qualify than fit.
    const limit = Math.max(1, Math.min(Math.floor(input.limit), GROUP_HISTORY_SHARE_MAX_MESSAGES + 1));
    const rows = (await this.listMessages({
      chatId: input.chatId, since: input.since, until: input.until, order: 'desc', limit: limit * 2, excludeHidden: true,
      ...(input.now ? { now: input.now } : {})
    })).filter((row) => (row.archiveDisposition ?? 'user_content') === 'user_content');
    if (!rows.length) return [];
    const [controls, flags] = await Promise.all([
      // Deletions and disappearing-mode changes can come after the join; both bound what may still be shared.
      this.db.waMessage.findMany({
        where: {
          runtimeBindingId: this.readBindingFilter(), chatId: input.chatId, timestamp: { gte: input.since },
          messageType: { in: [...GROUP_HISTORY_DELETE_TYPES, ...GROUP_HISTORY_DISAPPEARING_TYPES] }
        },
        select: { messageType: true, timestamp: true, reply: { select: { targetWaMsgId: true } } },
        orderBy: { timestamp: 'desc' },
        take: GROUP_HISTORY_SHARE_MAX_CONTROL_ROWS
      }),
      this.db.waMessage.findMany({
        where: { id: { in: rows.map((row) => row.waMessageId) } },
        select: {
          id: true, archiveViewOnce: true, archiveDisappearing: true,
          objectStateEvents: { where: { eventKind: 'MESSAGE_EDIT', removed: false }, select: { id: true }, take: 1 }
        }
      })
    ]);
    const deleted = new Set(controls.flatMap((row) =>
      GROUP_HISTORY_DELETE_TYPES.includes(row.messageType) && row.reply ? [archivedStanzaId(row.reply.targetWaMsgId, input.chatId)] : []));
    const disappearingChangedAt = controls.find((row) => GROUP_HISTORY_DISAPPEARING_TYPES.includes(row.messageType))?.timestamp;
    const byId = new Map(flags.map((row) => [row.id, row]));
    const candidates: GroupHistoryShareCandidate[] = [];
    for (const message of rows) {
      const flag = byId.get(message.waMessageId);
      if (!flag || flag.objectStateEvents.length || flag.archiveViewOnce === true || flag.archiveDisappearing === true ||
          deleted.has(archivedStanzaId(message.waMsgId, input.chatId)) ||
          (disappearingChangedAt && message.timestamp.getTime() <= disappearingChangedAt.getTime())) continue;
      const candidate = { message, viewOnce: flag.archiveViewOnce };
      if (input.accept && !input.accept(candidate)) continue;
      candidates.push(candidate);
      if (candidates.length >= limit) break;
    }
    return candidates;
  }

  async listMessagePage(input: ChatArchiveMessagePageInput = {}): Promise<ChatArchiveMessagePage> {
    const order = input.order ?? 'desc';
    const filterHash = messagePageFilterHash(this.runtimeBindingId, input, order);
    const cursor = input.cursor ? decodeMessagePageCursor(input.cursor) : undefined;
    if (cursor && (cursor.filterHash !== filterHash || cursor.order !== order)) {
      throw new ChatArchiveMessagePageCursorError();
    }
    const snapshotAt = cursor?.snapshotAt ?? validPageDate(input.snapshotAt ?? input.now ?? new Date(), 'snapshot');
    if (snapshotAt > (input.now ?? new Date())) throw new ChatArchiveMessagePageCursorError();
    const where = await this.messageListWhere({
      ...input,
      includeTimelineEventTargets: input.includeTimelineEventTargets === true,
      now: input.now ?? new Date()
    }, { excludeHidden: true });
    const pageSize = normalizeMessagePageLimit(input.pageSize);
    if (!where) {
      return emptyMessagePage(snapshotAt, pageSize);
    }

    const bodyPreviewCharacters = normalizeMessagePageBodyPreviewCharacters(input.bodyPreviewCharacters);
    const maxResponseBytes = normalizeMessagePageMaxResponseBytes(input.maxResponseBytes);
    const direction = cursor?.direction ?? 'forward';
    const queryOrder = direction === 'backward' ? reversePageOrder(order) : order;
    const rows = await this.db.waMessageSearchDocument.findMany({
      where: {
        AND: [
          where,
          { firstArchivedAt: { lte: snapshotAt } },
          ...(cursor ? [messagePageSeekPredicate(cursor, order)] : [])
        ]
      },
      select: archiveMessagePageRowSelect(),
      orderBy: [
        { paginationTimestamp: queryOrder },
        { id: queryOrder }
      ],
      take: pageSize + 1
    });
    const candidateRows = rows.slice(0, pageSize);
    const projected = candidateRows.map((row) => toMessagePageItem(row, bodyPreviewCharacters));
    const candidateItems = input.includeAuthorIdentities === false ? projected : await this.withPageAuthorIdentities(projected);
    const boundedItems = boundMessagePageItems(candidateItems, maxResponseBytes);
    const includedCount = boundedItems.length;
    const byteLimitReached = includedCount < candidateItems.length;
    const hasMoreInQueryDirection = rows.length > includedCount;
    const outputRows = candidateRows.slice(0, includedCount);
    const messages = direction === 'backward' ? [...boundedItems].reverse() : boundedItems;
    const orderedRows = direction === 'backward' ? [...outputRows].reverse() : outputRows;
    const hasPrevious = direction === 'backward' ? hasMoreInQueryDirection : Boolean(cursor);
    const hasNext = direction === 'backward' ? Boolean(cursor) : hasMoreInQueryDirection;
    const firstRow = orderedRows[0];
    const lastRow = orderedRows.at(-1);

    return {
      items: messages,
      pageInfo: {
        pageSize,
        returnedCount: messages.length,
        asOf: snapshotAt,
        hasNextPage: hasNext,
        nextCursor: hasNext && lastRow
          ? encodeMessagePageCursor(lastRow, snapshotAt, filterHash, order, 'forward')
          : null,
        hasPreviousPage: hasPrevious,
        previousCursor: hasPrevious && firstRow
          ? encodeMessagePageCursor(firstRow, snapshotAt, filterHash, order, 'backward')
          : null,
        byteLimitReached
      }
    };
  }

  async getMessageDetail(input: ChatArchiveMessageDetailInput): Promise<ChatArchiveSearchResult | null> {
    const chatId = input.chatId.trim();
    const searchDocumentId = input.searchDocumentId?.trim();
    const waMsgId = input.waMsgId?.trim();
    if (!chatId || Boolean(searchDocumentId) === Boolean(waMsgId)) {
      throw new TypeError('Chat archive message detail requires a chat ID and exactly one message identifier.');
    }
    const where = await this.messageListWhere({
      chatId,
      includeExpired: input.includeExpired,
      includeCommunityRootGroups: input.includeCommunityRootGroups,
      now: input.now
    }, { excludeHidden: true });
    if (!where) {
      return null;
    }
    const row = await this.db.waMessageSearchDocument.findFirst({
      where: {
        AND: [
          where,
          ...(searchDocumentId ? [{ id: searchDocumentId }] : []),
          ...(waMsgId ? [{ message: { is: { waMsgId } } }] : [])
        ]
      },
      include: archiveRowInclude()
    });
    if (!row) {
      return null;
    }
    if (input.includeActivity === false) {
      const result = toSearchResult(row);
      if (result.authorWid) {
        result.authorIdentity = requiredAuthorIdentity(await this.authorIdentities([result.authorWid]), result.authorWid);
      }
      return result;
    }
    const [result] = await this.withAuthorIdentities([row], input.stateAsOf ?? input.now ?? new Date(),
      input.resolveReplyCopies === false ? undefined : () => this.messageListWhere(input), input);
    return result ?? null;
  }

  /**
   * The visible message in one chat with this WhatsApp stanza ID. Quotes and
   * archive rows may serialize the same message key differently (with or
   * without the group participant), so this matches the stanza ID itself.
   */
  async findMessageByStanzaId(input: {
    chatId: string;
    messageId: string;
    includeCommunityRootGroups?: boolean | undefined;
    now?: Date | undefined;
  }): Promise<ChatArchiveSearchResult | null> {
    const chatId = input.chatId.trim();
    const stanzaId = (parseSerializedWhatsAppMessageId(input.messageId)?.stanzaId ?? input.messageId).trim();
    if (!chatId || !/^[A-Za-z0-9]{6,128}$/.test(stanzaId)) {
      return null;
    }
    const where = await this.messageListWhere({
      chatId,
      includeCommunityRootGroups: input.includeCommunityRootGroups,
      now: input.now
    }, { excludeHidden: true });
    if (!where) {
      return null;
    }
    const rows = await this.db.waMessageSearchDocument.findMany({
      where: { AND: [where, { message: { is: { waMsgId: { contains: stanzaId } } } }] },
      include: archiveRowInclude(),
      take: 5
    });
    const row = rows.find((candidate) => {
      const waMsgId = candidate.message.waMsgId;
      return waMsgId === stanzaId || parseSerializedWhatsAppMessageId(waMsgId)?.stanzaId === stanzaId;
    });
    if (!row) {
      return null;
    }
    const [result] = await this.withAuthorIdentities([row], input.now ?? new Date(), async () => where, input);
    return result ?? null;
  }

  /** Type, payload, and retained media for a sticker menu. Skips replies, reactions, and object-state rows. */
  async getStickerActionFacts(input: { chatId: string; searchDocumentId: string; now?: Date }): Promise<ArchivedStickerMessage | null> {
    const chatId = input.chatId.trim();
    const searchDocumentId = input.searchDocumentId.trim();
    if (!chatId || !searchDocumentId) return null;
    const now = input.now ?? new Date();
    const where = await this.messageListWhere({ chatId, includeCommunityRootGroups: true, now }, { excludeHidden: true });
    if (!where) return null;
    const row = await this.db.waMessageSearchDocument.findFirst({
      where: { AND: [where, { id: searchDocumentId }] },
      select: {
        messageType: true,
        message: { select: {
          waMsgId: true, payloadJson: true,
          media: { select: { id: true, filename: true, mimeType: true, sha256: true, storageKey: true, expiresAt: true, redactedAt: true } }
        } }
      }
    });
    if (!row?.message) return null;
    return {
      messageType: row.messageType,
      waMsgId: row.message.waMsgId,
      payloadJson: row.message.payloadJson ?? undefined,
      media: row.message.media.filter((media) => !media.redactedAt).map((media) => ({
        id: media.id, filename: media.filename, mimeType: media.mimeType, sha256: media.sha256,
        hasBinary: Boolean(media.storageKey), expiresAt: media.expiresAt
      }))
    };
  }

  async locateMessagePage(input: { chatId: string; messageId: string; order?: 'asc' | 'desc'; pageSize?: number }) {
    const snapshotAt = new Date();
    const order = input.order ?? 'desc';
    const size = normalizeMessagePageLimit(input.pageSize);
    const base = await this.messageListWhere({ chatId: input.chatId, now: snapshotAt }, { excludeHidden: true });
    if (!base) return null;
    const where = { AND: [base, { firstArchivedAt: { lte: snapshotAt } }] };
    const target = await this.db.waMessageSearchDocument.findFirst({ where: { AND: [where, {
      OR: [{ id: input.messageId }, { message: { is: { waMsgId: input.messageId } } }]
    }] },
      select: { id: true, paginationTimestamp: true } });
    if (!target) return null;
    const ahead = order === 'desc' ? 'gt' : 'lt';
    const rank = await this.db.waMessageSearchDocument.count({ where: { AND: [where,
      { OR: [{ paginationTimestamp: { [ahead]: target.paginationTimestamp } },
        { paginationTimestamp: target.paginationTimestamp, id: { [ahead]: target.id } }] }] } });
    const offset = Math.floor(rank / size) * size;
    const [boundary] = offset ? await this.db.waMessageSearchDocument.findMany({ where,
      select: { id: true, paginationTimestamp: true }, orderBy: [{ paginationTimestamp: order }, { id: order }],
      skip: offset - 1, take: 1 }) : [];
    return { schemaVersion: 1 as const, messageId: target.id, page: Math.floor(rank / size) + 1,
      snapshot: snapshotAt.toISOString(), cursor: boundary ? encodeMessagePageCursor(boundary, snapshotAt,
        messagePageFilterHash(this.runtimeBindingId, { chatId: input.chatId }, order), order, 'forward') : null };
  }

  async locatePage(input: Omit<ChatArchiveMessagePageInput, 'cursor'> & { page: number }) {
    const now = input.now ?? new Date();
    const snapshotAt = validPageDate(input.snapshotAt ?? now, 'snapshot');
    if (snapshotAt > now) throw new ChatArchiveMessagePageCursorError();
    const order = input.order ?? 'desc';
    const pageSize = normalizeMessagePageLimit(input.pageSize);
    const criteria = { ...input, snapshotAt };
    const base = await this.messageListWhere(criteria, { excludeHidden: true });
    const where: Prisma.WaMessageSearchDocumentWhereInput = base ?? { id: { in: [] } };
    const total = base ? await this.db.waMessageSearchDocument.count({ where }) : 0;
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(1, Math.trunc(input.page)), pageCount);
    const offset = (page - 1) * pageSize;
    const [boundary] = offset ? await this.db.waMessageSearchDocument.findMany({
      where,
      select: { id: true, paginationTimestamp: true },
      orderBy: [{ paginationTimestamp: order }, { id: order }],
      skip: offset - 1,
      take: 1
    }) : [];
    return {
      schemaVersion: 1 as const,
      cursor: boundary ? encodeMessagePageCursor(boundary, snapshotAt,
        messagePageFilterHash(this.runtimeBindingId, criteria, order), order, 'forward') : null,
      page,
      pageCount,
      snapshot: snapshotAt.toISOString()
    };
  }

  async resolveMessageDocumentIds(input: { chatId: string; waMsgIds: string[]; snapshotAt?: Date | undefined }) {
    const waMsgIds = uniqueStrings(input.waMsgIds);
    if (waMsgIds.length > MAX_MESSAGE_PAGE_LIMIT) {
      throw new TypeError(`Archive quote resolution accepts at most ${MAX_MESSAGE_PAGE_LIMIT} message IDs.`);
    }
    if (!waMsgIds.length) return new Map<string, string>();
    await this.lineage();
    const chatFilter = await this.resolveSearchChatIds({ query: '*', chatIds: [input.chatId] });
    if (chatFilter.kind !== 'some') return new Map<string, string>();
    const where = await this.messageListWhere({ chatId: input.chatId, snapshotAt: input.snapshotAt }, { excludeHidden: true, chatFilter });
    if (!where) return new Map<string, string>();
    const addresses = uniqueStrings(chatFilter.chatIds.flatMap(chatId => [
      chatId, chatId.replace(/@c\.us$/u, '@s.whatsapp.net'), chatId.replace(/@s\.whatsapp\.net$/u, '@c.us')
    ]));
    const lookups = waMsgIds.map(id => {
      const lookup = whatsAppMessageIdLookup(id);
      const key = parseSerializedWhatsAppMessageId(id);
      if (key && !key.remoteChatId.endsWith('@g.us') && addresses.includes(key.remoteChatId)) {
        lookup.ids = uniqueStrings([...lookup.ids, ...addresses.map(remoteChatId => serializeWhatsAppMessageKey({ ...key, remoteChatId })!)]);
      }
      return { id, ...lookup };
    });
    const rows = await this.db.waMessageSearchDocument.findMany({
      where: { AND: [where, { message: { is: { OR: [
        { waMsgId: { in: uniqueStrings(lookups.flatMap(lookup => lookup.ids)) } },
        ...lookups.flatMap(lookup => lookup.groupStanzaPrefix ? [{ waMsgId: { startsWith: lookup.groupStanzaPrefix } }] : [])
      ] } } }] },
      select: { id: true, message: { select: { waMsgId: true } } }
    });
    const exact = new Map(rows.map(row => [row.message.waMsgId, row.id]));
    return new Map(lookups.flatMap(lookup => {
      const id = exact.get(lookup.id) ?? lookup.ids.map(alias => exact.get(alias)).find(Boolean)
        ?? rows.find(row => lookup.groupStanzaPrefix && row.message.waMsgId.startsWith(lookup.groupStanzaPrefix))?.id;
      return id ? [[lookup.id, id] as const] : [];
    }));
  }

  /** Project one bounded page with the same visibility rules as individual details. */
  async getMessageDetails(input: ChatArchiveMessageDetailFilter & { searchDocumentIds: string[]; includeAlbumParents?: boolean }):
    Promise<Array<ChatArchiveSearchResult & { albumParentStanzaId?: string }>> {
    const chatId = input.chatId.trim();
    const ids = uniqueStrings(input.searchDocumentIds);
    if (!chatId || input.searchDocumentIds.length > 100) throw new TypeError('Archive detail pages require one chat and at most 100 message IDs.');
    if (!ids.length) return [];
    const where = await this.messageListWhere({ chatId, includeExpired: input.includeExpired,
      includeCommunityRootGroups: input.includeCommunityRootGroups, now: input.now }, { excludeHidden: true });
    if (!where) return [];
    const rows = await this.db.waMessageSearchDocument.findMany({
      where: { AND: [where, { id: { in: ids } }] }, include: archiveRowInclude()
    });
    const details = await this.withAuthorIdentities(rows, input.stateAsOf ?? input.now ?? new Date(),
      input.resolveReplyCopies === false ? undefined : () => this.messageListWhere(input), input,
      this.readBindings && this.readBindings.length > 1
        ? { chatId, bindingByTarget: new Map(rows.map(row => [row.message.waMsgId, row.runtimeBindingId])) }
        : undefined);
    return details.map((detail, index) => {
      const { firstArchivedAt, message: { albumParentStanzaId } } = rows[index]!;
      return { ...detail, firstArchivedAt, ...(input.includeAlbumParents && albumParentStanzaId ? { albumParentStanzaId } : {}) };
    });
  }

  private async messageListWhere(
    input: ChatArchiveListMessagesInput,
    options: { excludeHidden?: boolean | undefined; chatFilter?: SearchChatIdFilter } = {}
  ): Promise<Prisma.WaMessageSearchDocumentWhereInput | null> {
    const requestedChatIds = [
      ...(input.chatId ? [input.chatId] : []),
      ...(input.chatIds ?? [])
    ];
    await this.lineage(); // chat resolution below reads the lineage's bots
    const chatIdFilter = options.chatFilter ?? await this.resolveSearchChatIds({
      query: '*',
      ...(input.chatId !== undefined || input.chatIds !== undefined
        ? { chatIds: requestedChatIds }
        : {}),
      includeCommunityRootGroups: input.includeCommunityRootGroups
    });
    if (chatIdFilter.kind === 'none') {
      return null;
    }
    const communityRootExclusion = await this.communityRootGroupSearchPredicate(input);
    const timelineTargetWaMsgIds = input.includeTimelineEventTargets
      ? await this.timelineEventTargetWaMsgIds(input)
      : [];
    const timestampWindow = {
      ...(input.since ? { gte: input.since } : {}),
      ...(input.until ? { lt: input.until } : {})
    };
    const timeSelections: Prisma.WaMessageSearchDocumentWhereInput[] = [{ timestamp: timestampWindow }];
    if (input.includeLiveArrivals && input.since) timeSelections.push(archiveLiveOverlap(input.since));
    if (timelineTargetWaMsgIds.length) timeSelections.push({ message: { waMsgId: { in: timelineTargetWaMsgIds } } });
    const query = normalizeBodyText(input.query ?? '');
    const authorWid = input.authorWid?.trim();
    const mentionedWid = input.mentionedWid?.trim();

    const owner = await this.ownerClauses();
    return {
      ...owner.top,
      redactedAt: null,
      AND: [
        ...owner.and,
        communityRootExclusion,
        expirationPredicate(input),
        await this.sensitiveMessageExclusion(),
        ...(options.excludeHidden === true || input.excludeHidden === true
          ? [{
              message: {
                is: {
                  archiveDisposition: {
                    notIn: ['technical_hidden', 'unsupported_diagnostic']
                  }
                }
              }
            }]
          : []),
        ...(query ? [searchPredicate(query, input.mode ?? 'literal')] : []),
        ...(chatIdFilter.kind === 'some' ? [{ chatId: { in: chatIdFilter.chatIds } }] : []),
        ...(authorWid ? [{ authorWid }] : []),
        ...(mentionedWid ? [{ mentions: { some: { mentionedWid } } }] : []),
        ...(input.fromMe !== undefined ? [{ fromMe: input.fromMe }] : []),
        ...(input.userContentOnly ? [{ message: { is: { archiveDisposition: 'user_content' } } }] : []),
        ...(input.hasText === true ? [{ bodyText: { not: '' } }] : []),
        ...(input.mediaOnly ? [{ message: { is: { hasMedia: true } } }] : []),
        ...(input.snapshotAt ? [{ firstArchivedAt: { lte: input.snapshotAt } }] : []),
        ...(input.excludeCommandLike === true ? [{ NOT: { bodyText: { startsWith: '/' } } }] : []),
        ...(Object.keys(timestampWindow).length > 0
          ? [timeSelections.length > 1 ? { OR: timeSelections } : timeSelections[0]!]
          : [])
      ]
    };
  }

  private async timelineEventTargetWaMsgIds(input: ChatArchiveListMessagesInput, chatId?: string): Promise<string[]> {
    if (!input.since && !input.until) {
      return [];
    }
    const eventWindow = {
      ...(input.since ? { gte: input.since } : {}),
      ...(input.until ? { lt: input.until } : {})
    };
    const db = this.db as unknown as {
      waObjectStateEvent?: {
        findMany(args: unknown): Promise<Array<{ targetWaMsgId: string }>>;
      };
      waMessageReaction?: {
        findMany(args: unknown): Promise<Array<{ targetWaMsgId: string }>>;
      };
    };
    const [stateEvents, reactions] = await Promise.all([
      db.waObjectStateEvent?.findMany
        ? db.waObjectStateEvent.findMany({
            where: {
              runtimeBindingId: this.readBindingFilter(),
              ...(chatId ? { targetMessage: { chatId } } : {}),
              occurredAt: eventWindow
            },
            select: { targetWaMsgId: true },
            distinct: ['targetWaMsgId']
          }).catch(() => [])
        : Promise.resolve([]),
      db.waMessageReaction?.findMany
        ? db.waMessageReaction.findMany({
            where: {
              runtimeBindingId: this.readBindingFilter(),
              ...(chatId ? { message: { chatId } } : {}),
              reactedAt: eventWindow
            },
            select: { targetWaMsgId: true },
            distinct: ['targetWaMsgId']
          }).catch(() => [])
        : Promise.resolve([])
    ]);
    return uniqueStrings([
      ...stateEvents.map((event) => event.targetWaMsgId),
      ...reactions.map((reaction) => reaction.targetWaMsgId)
    ]);
  }

  /** Targets whose reaction or object-state time falls in the window. */
  async visibleTimelineTargetWaMsgIds(input: { chatId?: string | undefined; since?: Date | undefined; until?: Date | undefined }): Promise<string[]> {
    return this.timelineEventTargetWaMsgIds(input, input.chatId);
  }

  /**
   * Head poll activity from the newest event and changes within the indexed
   * message overlap. Ordinary page reads do not call this.
   */
  async latestChatActivity(input: {
    chatId: string;
    message?: { id: string; at: Date } | undefined;
    resolveChatAliases?: boolean | undefined;
    memberVisibility?: { windows: readonly ArchiveBindingWindow[]; documents: Prisma.WaMessageSearchDocumentWhereInput } | undefined;
  }): Promise<{ at: string; key: string } | null> {
    const chatId = input.chatId.trim();
    if (!chatId) return null;
    if (input.resolveChatAliases) await this.lineage();
    const chatFilter = input.resolveChatAliases
      ? await this.resolveSearchChatIds({ query: '*', chatIds: [chatId] })
      : { kind: 'some' as const, chatIds: [chatId] };
    if (chatFilter.kind !== 'some') return null;
    const address = input.resolveChatAliases ? { in: chatFilter.chatIds } : chatId;
    const member = input.memberVisibility;
    const eventWindows = (field: 'reactedAt' | 'occurredAt') => member ? {
      OR: member.windows.map(window => ({
        runtimeBindingId: window.runtimeBindingId,
        [field]: { gte: window.validFrom ?? undefined, lt: window.validUntil ?? undefined }
      }))
    } : {};
    const db = this.db as unknown as {
      waMessageReaction?: {
        findFirst(args: unknown): Promise<{ id: string; reactedAt: Date } | null>;
      };
      waObjectStateEvent?: {
        findFirst(args: unknown): Promise<{ sourceWaMsgId: string; occurredAt: Date } | null>;
      };
    };
    const [reaction, state, recent] = await Promise.all([
      db.waMessageReaction?.findFirst({
        where: { runtimeBindingId: this.readBindingFilter(), message: { chatId: address }, ...eventWindows('reactedAt') },
        orderBy: [{ reactedAt: 'desc' }, { id: 'desc' }],
        select: { id: true, reactedAt: true }
      }) ?? null,
      db.waObjectStateEvent?.findFirst({
        where: { runtimeBindingId: this.readBindingFilter(),
          targetMessage: { chatId: address, ...(member ? { searchDocument: { is: member.documents } } : {}) },
          ...eventWindows('occurredAt') },
        orderBy: [{ occurredAt: 'desc' }, { sourceWaMsgId: 'desc' }],
        select: { sourceWaMsgId: true, occurredAt: true }
      }) ?? null,
      input.message && (member || input.resolveChatAliases)
        ? this.recentChatActivity(input.message.at, member?.documents
          ?? this.messageListWhere({ chatId }, { chatFilter, excludeHidden: true }))
        : []
    ]);
    const candidates: Array<{ at: Date; key: string }> = [];
    if (input.message) candidates.push({ at: input.message.at, key: `message:${input.message.id}` });
    if (reaction) candidates.push({ at: reaction.reactedAt, key: `reaction:${reaction.id}` });
    if (state) candidates.push({ at: state.occurredAt, key: archiveStateActivityKey(state.sourceWaMsgId) });
    candidates.sort((left, right) => right.at.getTime() - left.at.getTime() || (left.key < right.key ? 1 : left.key > right.key ? -1 : 0));
    const latest = candidates[0];
    if (!latest) return null;
    // Hash the full indexed overlap so either of two same-second updates can move the key.
    const key = recent.length || latest.key.length > 200
      ? `live:${createHash('sha256').update(JSON.stringify([candidates, recent])).digest('hex')}`
      : latest.key;
    return { at: latest.at.toISOString(), key };
  }

  private async recentChatActivity(edge: Date, visibility: Prisma.WaMessageSearchDocumentWhereInput |
    Promise<Prisma.WaMessageSearchDocumentWhereInput | null>) {
    const where = await visibility;
    if (!where) return [];
    const { timestamp } = archiveLiveOverlap(edge);
    // Anchor the poll to message time so delayed writes count and idle keys stay stable.
    return this.db.waMessageSearchDocument.findMany({
      where: { AND: [where, { timestamp }] },
      orderBy: { id: 'asc' },
      select: { id: true, timestamp: true, firstArchivedAt: true, storedAt: true,
        message: { select: { messageType: true, hasMedia: true, archiveDisposition: true } } }
    });
  }

  async countMessages(input: ChatArchiveListMessagesInput = {}): Promise<number> {
    const where = await this.messageListWhere(input, { excludeHidden: true });
    if (!where) {
      return 0;
    }

    return this.db.waMessageSearchDocument.count({ where });
  }

  async measureMessages(
    input: ChatArchiveListMessagesInput = {}
  ): Promise<ChatArchiveMessageSelectionMetrics> {
    const where = await this.messageListWhere(input, { excludeHidden: true });
    if (!where) {
      return { messageCount: 0, bodyCharacterCount: 0 };
    }
    const aggregate = await this.db.waMessageSearchDocument.aggregate({
      where,
      _count: { _all: true },
      _sum: { bodyLength: true }
    });
    return {
      messageCount: aggregate._count._all,
      bodyCharacterCount: aggregate._sum.bodyLength ?? 0
    };
  }

  async summarizeMessageTypes(input: ChatArchiveListMessagesInput = {}): Promise<ChatArchiveMessageTypeSummary> {
    const where = await this.messageListWhere(input);
    if (!where) {
      return {
        messageCount: 0,
        messageTypeCounts: {},
        placeholderMessageTypeCounts: {}
      };
    }

    const [rows, placeholderRows] = await Promise.all([
      this.db.waMessageSearchDocument.groupBy({
        by: ['messageType'],
        where,
        _count: { _all: true }
      }),
      this.db.waMessageSearchDocument.groupBy({
        by: ['messageType'],
        where: {
          AND: [
            where,
            {
              message: {
                is: {
                  archiveDisposition: {
                    in: ['technical_hidden', 'unsupported_diagnostic']
                  }
                }
              }
            }
          ]
        },
        _count: { _all: true }
      })
    ]);
    const messageTypeCounts = Object.fromEntries(rows.map((row) => [row.messageType, row._count._all]));
    return {
      messageCount: Object.values(messageTypeCounts).reduce((sum, count) => sum + count, 0),
      messageTypeCounts,
      placeholderMessageTypeCounts: Object.fromEntries(
        placeholderRows.map((row) => [row.messageType, row._count._all])
      )
    };
  }

  async summarizeDiagnostics(limit = 20): Promise<ChatArchiveDiagnosticSummary> {
    const where: Prisma.WaMessageWhereInput = {
      runtimeBindingId: this.runtimeBindingId,
      archiveDisposition: { in: ['technical_hidden', 'unsupported_diagnostic'] }
    };
    const recentLimit = Math.min(Math.max(Math.trunc(limit) || 20, 1), 100);
    const [total, dispositionRows, reasonRows, typeRows, window, recentRows] = await Promise.all([
      this.db.waMessage.count({ where }),
      this.db.waMessage.groupBy({
        by: ['archiveDisposition'],
        where,
        _count: { _all: true }
      }),
      this.db.waMessage.groupBy({
        by: ['archiveDiagnosticType'],
        where,
        _count: { _all: true }
      }),
      this.db.waMessage.groupBy({
        by: ['messageType'],
        where,
        _count: { _all: true }
      }),
      this.db.waMessage.aggregate({
        where,
        _min: { timestamp: true },
        _max: { timestamp: true }
      }),
      this.db.waMessage.findMany({
        where,
        orderBy: { timestamp: 'desc' },
        take: recentLimit,
        select: {
          waMsgId: true,
          chatId: true,
          timestamp: true,
          messageType: true,
          archiveDisposition: true,
          archiveDiagnosticType: true,
          transportProviderId: true,
          archiveObservationKind: true,
          archiveSourceEventId: true,
          archiveDetectedObjectTypes: true
        }
      })
    ]);
    const chatIds = uniqueStrings(recentRows.map((row) => row.chatId));
    const chats = chatIds.length > 0
      ? await this.db.waChat.findMany({
          where: {
            runtimeBindingId: this.runtimeBindingId,
            chatId: { in: chatIds }
          },
          select: { chatId: true, displayName: true }
        })
      : [];
    const chatNames = new Map(chats.map((chat) => [chat.chatId, chat.displayName]));
    return {
      total,
      byDisposition: Object.fromEntries(
        dispositionRows.map((row) => [row.archiveDisposition, row._count._all])
      ),
      byReason: Object.fromEntries(
        reasonRows.map((row) => [row.archiveDiagnosticType ?? 'unspecified', row._count._all])
      ),
      byMessageType: Object.fromEntries(
        typeRows.map((row) => [row.messageType, row._count._all])
      ),
      ...(window._min.timestamp ? { firstSeenAt: window._min.timestamp } : {}),
      ...(window._max.timestamp ? { lastSeenAt: window._max.timestamp } : {}),
      recent: recentRows.map((row) => ({
        waMsgId: row.waMsgId,
        chatId: row.chatId,
        chatDisplayName: chatNames.get(row.chatId),
        timestamp: row.timestamp,
        messageType: row.messageType,
        disposition: parseArchiveDisposition(row.archiveDisposition) as ChatArchiveDiagnosticRecord['disposition'],
        reason: row.archiveDiagnosticType,
        providerId: row.transportProviderId,
        observationKind: row.archiveObservationKind,
        sourceEventId: row.archiveSourceEventId,
        detectedObjectTypes: parseArchiveDetectedObjectTypes(row.archiveDetectedObjectTypes)
      }))
    };
  }

  /** Minimal authorized projection for receipt refreshes in an open transcript. */
  async operatorDeliveryMessages(chatId: string, searchDocumentIds: string[]) {
    await this.lineage();
    const [chatFilter, owner] = await Promise.all([
      this.resolveSearchChatIds({ query: '*', chatIds: [chatId] }),
      this.messageOwnerWhere()
    ]);
    if (chatFilter.kind !== 'some') return [];
    return this.db.$queryRaw<Array<Pick<ChatArchiveSearchResult, 'searchDocumentId' | 'chatId' | 'waMessageId' |
      'waMsgId' | 'fromMe' | 'authorWid' | 'timestamp' | 'messageType'>>>`
      SELECT d.id AS "searchDocumentId", d."waMessageId", d."chatId", d."fromMe", d."authorWid", d.timestamp, m."waMsgId", m."messageType"
      FROM "WaMessageSearchDocument" d
      JOIN "WaMessage" m ON m.id = d."waMessageId"
      LEFT JOIN "WaMessageReply" reply ON reply."waMessageId" = m.id
      WHERE d.id = ANY(${searchDocumentIds}::text[]) AND d."chatId" = ANY(${chatFilter.chatIds}::text[])
        AND ${archiveOwnerSql(owner)} AND ${this.visibleOperatorMessageSql(new Date())}`;
  }

  async operatorPinnedMessages(binding: string, addresses: string[], now = new Date()) {
    const visible = await this.operatorMarkedDocumentProjection(now);
    return this.db.$queryRaw<{ id: string; previewId: string; expiry: Date }[]>(
      pinnedMessagesQuery(binding, addresses, now, visible));
  }

  async operatorStarredMessages(binding: string, addresses: string[] | undefined, cursor: StarCursor | undefined, now = new Date()) {
    const visible = await this.operatorMarkedDocumentProjection(now);
    return this.db.$queryRaw<Array<Omit<StarCursor, 'observedAt'> & {
      id: string; previewId: string; title: string | null; observedAt: Date
    }>>(starredMessagesQuery(binding, addresses, cursor, now, visible));
  }

  private async operatorMarkedDocumentProjection(now: Date) {
    await this.lineage();
    const owner = await this.messageOwnerWhere();
    const filter = this.readBindingFilter();
    const bindings = typeof filter === 'string' ? [filter] : filter.in;
    return Prisma.sql`
      SELECT d.id
      FROM "WaMessage" m
      JOIN "WaMessageSearchDocument" d ON d."waMessageId" = m.id
      LEFT JOIN "WaMessageReply" reply ON reply."waMessageId" = m.id
      WHERE m."runtimeBindingId" = ANY(${bindings}::text[]) AND m."chatId" = target."chatId"
        AND (${messageStanzaSql(Prisma.sql`m."waMsgId"`)}) = (${messageStanzaSql(Prisma.sql`target."waMsgId"`)})
        AND (right(target."chatId", 5) = '@g.us' OR m.id = target.id)
        AND ${archiveOwnerSql(owner)} AND ${this.visibleOperatorMessageSql(now)}
      ORDER BY (m.id = target.id) DESC, d.id
      LIMIT 1`;
  }

  private visibleOperatorMessageSql(now: Date): Prisma.Sql {
    return Prisma.sql`
      d."redactedAt" IS NULL AND (d."expiresAt" IS NULL OR d."expiresAt" > ${now})
      AND m."archiveDisposition" NOT IN ('technical_hidden', 'unsupported_diagnostic')
      AND NOT EXISTS (
        SELECT 1 FROM "SensitiveMessageSuppression" s
        WHERE s."runtimeBindingId" = m."runtimeBindingId" AND s."providerMessageId" IN (
          m."waMsgId", split_part(m."waMsgId", '_', 3),
          reply."targetWaMsgId", split_part(reply."targetWaMsgId", '_', 3)
        )
      )`;
  }

  async operatorMessageSearch(input: {
    unitFilter?: import('./operatorMessageSearch').UnitSearchFilter | undefined;
    query: string; bindings: string[]; chatId?: string | undefined; viewer?: string | undefined; cursor?: MessageSearchCursor | undefined;
  }) {
    const query = normalizeBodyText(input.query);
    const recent = usesRecentMessageWindow(query);
    const empty = { items: [], nextCursor: null, total: input.chatId ? 0 : null, recent };
    const view = await this.lineage();
    const crewBindings = input.bindings.filter(binding => this.viewBindings(view).includes(binding));
    const accountPerspective = Boolean(input.viewer && input.chatId && !input.chatId.endsWith('@g.us'));
    const bindings = accountPerspective ? crewBindings.filter(binding => binding === input.viewer) : crewBindings;
    if (Array.from(query).length < 2 || !bindings.length) return empty;
    const chatFilter = input.chatId ? await this.resolveSearchChatIds({ query, chatIds: [input.chatId] }) : undefined;
    if (chatFilter?.kind === 'none') return empty;
    const addresses = chatFilter?.kind === 'some' ? chatFilter.chatIds : undefined;
    const [roots, owner, ignored] = await Promise.all([
      this.communityRootGroupChatIds(addresses),
      accountPerspective ? Promise.resolve({}) : this.messageOwnerWhere(),
      this.db.groupRegistry.findMany({
        where: { runtimeBindingId: { in: bindings }, enrollmentStatus: EnrollmentStatus.IGNORED },
        select: { chatId: true }
      })
    ]);
    const now = new Date();
    const snapshot = input.cursor?.snapshot ?? now;
    const rows = await this.db.$queryRaw<MessageSearchRow[]>(operatorMessageSearchQuery({
      query, bindings, addresses, viewer: input.viewer, snapshot, cursor: input.cursor, unitFilter: input.unitFilter,
      owner: archiveOwnerSql(owner), visible: this.visibleOperatorMessageSql(now),
      excludedChats: uniqueStrings([...roots, ...ignored.map(row => row.chatId)])
    }));
    const page = rows.slice(0, MESSAGE_SEARCH_PAGE);
    const authorAddresses = uniqueStrings(page.flatMap(row =>
      [row.authorWid ?? '', ...(row.chatId.endsWith('@g.us') ? [] : [row.chatId])]));
    const identities = authorAddresses.length ? await this.authorIdentities(authorAddresses) : new Map();
    const last = rows.length > MESSAGE_SEARCH_PAGE ? page.at(-1) : undefined;
    return {
      recent,
      total: rows[0]?.total ?? (input.chatId ? 0 : null),
      nextCursor: last ? Buffer.from(JSON.stringify({
        at: last.timestamp.toISOString(), id: last.id, snapshot: snapshot.toISOString()
      })).toString('base64url') : null,
      items: page.map(row => ({
        id: row.id, runtimeBindingId: row.runtimeBindingId, chatId: row.chatId,
        title: archiveChatDisplayName(row.title, row.chatId) || identities.get(row.chatId)?.displayName || row.chatId,
        sender: identities.get(row.authorWid ?? '')?.displayName || (row.fromMe ? 'Topo & Maré' : 'Unknown participant'),
        timestamp: row.timestamp.toISOString(), snippet: messageSearchSnippet(row.searchText, query)
      }))
    };
  }

  /** Fresh activity for sorting and paging, with one timestamp/index seek per archive chat. */
  async inboxChatHeads() {
    const lineage = this.viewBindings(await this.lineage());
    const [roots, owner] = await Promise.all([this.communityRootGroupChatIds(), this.messageOwnerWhere()]);
    const rows = await this.db.$queryRaw<Array<{
      chatId: string; context: PrismaChatContext; displayName: string | null; runtimeBindingId: string;
      groupDisplayName: string | null; enrollmentStatus: EnrollmentStatus | null; id: string | null; timestamp: Date | null;
    }>>`
      SELECT c."chatId", c.context::text AS context, c."displayName", c."runtimeBindingId",
        g."displayName" AS "groupDisplayName", g."enrollmentStatus"::text AS "enrollmentStatus", head.id, head.timestamp
      FROM "WaChat" c
      LEFT JOIN "GroupRegistry" g ON g.id = c."groupId"
      LEFT JOIN LATERAL (
        SELECT d.id, d.timestamp
        FROM "WaMessageSearchDocument" d
        JOIN "WaMessage" m ON m.id = d."waMessageId"
        LEFT JOIN "WaMessageReply" reply ON reply."waMessageId" = m.id
        WHERE d."runtimeBindingId" = c."runtimeBindingId" AND d."chatId" = c."chatId"
          AND ${archiveOwnerSql(owner)} AND ${this.visibleOperatorMessageSql(new Date())}
        ORDER BY d.timestamp DESC, d.id DESC
        LIMIT 1
      ) head ON true
      WHERE c."runtimeBindingId" = ANY(${lineage}::text[]) AND c."chatId" <> ALL(${roots}::text[])
        AND (g.id IS NULL OR NOT EXISTS (
          SELECT 1 FROM "GroupCommunityMetadata" gm WHERE gm."groupId" = g.id AND gm."isCommunity" = true
        ))`;
    const rank = new Map(lineage.map((id, index) => [id, index]));
    const chatRows = new Map<string, typeof rows[number]>();
    const heads = new Map<string, { id: string; timestamp: Date; row:typeof rows[number] }>();
    for (const row of rows) {
      const current = chatRows.get(row.chatId);
      if (!current || rank.get(row.runtimeBindingId)! < rank.get(current.runtimeBindingId)!) chatRows.set(row.chatId, row);
      const key=row.context===PrismaChatContext.PRIVATE ? row.runtimeBindingId+'|'+row.chatId : row.chatId;
      const saved = heads.get(key);
      if (row.id && row.timestamp && (!saved || row.timestamp > saved.timestamp
          || (+row.timestamp === +saved.timestamp && row.id > saved.id))) {
        heads.set(key, { row, id: row.id, timestamp: row.timestamp });
      }
    }
    const names = await this.privateChatDisplayNames([...chatRows.keys()].filter(id => {
      const row = chatRows.get(id)!;
      return row.context === PrismaChatContext.PRIVATE && !archiveChatDisplayName(row.displayName, id);
    }));
    return [...heads.values()].map(head => {
      const row=head.row;
      const chatId=row.chatId;
      return {
        chatId,
        ...(row.context===PrismaChatContext.PRIVATE ? {threadBindingId: row.runtimeBindingId} : {}),
        private: row.context === PrismaChatContext.PRIVATE,
        title: archiveChatDisplayName(row.displayName, chatId)
          ?? archiveChatDisplayName(row.groupDisplayName, chatId) ?? names.get(chatId) ?? null,
        retired: row.enrollmentStatus === EnrollmentStatus.LEFT,
        lastMessageAt: head.timestamp.toISOString(),
        searchDocumentId: head.id
      };
    });
  }

  /** Preview only the authorized document IDs already selected for the displayed inbox page. */
  async inboxMessagePreviews(searchDocumentIds: string[]) {
    if (searchDocumentIds.length > 100) throw new TypeError('At most 100 chat previews are supported.');
    if (!searchDocumentIds.length) return [];
    const bindings = this.viewBindings(await this.lineage());
    const owner = await this.messageOwnerWhere();
    const rows = await this.db.$queryRaw<ArchivePreviewRow[]>`
      SELECT d.id, d."chatId", d.timestamp, d."authorWid", d."fromMe", d."bodyText", d."messageType",
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object('mentionedWid', n."mentionedWid", 'token', n.token,
            'startOffset', n."startOffset", 'length', n.length) ORDER BY n.ordinal)
          FROM "WaMessageMention" n WHERE n."searchDocumentId" = d.id
        ), '[]'::jsonb) AS mentions
      FROM "WaMessageSearchDocument" d
      JOIN "WaMessage" m ON m.id = d."waMessageId"
      LEFT JOIN "WaMessageReply" reply ON reply."waMessageId" = m.id
      WHERE d.id = ANY(${searchDocumentIds}::text[]) AND d."runtimeBindingId" = ANY(${bindings}::text[])
        AND ${archiveOwnerSql(owner)} AND ${this.visibleOperatorMessageSql(new Date())}`;
    return this.formatMessagePreviews(rows);
  }

  async listChats(input: {
    chatIds?: string[] | undefined;
    includeExpired?: boolean | undefined;
    includeCommunityRootGroups?: boolean | undefined;
    now?: Date | undefined;
  } = {}): Promise<ChatArchiveChatSummary[]> {
    const requestedChatIds = uniqueStrings(input.chatIds ?? []);
    if (input.chatIds !== undefined && requestedChatIds.length === 0) {
      return [];
    }
    const owner = await this.ownerClauses();
    const where: Prisma.WaMessageSearchDocumentWhereInput = {
      ...owner.top,
      redactedAt: null,
      AND: [
        ...owner.and,
        expirationPredicate(input),
        await this.sensitiveMessageExclusion(),
        ...(requestedChatIds.length > 0 ? [{ chatId: { in: requestedChatIds } }] : [])
      ]
    };
    const grouped = await this.db.waMessageSearchDocument.groupBy({
      by: ['chatId'],
      where,
      _count: { _all: true },
      _min: { timestamp: true },
      _max: { timestamp: true }
    });
    const counts = new Map(grouped.map((row) => [row.chatId, row]));
    const chatIds = grouped.map((row) => row.chatId);
    if (chatIds.length === 0) {
      return [];
    }
    const lineage = this.viewBindings(await this.lineage());
    const chatRows = await this.db.waChat.findMany({
      where: {
        runtimeBindingId: lineage.length > 1 ? { in: lineage } : this.runtimeBindingId,
        chatId: { in: chatIds }
      },
      include: {
        group: {
          include: {
            communityMetadata: true
          }
        }
      }
    });
    // One row per chat: this bot's own when it has one, else the predecessor nearest to it in the chain.
    const rank = (bindingId: string) => { const index = lineage.indexOf(bindingId); return index < 0 ? lineage.length : index; };
    const chats = [...new Map([...chatRows].sort((left, right) => rank(right.runtimeBindingId) - rank(left.runtimeBindingId))
      .map((chat) => [chat.chatId, chat])).values()];
    const visibleChats = input.includeCommunityRootGroups === true
      ? chats
      : await this.excludeCommunityRootGroupChats(chats);
    const communityChatIds = uniqueStrings(visibleChats
      .map((chat) => chat.group?.communityMetadata?.linkedParentChatId ?? '')
      .filter(Boolean));
    const communities = communityChatIds.length > 0
      ? await this.db.groupRegistry.findMany({
        where: {
          runtimeBindingId: this.runtimeBindingId,
          chatId: { in: communityChatIds }
        },
        select: { chatId: true, displayName: true }
      })
      : [];
    const communitiesByChatId = new Map(communities.map((group) => [group.chatId, group.displayName]));
    const privateDisplayNames = await this.privateChatDisplayNames(visibleChats
      .filter((chat) => chat.context === PrismaChatContext.PRIVATE)
      .map((chat) => chat.chatId));
    return visibleChats.map((chat) => {
      const count = counts.get(chat.chatId);
      const communityChatId = chat.group?.communityMetadata?.linkedParentChatId ?? null;
      const chatDisplayName = archiveChatDisplayName(chat.displayName, chat.chatId)
        ?? archiveChatDisplayName(chat.group?.displayName, chat.chatId)
        ?? privateDisplayNames.get(chat.chatId);
      const context = (chat.context === PrismaChatContext.GROUP ? 'group' : 'private') as ChatContext;
      return {
        chatId: chat.chatId,
        ...(chatDisplayName ? { chatDisplayName } : {}),
        ...(context === 'group' && chatDisplayName ? { groupDisplayName: chatDisplayName } : {}),
        context,
        groupId: chat.groupId,
        enrollmentStatus: chat.group?.enrollmentStatus ?? null,
        communityChatId,
        communityDisplayName: communityChatId ? communitiesByChatId.get(communityChatId) ?? null : null,
        archivedMessageCount: count?._count._all ?? 0,
        firstMessageAt: count?._min.timestamp ?? null,
        lastMessageAt: count?._max.timestamp ?? null,
        retired: chat.group?.enrollmentStatus === EnrollmentStatus.LEFT
      };
    }).sort((left, right) =>
      (left.communityDisplayName ?? '').localeCompare(right.communityDisplayName ?? '') ||
      (left.chatDisplayName ?? left.groupDisplayName ?? left.chatId).localeCompare(right.chatDisplayName ?? right.groupDisplayName ?? right.chatId) ||
      left.chatId.localeCompare(right.chatId)
    );
  }

  async listGroupContexts(): Promise<ChatArchiveGroupContext[]> {
    const groups = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId
      },
      select: {
        id: true,
        chatId: true,
        displayName: true,
        enrollmentStatus: true,
        communityMetadata: {
          select: {
            linkedParentChatId: true,
            isCommunity: true
          }
        },
        chatProfiles: {
          select: {
            botProfileId: true
          }
        }
      },
      orderBy: [
        { displayName: 'asc' },
        { chatId: 'asc' }
      ]
    });
    return Promise.all(groups.map((group) => this.groupContextFromRecord(group)));
  }

  async resolveGroupContext(chatIdOrGroupId: string): Promise<ChatArchiveGroupContext | null> {
    const selector = chatIdOrGroupId.trim();
    if (!selector) {
      return null;
    }
    const group = await this.db.groupRegistry.findFirst({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        OR: [
          { chatId: selector },
          { id: selector }
        ]
      },
      select: {
        id: true,
        chatId: true,
        displayName: true,
        enrollmentStatus: true,
        communityMetadata: {
          select: {
            linkedParentChatId: true,
            isCommunity: true
          }
        },
        chatProfiles: {
          select: {
            botProfileId: true
          }
        }
      }
    });
    return group ? this.groupContextFromRecord(group) : null;
  }

  async redactMessageByWaMsgId(waMsgId: string, redactedAt: Date = new Date()): Promise<ChatArchiveRedactResult> {
    const message = await this.db.waMessage.findFirst({
      where: { runtimeBindingId: this.runtimeBindingId, waMsgId },
      select: {
        id: true,
        media: {
          select: { storageKey: true }
        },
        searchDocument: {
          select: { id: true }
        }
      }
    });
    if (!message) {
      return { redacted: false, waMsgId };
    }

    await this.deleteArchiveShadows({ messageIds: [waMsgId] });

    const storageKeys = (message.media ?? []).flatMap((row) => row.storageKey ? [row.storageKey] : []);
    const operations: Prisma.PrismaPromise<unknown>[] = [
      this.db.waMessage.update({
        where: { id: message.id },
        data: {
          payloadJson: Prisma.DbNull,
          archiveContentJson: Prisma.DbNull
        }
      }),
      this.db.waMessageReply.deleteMany({
        where: { waMessageId: message.id }
      }),
      this.db.waMessageReaction.deleteMany({
        where: {
          OR: [
            { sourceWaMessageId: message.id },
            { runtimeBindingId: this.runtimeBindingId, targetWaMsgId: waMsgId }
          ]
        }
      }),
      this.db.waObjectStateEvent.deleteMany({
        where: {
          runtimeBindingId: this.runtimeBindingId,
          targetWaMessageId: message.id
        }
      }),
      this.db.waMessageMedia.updateMany({
        where: { waMessageId: message.id },
        data: {
          storageKey: null,
          redactedAt
        }
      })
    ];

    if (message.searchDocument) {
      operations.push(
        this.db.waMessageMention.deleteMany({
          where: { searchDocumentId: message.searchDocument.id }
        }),
        this.db.waMessageSearchDocument.update({
          where: { waMessageId: message.id },
          data: {
            bodyText: '',
            searchText: '',
            bodyLength: 0,
            nativeContentJson: Prisma.DbNull,
            redactedAt
          }
        })
      );
    }

    await this.db.$transaction(operations);
    await Promise.all(storageKeys.map((key) => this.mediaStore.delete(key)));

    return { redacted: true, waMsgId };
  }

  async deleteChat(chatId: string): Promise<ChatArchiveDeleteResult> {
    await this.deleteArchiveShadows({ chatIds: [chatId] });
    const media = await this.db.waMessageMedia.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        message: {
          chatId
        }
      },
      select: {
        id: true,
        storageKey: true
      }
    });
    const storageKeys = uniqueStrings(media.flatMap((row) => row.storageKey ? [row.storageKey] : []));
    const deleted = await this.db.$transaction(async (tx) => {
      const messages = await tx.waMessage.deleteMany({
        where: {
          runtimeBindingId: this.runtimeBindingId,
          chatId
        }
      });
      const chat = await tx.waChat.deleteMany({
        where: {
          runtimeBindingId: this.runtimeBindingId,
          chatId
        }
      });
      return {
        messages: messages.count,
        chat: chat.count
      };
    });
    await Promise.all(storageKeys.map((key) => this.mediaStore.delete(key)));
    return {
      chatId,
      deletedMessages: deleted.messages,
      deletedMedia: media.length,
      deletedChat: deleted.chat > 0
    };
  }

  private async deleteArchiveShadows(
    input: { messageIds?: string[] | undefined; chatIds?: string[] | undefined }
  ): Promise<void> {
    await this.archiveShadowStore?.deleteArchiveShadows?.(input);
  }

  /**
   * Lists one page of a chat's stored, user-visible archived sticker media,
   * ordered by media id. Applies the same visibility rules as getMediaDownload.
   */
  async listVisibleStickerMedia(input: {
    chatId: string;
    afterMediaId?: string | undefined;
    limit: number;
    now?: Date | undefined;
  }): Promise<ChatArchiveStickerMedia[]> {
    const now = input.now ?? new Date();
    const notExpired = { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
    const rows = await this.db.waMessageMedia.findMany({
      where: {
        runtimeBindingId: this.readBindingFilter(),
        redactedAt: null,
        storageKey: { not: null },
        ...notExpired,
        ...(input.afterMediaId ? { id: { gt: input.afterMediaId } } : {}),
        message: { is: {
          AND: [
            {
              chatId: input.chatId,
              messageType: 'sticker',
              archiveDisposition: { notIn: ['technical_hidden', 'unsupported_diagnostic'] },
              searchDocument: { is: { redactedAt: null, ...notExpired } }
            },
            await this.sensitiveMessages.archiveExclusion()
          ]
        } }
      },
      orderBy: { id: 'asc' },
      take: input.limit,
      select: {
        id: true, mimeType: true, sizeBytes: true, sha256: true,
        message: { select: { waMsgId: true, chatId: true, timestamp: true, fromMe: true } }
      }
    });
    return rows.map((row) => ({
      mediaId: row.id,
      messageId: row.message.waMsgId,
      chatId: row.message.chatId,
      timestamp: row.message.timestamp,
      fromMe: row.message.fromMe,
      mimeType: row.mimeType ?? 'application/octet-stream',
      ...(row.sizeBytes !== null ? { sizeBytes: row.sizeBytes } : {}),
      ...(row.sha256 ? { sha256: row.sha256 } : {})
    }));
  }

  /** The current reactions to an archived message of this chat, grouped by emoji. */
  async getMessageReactions(chatId: string, messageId: string): Promise<Array<{ emoji: string; count: number; reactors: string[] }>> {
    await this.lineage();
    const rows = await this.db.waMessageReaction.findMany({
      where: { runtimeBindingId: this.readBindingFilter(), targetWaMsgId: messageId, removed: false, message: { is: { chatId } } },
      orderBy: { reactedAt: 'asc' },
      select: { emoji: true, reactorWid: true }
    });
    const groups = new Map<string, Set<string>>();
    for (const row of rows) {
      if (!row.emoji) continue;
      groups.set(row.emoji, (groups.get(row.emoji) ?? new Set()).add(row.reactorWid));
    }
    return [...groups].map(([emoji, reactors]) => ({ emoji, count: reactors.size, reactors: [...reactors] }));
  }

  async operatorReactionPeople(binding: string, addresses: string[], waMsgId: string,
    matchesAccount: Awaited<ReturnType<typeof readRuntimeAccountIdentityMatcher>>) {
    const key = parseSerializedWhatsAppMessageId(waMsgId);
    const stanzaId = key?.stanzaId ?? waMsgId;
    const rows = await this.db.$queryRaw<{ emoji: string; reactorWid: string; removed: boolean }[]>`
      SELECT r.emoji, r."reactorWid", r.removed
      FROM "WaMessageReaction" r
      JOIN "WaMessage" source ON source.id = r."sourceWaMessageId"
      WHERE r."runtimeBindingId" = ${binding} AND source."chatId" = ANY(${addresses}::text[])
        AND (${messageStanzaSql(Prisma.sql`r."targetWaMsgId"`)}) = ${stanzaId}
        AND (r."targetWaMsgId" = ${stanzaId} OR (
          split_part(r."targetWaMsgId", '_', 1) = ${key?.fromMe ?? false}::boolean::text
          AND split_part(r."targetWaMsgId", '_', 2) = ANY(${addresses}::text[])
        ))
      ORDER BY r."reactedAt" DESC, r.id DESC
      LIMIT 2048`;
    const identities = await this.authorIdentities(rows.map(row => row.reactorWid));
    const groups = new Map<string, Array<{ name: string; avatarRef: string | null; own: boolean }>>();
    const seen = new Set<string>();
    for (const row of rows) {
      const identity = identities.get(row.reactorWid);
      const person = identity?.identityId ?? row.reactorWid;
      const own = matchesAccount(identity?.identityId, [row.reactorWid]);
      const slot = own ? 'acting-account' : person;
      if (seen.has(slot)) continue;
      seen.add(slot);
      if (row.removed || !row.emoji) continue;
      const people = groups.get(row.emoji) ?? [];
      people.push({ name: identity?.displayName || (own ? 'This account' : 'Unknown participant'),
        avatarRef: identity ? archiveAvatarToken(identity.identityId) : null, own });
      groups.set(row.emoji, people);
    }
    return [...groups].map(([emoji, people]) => ({ emoji, people }));
  }

  /** The messages with an unexpired pin in the latest observed notice for each stanza. */
  async getPinnedMessages(chatId: string, now: Date = new Date()): Promise<Array<{ id: string; body: string; pinnedAt: string }>> {
    await this.lineage();
    const notices = await this.db.waMessage.findMany({
      where: { runtimeBindingId: this.readBindingFilter(), chatId, messageType: 'pin_in_chat', timestamp: { gte: new Date(now.getTime() - legacyPinDurationMs) } },
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      select: { timestamp: true, archivePinExpiresAt: true, reply: { select: { targetWaMsgId: true } },
        searchDocument: { select: { bodyText: true } } },
      take: 2000
    });
    const pinned = new Map<string, Date>();
    const seen = new Set<string>();
    for (const notice of notices) {
      const target = notice.reply?.targetWaMsgId;
      if (!target) continue;
      const stanza = archivedStanzaId(target, chatId);
      if (seen.has(stanza)) continue;
      seen.add(stanza);
      if (isActivePinNotice({ ...notice, bodyText: notice.searchDocument?.bodyText ?? null }, now)) pinned.set(target, notice.timestamp);
    }
    if (!pinned.size) return [];
    const targets = await this.db.waMessageSearchDocument.findMany({
      where: { runtimeBindingId: this.readBindingFilter(), chatId, redactedAt: null, message: { is: { waMsgId: { in: [...pinned.keys()] } } } },
      select: { bodyText: true, message: { select: { waMsgId: true } } }
    });
    const bodies = new Map(targets.map((target) => [target.message.waMsgId, target.bodyText]));
    return [...pinned].sort((a, b) => b[1].getTime() - a[1].getTime())
      .map(([id, at]) => ({ id, body: bodies.get(id) ?? '', pinnedAt: at.toISOString() }));
  }

  /** Downloads an archived sticker only when it is visible and belongs to the given chat. */
  async getVisibleStickerMessageDownload(chatId: string, messageId: string, now: Date = new Date()): Promise<ChatArchiveMediaDownload | null> {
    const media = await this.db.waMessageMedia.findFirst({
      where: { runtimeBindingId: this.readBindingFilter(), storageKey: { not: null }, redactedAt: null,
        message: { is: { chatId, waMsgId: messageId, messageType: 'sticker' } } },
      orderBy: { id: 'asc' },
      select: { id: true }
    });
    return media ? this.getVisibleStickerDownload(chatId, media.id, now) : null;
  }

  /** Downloads retained sticker or sticker-pack media when it is visible in the given chat.
   * Pack WebP rows belong to sticker_pack messages. The sticker listing stays sticker-only. */
  async getVisibleStickerDownload(chatId: string, mediaId: string, now: Date = new Date()): Promise<(ChatArchiveMediaDownload & { messageId: string }) | null> {
    const owner = await this.db.waMessageMedia.findFirst({
      where: { id: mediaId, runtimeBindingId: this.readBindingFilter(), message: { is: { chatId, messageType: { in: ['sticker', 'sticker_pack'] } } } },
      select: { message: { select: { waMsgId: true } } }
    });
    if (!owner) return null;
    const download = await this.getMediaDownload(mediaId, now, this.readBindings);
    return download && download.chatId === chatId ? { ...download, messageId: owner.message.waMsgId } : null;
  }

  private readBindings?: readonly string[] | undefined;
  private lineageSource?: (() => Promise<ArchiveView>) | undefined;
  private lineageCache?: { at: number; view: ArchiveView } | undefined;
  private lineageInFlight: Promise<ArchiveView> | undefined;

  private ownView(): ArchiveView {
    return { segments: [{ runtimeBindingId: this.runtimeBindingId }], extraBindings: [], primaryGroupChatIds: [] };
  }

  /** Whose archive this bot reads, cached for a minute; just this bot without succession or crew. */
  private async lineage(): Promise<ArchiveView> {
    if (!this.lineageSource) return this.ownView();
    const now = Date.now();
    if (this.lineageCache && now - this.lineageCache.at <= 60_000) return this.lineageCache.view;
    this.lineageInFlight ??= this.lineageSource()
      .catch(() => this.lineageCache?.view ?? this.ownView())
      .then(result => {
        const view = result.segments.length ? result : this.ownView();
        this.lineageCache = { at: now, view };
        return view;
      }).finally(() => { this.lineageInFlight = undefined; });
    return this.lineageInFlight;
  }

  private privateChatClauses(view: ArchiveView): ArchiveOwnerPredicate[] {
    const hidden = new Map((view.hiddenPrivateChats ?? []).map((entry) => [entry.runtimeBindingId, entry.chatIds]));
    const plain = this.viewBindings(view).filter((bindingId) => !hidden.has(bindingId));
    return [
      ...(plain.length ? [{ runtimeBindingId: { in: plain }, NOT: { chatId: { endsWith: '@g.us' } } }] : []),
      ...[...hidden].map(([runtimeBindingId, chatIds]) => ({ runtimeBindingId, NOT: { OR: [{ chatId: { endsWith: '@g.us' } }, { chatId: { in: chatIds } }] } }))
    ];
  }

  private viewBindings(view: ArchiveView): string[] {
    return [...new Set([...lineageBindings(view.segments), ...view.extraBindings, ...(view.scopeSegments ?? []).map((segment) => segment.runtimeBindingId)])];
  }

  /**
   * Which archived messages are this bot's: its own, plus its predecessors' after a takeover. Group history comes
   * from the bot that was the employer in each period (never twice); private chats from every bot in the chain.
   * An explicit read view (forReadBindings, the members' archive website) keeps its own windows.
   */
  private async messageOwnerWhere(): Promise<ArchiveOwnerPredicate> {
    if (this.readBindings) return { runtimeBindingId: this.readBindingFilter() };
    const view = await this.lineage();
    const segments = view.segments;
    const only = segments[0];
    const bySegment = view.scopeSegments ?? [];
    const range = (from?: Date, until?: Date) => (from || until ? { timestamp: { ...(from ? { gte: from } : {}), ...(until ? { lt: until } : {}) } } : {});
    // The community's own period on another bot comes from that bot; the segments' copies of it are left out then.
    const otherOwnerPeriods = bySegment.map((segment) => ({ chatId: { in: segment.chatIds }, ...range(segment.from, segment.until) }));
    if (segments.length === 1 && only && only.runtimeBindingId === this.runtimeBindingId && !only.from && !only.until && !view.extraBindings.length && !bySegment.length) {
      return { runtimeBindingId: this.runtimeBindingId };
    }
    return {
      OR: [
        // Private chats of every bot; a chat between two bots of the view only from the higher-ranked bot's side.
        ...this.privateChatClauses(view),
        // Compare with authorized higher-ranked copies before sorting, counting or paging.
        // Transfer windows still pick their recorded owner, including after a handover.
        ...[...view.extraBindings].sort().map((runtimeBindingId,index,bindings)=>({
          runtimeBindingId, chatId:{endsWith:'@g.us'},
          otherCopies:{none:{binding:{in:[...lineageBindings(segments),...bindings.slice(0,index)]}}},
          ...(otherOwnerPeriods.length ? {NOT:{OR:otherOwnerPeriods}} : {})
        })),
        ...segments.map((segment) => ({
          runtimeBindingId: segment.runtimeBindingId,
          chatId: { endsWith: '@g.us' },
          ...(segment.from || segment.until
            ? { timestamp: { ...(segment.from ? { gte: segment.from } : {}), ...(segment.until ? { lt: segment.until } : {}) } }
            : {}),
          ...(otherOwnerPeriods.length ? { NOT: { OR: otherOwnerPeriods } } : {})
        })),
        ...bySegment.map((segment) => ({ runtimeBindingId: segment.runtimeBindingId, chatId: { in: segment.chatIds }, ...range(segment.from, segment.until) })),
      ]
    };
  }

  /**
   * A read-only view of this archive across `runtimeBindingIds`: the bindings a community was linked
   * through (after a move between bot accounts). Only lookups follow the set; writes, pruning and
   * redaction stay on this binding. Callers pass bindings they already authorized, and still narrow
   * every read by chat and validity window.
   */
  forReadBindings(runtimeBindingIds: readonly string[]): this {
    const ids = [...new Set(runtimeBindingIds.filter(Boolean))];
    const view = Object.create(this) as this;
    view.readBindings = ids;
    return view;
  }

  /** The owner condition as before (a top-level runtimeBindingId) unless a lineage needs an OR clause. */
  private async ownerClauses(): Promise<{ top: Prisma.WaMessageSearchDocumentWhereInput; and: Prisma.WaMessageSearchDocumentWhereInput[] }> {
    const owner = await this.messageOwnerWhere();
    return owner.OR ? { top: {}, and: [owner] } : { top: owner, and: [] };
  }

  private readBindingFilter(): string | { in: string[] } {
    if (this.readBindings) return { in: [...this.readBindings] };
    // Reads keyed by message, media or person follow every bot of the lineage (messages were chosen above).
    const lineage = this.lineageCache ? this.viewBindings(this.lineageCache.view) : [];
    return lineage.length > 1 ? { in: lineage } : this.runtimeBindingId;
  }

  /**
   * `runtimeBindingIds`: bindings whose archive the caller already authorized, e.g. the earlier bots
   * of a community moved between accounts. Defaults to this binding only.
   */
  async getMediaDownload(mediaId: string, now: Date = new Date(), runtimeBindingIds?: readonly string[]): Promise<ChatArchiveMediaDownload | null> {
    const row = await this.db.waMessageMedia.findFirst({
      where: {
        id: mediaId,
        // An explicit set (the members' website) or this bot's lineage: a successor opens its predecessors' media.
        runtimeBindingId: { in: runtimeBindingIds?.length ? [...runtimeBindingIds] : this.viewBindings(await this.lineage()) },
        redactedAt: null,
        storageKey: { not: null },
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: now } }
        ]
      },
      include: {
        message: {
          select: { chatId: true }
        }
      }
    });
    if (!row?.storageKey) {
      return null;
    }
    // Resolve the exact candidate first. Applying the suppression relation to
    // the media table made PostgreSQL scan the archive for every attachment.
    const visible = await this.db.waMessageSearchDocument.findFirst({
      where: { AND: [
        { waMessageId: row.waMessageId, runtimeBindingId: row.runtimeBindingId, redactedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          message: { is: { archiveDisposition: { notIn: ['technical_hidden', 'unsupported_diagnostic'] } } } },
        await this.sensitiveMessageExclusion()
      ] },
      select: { id: true }
    });
    if (!visible) return null;
    const buffer = await this.mediaStore.read(row.storageKey);
    if (!buffer) {
      return null;
    }
    return {
      media: toMediaSummary(row),
      chatId: row.message.chatId,
      buffer
    };
  }

  async avatarDataUrlsForMessages(
    messages: ChatArchiveSearchResult[],
    options: ChatArchiveAvatarLoadOptions = {}
  ): Promise<ChatArchiveAvatarDataUrls> {
    const loaded = await this.loadMessageAvatars(messages, options);
    return new Map([...loaded].filter((entry): entry is [string, string] => entry[1] !== null));
  }

  private async loadMessageAvatars(messages: ChatArchiveSearchResult[], options: ChatArchiveAvatarLoadOptions) {
    const avatarRefs = archiveIdentityAvatarRefs(messages);
    if (avatarRefs.length === 0) {
      return new Map<string, string | null>();
    }
    const maxDataUrlCharacters = options.maxDataUrlCharacters ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(maxDataUrlCharacters) || maxDataUrlCharacters < 0) {
      throw new RangeError('Archive avatar maximum size must be a non-negative safe integer.');
    }
    const references = new Map(avatarRefs.map(({ identityId, wids }) => [identityId, wids]));
    const chosen = await chooseArchiveAvatars(this.db, this.readBindingFilter(), references);
    const candidates = [...chosen];
    if (!options.prioritizeMessageOrder) candidates.sort((a, b) => (a[1]?.wid ?? '').localeCompare(b[1]?.wid ?? ''));
    const avatars = new Map<string, string | null>();
    let dataUrlCharacters = 0;
    for (const [identityId, row] of candidates) {
      if (!row?.storageKey || !row.mimeType || !archiveAvatarMime.test(row.mimeType)) {
        avatars.set(identityId, null);
        continue;
      }
      if (dataUrlCharacters >= maxDataUrlCharacters) continue;
      const buffer = await this.mediaStore.read(row.storageKey);
      if (buffer) {
        const dataUrl = `data:${row.mimeType};base64,${buffer.toString('base64')}`;
        if (dataUrlCharacters + dataUrl.length > maxDataUrlCharacters) {
          continue;
        }
        avatars.set(identityId, dataUrl);
        dataUrlCharacters += dataUrl.length;
      }
    }
    return avatars;
  }

  async avatarDataUrlUpdates(chatId: string, searchDocumentIds: string[], avatarReader: ChatArchiveService, maxDataUrlCharacters: number) {
    const details = await this.getMessageDetails({ chatId, searchDocumentIds, resolveReplyCopies: false });
    return avatarReader.loadMessageAvatars(details, { maxDataUrlCharacters, prioritizeMessageOrder: true });
  }

  /** Serve cached thumbnails immediately. A ready account runtime handles requested refreshes. */
  async conversationAvatarDataUrls(chatIds: string[], refresh = false): Promise<Map<string, string>> {
    if (chatIds.length > 200) throw new TypeError('At most 200 conversation thumbnails are supported.');
    const ids = uniqueStrings(chatIds);
    if (!ids.length) return new Map();
    const identities = await this.identityAddresses.resolvePersistedStableIdentities(ids.filter(id => !id.endsWith('@g.us')));
    const aliases = new Map(identities.map(({ wid, resolution }) => [wid, this.identityAddresses.contactLookupAddresses(resolution)]));
    if (refresh) {
      const byIdentity = new Map(identities.map(({ wid, resolution }) => [wid, resolution.deliveryChatId]));
      void this.requestConversationAvatars(uniqueStrings(ids.map(id => byIdentity.get(id) || id)))
        .catch(error => logger.debug({ error }, 'Conversation avatar request could not be recorded'));
    }
    const selected = await chooseArchiveAvatars(this.db, this.readBindingFilter(),
      new Map(ids.map(id => [id, [id, ...(aliases.get(id) ?? [])]])));
    const loaded = new Map<string, string>(); const result = new Map<string, string>(); let budget = 2 * 1024 * 1024;
    for (const [id, row] of selected) {
      if (!row?.storageKey || !row.mimeType || !archiveAvatarMime.test(row.mimeType)) continue;
      let data = loaded.get(row.storageKey);
      if (!data) { const buffer = await this.mediaStore.read(row.storageKey); if (!buffer || buffer.length > 299_970) continue;
        data = `data:${row.mimeType};base64,${buffer.toString('base64')}`; if (data.length > budget) continue; budget -= data.length; loaded.set(row.storageKey, data); }
      result.set(id, data);
    }
    return result;
  }

  private async requestConversationAvatars(wids: string[], force = false): Promise<void> {
    const now = new Date();
    const stale = new Date(now.getTime() - ARCHIVE_AVATAR_REFRESH_INTERVAL_MS);
    const retry = new Date(now.getTime() - ARCHIVE_AVATAR_RETRY_INTERVAL_MS);
    const eligible = wids.filter(wid => /^[0-9]+(?:-[0-9]+)?@(?:g\.us|s\.whatsapp\.net|c\.us|lid)$/u.test(wid));
    if (!eligible.length) return;
    await this.db.$executeRaw(Prisma.sql`
      INSERT INTO "WaArchiveAvatar" AS "avatar" ("id", "runtimeBindingId", "wid", "refreshedAt", "updatedAt", "refreshRequestedAt")
      SELECT candidate.id, ${this.runtimeBindingId}, candidate.wid, ${new Date(0)}, ${now}, ${now}
      FROM (VALUES ${Prisma.join(eligible.map(wid => Prisma.sql`(${randomUUID()}::text, ${wid}::text)`))}) candidate(id, wid)
      LEFT JOIN "WaArchiveAvatar" current ON current."runtimeBindingId" = ${this.runtimeBindingId} AND current."wid" = candidate.wid
      WHERE current.id IS NULL
        OR (${force} AND (current."refreshRequestedAt" IS NULL OR current."refreshAttemptedAt" >= current."refreshRequestedAt"))
        OR (current."refreshRequestedAt" IS NULL AND current."refreshedAt" < ${stale}
          AND (current."refreshAttemptedAt" IS NULL OR current."refreshAttemptedAt" < ${retry}))
      ON CONFLICT ("runtimeBindingId", "wid") DO UPDATE SET "refreshRequestedAt" = excluded."refreshRequestedAt"
      WHERE (${force} AND ("avatar"."refreshRequestedAt" IS NULL OR "avatar"."refreshAttemptedAt" >= "avatar"."refreshRequestedAt"))
        OR ("avatar"."refreshRequestedAt" IS NULL AND "avatar"."refreshedAt" < ${stale}
          AND ("avatar"."refreshAttemptedAt" IS NULL OR "avatar"."refreshAttemptedAt" < ${retry}))
    `);
  }

  async requestChangedAvatar(wid: string, ownWid?: string, removedAt?: Date): Promise<boolean> {
    const [identity] = wid.endsWith('@g.us') ? [] : await this.identityAddresses.resolvePersistedStableIdentities([wid]);
    const resolution = identity?.resolution;
    const addresses = avatarAddresses([wid, ...(resolution ? this.identityAddresses.contactLookupAddresses(resolution) : [])]);
    const address = ownWid && addresses.includes(ownWid) ? ownWid : resolution?.addressBookWid ?? wid;
    const changed = removedAt ? await this.storeAvatar(address, null, removedAt) : false;
    await this.requestConversationAvatars([address], true);
    return changed;
  }

  async refreshRequestedAvatars(read: (wid: string) => Promise<ArchivePicture>, canRead: () => boolean, changed?: () => void): Promise<void> {
    const queued = await this.db.waArchiveAvatar.findMany({
      where: { runtimeBindingId: this.runtimeBindingId, refreshRequestedAt: { not: null } },
      orderBy: { refreshRequestedAt: 'asc' }, take: ARCHIVE_AVATAR_BATCH, select: { wid: true }
    });
    for (const { wid } of queued) {
      if (!canRead()) break;
      if (await this.refreshAvatar(wid, read)) changed?.();
    }
  }

  async queueAccountAvatar(wid: string): Promise<void> {
    await this.requestConversationAvatars([wid]);
  }

  /** Warm the same persistent avatar cache for the verified account identity. */
  async refreshAccountProfilePicture(wid: string, downloadProfilePicture: (wid: string) => Promise<DownloadedMedia | null>): Promise<void> {
    await this.refreshAuthorAvatar(wid, downloadProfilePicture);
  }

  private async refreshArchivedChatAvatars(
    chatId: string,
    downloadProfilePicture: (wid: string) => Promise<DownloadedMedia | null>
  ): Promise<void> {
    const rows = await this.db.waMessage.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        chatId
      },
      select: {
        authorWid: true,
        reply: {
          select: { targetAuthorWid: true }
        },
        reaction: {
          select: { reactorWid: true }
        },
        objectStateEvents: {
          select: { actorWid: true }
        },
        searchDocument: {
          select: {
            mentions: {
              select: { mentionedWid: true }
            }
          }
        }
      }
    });
    const observedWids = uniqueStrings(rows.flatMap((row) => [
      row.authorWid ?? '',
      row.reply?.targetAuthorWid ?? '',
      row.reaction?.reactorWid ?? '',
      ...(row.objectStateEvents ?? []).map((event) => event.actorWid ?? ''),
      ...(row.searchDocument?.mentions ?? []).map((mention) => mention.mentionedWid)
    ]));
    const identities = observedWids.length > 0
      ? await this.authorIdentities(observedWids)
      : new Map<string, ChatArchiveAuthorIdentity>();
    const identitiesById = new Map(
      [...identities.values()].map((identity) => [identity.identityId, identity])
    );
    const parent = chatId.endsWith('@g.us') ? await this.db.groupCommunityMetadata.findFirst({
      where: { group: { runtimeBindingId: this.runtimeBindingId, chatId } }, select: { linkedParentChatId: true }
    }) : null;
    const wids = uniqueStrings([chatId, parent?.linkedParentChatId ?? '',
      ...[...identitiesById.values()].map((identity) => identity.referenceWid ?? '')]);
    for (let offset = 0; offset < wids.length; offset += ARCHIVE_AVATAR_DOWNLOAD_CONCURRENCY) {
      await Promise.all(
        wids
          .slice(offset, offset + ARCHIVE_AVATAR_DOWNLOAD_CONCURRENCY)
          .map((wid) => this.refreshAuthorAvatar(wid, downloadProfilePicture))
      );
    }
  }

  private async refreshAuthorAvatar(
    wid: string,
    downloadProfilePicture: (wid: string) => Promise<DownloadedMedia | null>
  ): Promise<void> {
    await this.refreshAvatar(wid, async address => {
      const photo = await downloadProfilePicture(address);
      return photo ? { status: 'found', ...photo } : { status: 'unavailable' };
    });
  }

  private readonly avatarRefreshes = new Map<string, Promise<boolean>>();

  private async refreshAvatar(wid: string, read: (wid: string) => Promise<ArchivePicture>): Promise<boolean> {
    const address = wid.trim();
    if (!address) return false;
    const pending = this.avatarRefreshes.get(address);
    if (pending) return pending;
    const work = this.refreshOneAvatar(address, read).finally(() => this.avatarRefreshes.delete(address));
    this.avatarRefreshes.set(address, work);
    return work;
  }

  private async refreshOneAvatar(wid: string, read: (wid: string) => Promise<ArchivePicture>): Promise<boolean> {
    const now = new Date();
    const where = { runtimeBindingId_wid: { runtimeBindingId: this.runtimeBindingId, wid } };
    const existing = await this.db.waArchiveAvatar.findUnique({ where });
    if (existing && !existing.refreshRequestedAt && (
      now.getTime() - existing.refreshedAt.getTime() < ARCHIVE_AVATAR_REFRESH_INTERVAL_MS ||
      existing.refreshAttemptedAt && now.getTime() - existing.refreshAttemptedAt.getTime() < ARCHIVE_AVATAR_RETRY_INTERVAL_MS
    )) return false;

    if (existing?.refreshRequestedAt) {
      // A newer event can leave one request queued while this read is in flight.
      const claimed = await this.db.waArchiveAvatar.updateMany({ where: {
        id: existing.id, refreshedAt: existing.refreshedAt, refreshRequestedAt: existing.refreshRequestedAt
      }, data: { refreshAttemptedAt: now } });
      if (!claimed.count) return false;
    }
    const result = await read(wid).catch(() => ({ status: 'unavailable' as const }));
    if (result.status === 'absent' || result.status === 'found' && result.buffer.length > 0 &&
        result.buffer.length <= MAX_ARCHIVE_AVATAR_BYTES && archiveAvatarMime.test(result.mimeType)) {
      return this.storeAvatar(wid, result.status === 'found' ? result : null, now, existing);
    }
    const data = { refreshAttemptedAt: now, refreshRequestedAt: null };
    if (existing) {
      await this.db.waArchiveAvatar.updateMany({ where: { id: existing.id, refreshedAt: existing.refreshedAt,
        refreshRequestedAt: existing.refreshRequestedAt }, data });
    } else {
      await this.db.waArchiveAvatar.createMany({ data: { runtimeBindingId: this.runtimeBindingId, wid,
        refreshedAt: new Date(0), ...data }, skipDuplicates: true });
    }
    return false;
  }

  async storeAccountAvatar(wid: string, dataUrl: string | null, syncedAt: Date): Promise<boolean> {
    const picture = dataUrl?.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+=*)$/u);
    if (dataUrl !== null && !picture) throw new Error('Invalid synced account picture.');
    return this.storeAvatar(wid, picture ? { mimeType: picture[1]!, buffer: Buffer.from(picture[2]!, 'base64') } : null, syncedAt);
  }

  private async storeAvatar(wid: string, picture: DownloadedMedia | null, at: Date,
    observed?: Awaited<ReturnType<PrismaClient['waArchiveAvatar']['findUnique']>>, retry = true): Promise<boolean> {
    const key = { runtimeBindingId: this.runtimeBindingId, wid };
    const existing = observed === undefined
      ? await this.db.waArchiveAvatar.findUnique({ where: { runtimeBindingId_wid: key } }) : observed;
    if (existing && existing.refreshedAt >= at) return false;
    const sha256 = picture ? createHash('sha256').update(picture.buffer).digest('hex') : null;
    const changed = existing?.sha256 !== sha256 || existing?.confirmedAbsent !== !picture;
    const storageKey = picture && (existing?.sha256 !== sha256 || !existing.storageKey)
      ? await this.mediaStore.write({ whatsAppAccountId: this.whatsAppAccountId, mediaId: `avatar-${randomUUID()}`, buffer: picture.buffer })
      : picture ? existing?.storageKey ?? null : null;
    const data = { mimeType: picture?.mimeType ?? null, sha256, storageKey, refreshedAt: at, confirmedAbsent: !picture,
      refreshAttemptedAt: at, refreshRequestedAt: null };
    const write = existing
      ? await this.db.waArchiveAvatar.updateMany({ where: { id: existing.id, refreshedAt: existing.refreshedAt,
        refreshRequestedAt: existing.refreshRequestedAt }, data })
      : await this.db.waArchiveAvatar.createMany({ data: { ...key, ...data }, skipDuplicates: true });
    const unused = write.count ? existing?.storageKey : storageKey;
    if (unused && (write.count ? unused !== storageKey : unused !== existing?.storageKey)) {
      await this.mediaStore.delete(unused).catch(() => undefined);
    }
    if (!write.count && observed === undefined && retry) return this.storeAvatar(wid, picture, at, undefined, false);
    return Boolean(write.count && changed);
  }

  private async prepareMediaArchive(
    message: NormalizedMessage,
    downloadMedia: ((messageId: string) => Promise<DownloadedMedia | null>) | undefined
  ): Promise<ArchiveMediaPlan[] | null> {
    const metadata = message.media ?? (message.mediaMimeType ? { mimeType: message.mediaMimeType } : undefined);
    if (!message.hasMedia && !metadata) {
      return null;
    }

    if (metadata?.sizeBytes !== undefined && metadata.sizeBytes > MAX_STORED_MEDIA_BYTES) {
      return [metadataOnlyMediaPlan(metadata)];
    }

    const downloaded = downloadMedia ? await downloadMedia(message.id).catch(() => null) : null;
    if (downloaded?.files && downloaded.files.length > 0) {
      return mediaPlansFromFiles(message.timestamp, downloaded.files);
    }
    if (!downloaded) {
      return metadata ? [metadataOnlyMediaPlan(metadata)] : null;
    }

    const sizeBytes = downloaded.buffer.length;
    const sha256 = createHash('sha256').update(downloaded.buffer).digest('hex');
    const media = {
      filename: sanitizeFilename(downloaded.filename ?? metadata?.filename ?? `${message.id}.bin`),
      mimeType: downloaded.mimeType ?? metadata?.mimeType,
      sizeBytes,
      sha256
    };

    if (sizeBytes > MAX_STORED_MEDIA_BYTES) {
      return [{
        id: randomUUID(),
        ...media,
        retentionClass: 'METADATA_ONLY'
      }];
    }

    return [{
      id: randomUUID(),
      ...media,
      retentionClass: 'INDEFINITE',
      buffer: downloaded.buffer
    }];
  }

  private async resolveEffectiveUnitIds(unitIds: string[]): Promise<string[]> {
    const effectiveUnitIds: string[] = [];
    for (const unitId of unitIds) {
      effectiveUnitIds.push(...(await this.resolveScopeLineage(unitId)));
    }
    return uniqueStrings(effectiveUnitIds);
  }

  private async resolveScopeLineage(unitId: string): Promise<string[]> {
    const lineage: string[] = [];
    const visited = new Set<string>();
    let currentUnitId: string | null = unitId;

    while (currentUnitId) {
      if (visited.has(currentUnitId)) {
        throw new Error(`Scope tree cycle detected at ${currentUnitId}`);
      }
      visited.add(currentUnitId);
      const scope: Pick<BotProfile, 'id' | 'parentProfileId'> | null = await this.db.botProfile.findFirst({
        where: { id: currentUnitId, whatsAppAccountId: this.whatsAppAccountId },
        select: { id: true, parentProfileId: true }
      });
      if (!scope) {
        break;
      }
      lineage.unshift(scope.id);
      currentUnitId = scope.parentProfileId;
    }

    return lineage;
  }

  private async resolveGroupId(chatId: string): Promise<string | undefined> {
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      select: { id: true }
    });
    return group?.id;
  }

  private async resolveSearchChatIds(input: ChatArchiveSearchInput): Promise<SearchChatIdFilter> {
    let requestedChatIds = uniqueStrings(input.chatIds ?? []);
    const unitIds = uniqueStrings([
      ...(input.unitId ? [input.unitId] : []),
      ...(input.unitIds ?? [])
    ]);
    if (unitIds.length === 0) {
      if (requestedChatIds.length === 0) {
        return input.chatIds === undefined ? { kind: 'all' } : { kind: 'none' };
      }
      const privateIds = requestedChatIds.filter(id => /@(c\.us|s\.whatsapp\.net|lid)$/.test(id));
      if (privateIds.length) {
        const matches = await this.identityAddresses.resolvePersistedStableIdentities(privateIds);
        requestedChatIds = uniqueStrings([...requestedChatIds, ...matches.flatMap(match =>
          match.resolution.aliases.filter(id => /@(c\.us|s\.whatsapp\.net|lid)$/.test(id)))]);
      }
      const chatIds = input.includeCommunityRootGroups === true
        ? requestedChatIds
        : await this.excludeCommunityRootGroupChatIds(requestedChatIds);
      return chatIds.length > 0 ? { kind: 'some', chatIds } : { kind: 'none' };
    }

    const members = await this.db.unitChat.findMany({ where: { unitId: { in: unitIds } }, select: { chatId: true } });
    const observed = await this.db.groupRegistry.findMany({ where: { runtimeBindingId: this.readBindingFilter(),
      chatId: { in: members.map(chat => chat.chatId) } }, select: { chatId: true } });
    const scopedChatIds = uniqueStrings(observed.map(group => group.chatId));
    const chatIds = requestedChatIds.length > 0
      ? scopedChatIds.filter((chatId) => requestedChatIds.includes(chatId))
      : scopedChatIds;
    const visibleChatIds = input.includeCommunityRootGroups === true
      ? chatIds
      : await this.excludeCommunityRootGroupChatIds(chatIds);
    return visibleChatIds.length > 0 ? { kind: 'some', chatIds: visibleChatIds } : { kind: 'none' };
  }

  private async communityRootGroupSearchPredicate(input: { includeCommunityRootGroups?: boolean | undefined }): Promise<Prisma.WaMessageSearchDocumentWhereInput> {
    if (input.includeCommunityRootGroups === true) {
      return {};
    }
    const chatIds = await this.communityRootGroupChatIds();
    return chatIds.length > 0 ? { chatId: { notIn: chatIds } } : {};
  }

  private async excludeCommunityRootGroupChats<Chat extends { chatId: string; group?: { communityMetadata?: GroupCommunityMetadataShape | null } | null }>(
    chats: Chat[]
  ): Promise<Chat[]> {
    if (chats.length === 0) {
      return chats;
    }
    const rootChatIds = new Set(await this.communityRootGroupChatIds(chats.map((chat) => chat.chatId)));
    return chats.filter((chat) => !isCommunityRootMetadata(chat.group?.communityMetadata) && !rootChatIds.has(chat.chatId));
  }

  private async excludeCommunityRootGroupChatIds(chatIds: string[]): Promise<string[]> {
    if (chatIds.length === 0) {
      return [];
    }
    const rootChatIds = new Set(await this.communityRootGroupChatIds(chatIds));
    return chatIds.filter((chatId) => !rootChatIds.has(chatId));
  }

  private async isCommunityRootGroup(chatId: string, metadata?: GroupCommunityMetadataShape | null | undefined): Promise<boolean> {
    if (isCommunityRootMetadata(metadata)) {
      return true;
    }
    const rootChatIds = await this.communityRootGroupChatIds([chatId]);
    return rootChatIds.includes(chatId);
  }

  private async communityRootGroupChatIds(candidateChatIds?: string[] | undefined): Promise<string[]> {
    const candidates = candidateChatIds ? uniqueStrings(candidateChatIds) : [];
    if (candidateChatIds && candidates.length === 0) {
      return [];
    }
    const db = this.db as unknown as {
      groupRegistry?: {
        findMany(args: Prisma.GroupRegistryFindManyArgs): Promise<Array<{ chatId: string }>>;
      };
      groupCommunityMetadata?: {
        findMany(args: Prisma.GroupCommunityMetadataFindManyArgs): Promise<Array<{ linkedParentChatId: string | null }>>;
      };
    };
    const [explicitRoots, referencedParents] = await Promise.all([
      db.groupRegistry?.findMany
        ? db.groupRegistry.findMany({
            where: {
              runtimeBindingId: this.readBindingFilter(),
              ...(candidates.length > 0 ? { chatId: { in: candidates } } : {}),
              communityMetadata: {
                is: {
                  isCommunity: true
                }
              }
            },
            select: { chatId: true }
          }).catch(() => [])
        : Promise.resolve([]),
      db.groupCommunityMetadata?.findMany
        ? db.groupCommunityMetadata.findMany({
            where: {
              ...(candidates.length > 0
                ? { linkedParentChatId: { in: candidates } }
                : { linkedParentChatId: { not: null } }),
              group: {
                runtimeBindingId: this.readBindingFilter()
              }
            },
            select: { linkedParentChatId: true }
          }).catch(() => [])
        : Promise.resolve([])
    ]);
    const candidateSet = candidates.length > 0 ? new Set(candidates) : null;
    return uniqueStrings([
      ...explicitRoots.map((group) => group.chatId),
      ...referencedParents.flatMap((row) => row.linkedParentChatId ? [row.linkedParentChatId] : [])
    ]).filter((chatId) => !candidateSet || candidateSet.has(chatId));
  }

  private async privateChatDisplayNames(chatIds: string[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    const identities = await this.authorIdentities(uniqueStrings(chatIds));
    for (const chatId of chatIds) {
      const displayName = identities.get(chatId)?.displayName;
      if (displayName) {
        names.set(chatId, displayName);
      }
    }
    return names;
  }

  private async withPageAuthorIdentities(
    items: ChatArchiveMessagePageItem[]
  ): Promise<ChatArchiveMessagePageItem[]> {
    const authorWids = uniqueStrings(items.flatMap((item) => item.authorWid ? [item.authorWid] : []));
    const identitiesByWid = authorWids.length > 0
      ? await this.authorIdentities(authorWids)
      : new Map<string, ChatArchiveAuthorIdentity>();
    return items.map((item) => ({
      ...item,
      ...(item.authorWid
        ? { authorIdentity: requiredAuthorIdentity(identitiesByWid, item.authorWid) }
        : {})
    }));
  }

  private groupChatWhere(chatId: string): Prisma.GroupRegistryWhereUniqueInput {
    return {
      runtimeBindingId_chatId: {
        runtimeBindingId: this.runtimeBindingId,
        chatId
      }
    };
  }

  private async fillReplyCopies(
    rows: ArchiveRow[],
    results: ChatArchiveSearchResult[],
    visibility: () => Promise<Prisma.WaMessageSearchDocumentWhereInput | null>
  ): Promise<void> {
    const pending = results.flatMap((result, index) => {
      const reply = result.replyTo;
      if (!reply || GROUP_HISTORY_DELETE_TYPES.includes(result.messageType)
        || (reply.bodyText != null && reply.authorWid != null && reply.messageType != null && reply.hasMedia != null)) return [];
      const { chatId, runtimeBindingId } = rows[index]!;
      const parsed = parseSerializedWhatsAppMessageId(reply.messageId);
      if (parsed && parsed.remoteChatId !== chatId) return [];
      return [{ reply, chatId, runtimeBindingId, group: chatId.endsWith('@g.us'), key: archiveMessageKey(chatId, reply.messageId) }];
    });
    if (!pending.length) return;
    const visible = await visibility();
    if (!visible) return;

    const matchesByChat = new Map<string, { chatId: string; runtimeBindingId?: string; ids: Set<string>; prefixes: Set<string> }>();
    for (const { chatId, group, key, reply, runtimeBindingId } of pending) {
      const scope = JSON.stringify([chatId, group ? undefined : runtimeBindingId]);
      const matches = matchesByChat.get(scope) ?? {
        chatId, ...(group ? {} : { runtimeBindingId }), ids: new Set<string>(), prefixes: new Set<string>()
      };
      matches.ids.add(reply.messageId);
      if (group) {
        matches.ids.add(key);
        for (const direction of ['true', 'false']) {
          const id = `${direction}_${chatId}_${key}`;
          matches.ids.add(id);
          matches.prefixes.add(`${id}_`);
        }
      }
      matchesByChat.set(scope, matches);
    }
    const targetMatches = (field: 'waMsgId' | 'targetWaMsgId') => [...matchesByChat.values()].map(({ ids, prefixes, ...scope }) => {
      const OR = [{ [field]: { in: [...ids] } }, ...[...prefixes].map(startsWith => ({ [field]: { startsWith } }))];
      return field === 'waMsgId' ? { ...scope, OR } : { ...scope, reply: { is: { OR } } };
    });
    const bindingFilter = this.readBindingFilter();
    const candidates = await this.db.waMessage.findMany({
      where: { runtimeBindingId: bindingFilter, OR: [
        { searchDocument: { is: visible }, AND: [{ OR: [{ archiveViewOnce: null }, { archiveViewOnce: false }] }],
          archiveDisposition: { notIn: ['technical_hidden', 'unsupported_diagnostic'] },
          messageType: { notIn: ['authentication-code', ...GROUP_HISTORY_DELETE_TYPES] },
          OR: targetMatches('waMsgId') },
        { messageType: { in: GROUP_HISTORY_DELETE_TYPES },
          OR: targetMatches('targetWaMsgId') }
      ] },
      select: { runtimeBindingId: true, chatId: true, waMsgId: true, authorWid: true, messageType: true, hasMedia: true,
        searchDocument: { select: { bodyText: true } }, reply: { select: { targetWaMsgId: true } } },
      orderBy: [{ timestamp: 'desc' }, { waMsgId: 'asc' }, { runtimeBindingId: 'asc' }]
    });

    const sharedSuppressions = new Set<string>();
    const suppressionsByBinding = new Map<string, Set<string>>();
    if (typeof bindingFilter !== 'string' && candidates.length) {
      const providerIds = uniqueStrings(candidates.flatMap(row => [row.waMsgId, row.reply?.targetWaMsgId ?? ''])
        .map(id => parseSerializedWhatsAppMessageId(id)?.stanzaId ?? id));
      const suppressions = await this.db.sensitiveMessageSuppression.findMany({
        where: { runtimeBindingId: bindingFilter, providerMessageId: { in: providerIds } },
        select: { runtimeBindingId: true, providerMessageId: true }
      });
      for (const { runtimeBindingId, providerMessageId } of suppressions) {
        sharedSuppressions.add(providerMessageId);
        const ids = suppressionsByBinding.get(runtimeBindingId) ?? new Set<string>();
        ids.add(providerMessageId);
        suppressionsByBinding.set(runtimeBindingId, ids);
      }
    }

    const matchKey = (chatId: string, id: string, bindingId?: string) =>
      JSON.stringify([chatId, bindingId, bindingId === undefined ? archiveMessageKey(chatId, id) : id]);
    const originals = new Map<string, typeof candidates>();
    const deleted = new Set<string>();
    for (const row of candidates) {
      const group = row.chatId.endsWith('@g.us');
      const bindingId = group ? undefined : row.runtimeBindingId;
      if (GROUP_HISTORY_DELETE_TYPES.includes(row.messageType)) {
        if (row.reply) deleted.add(matchKey(row.chatId, row.reply.targetWaMsgId, bindingId));
      } else {
        const suppressed = group ? sharedSuppressions : suppressionsByBinding.get(row.runtimeBindingId);
        if (suppressed && (isSuppressedArchiveMessageId(row.waMsgId, suppressed)
          || (row.reply && isSuppressedArchiveMessageId(row.reply.targetWaMsgId, suppressed)))) continue;
        const key = matchKey(row.chatId, row.waMsgId, bindingId);
        const matches = originals.get(key) ?? [];
        matches.push(row);
        originals.set(key, matches);
      }
    }
    for (const { reply, chatId, runtimeBindingId, group } of pending) {
      const key = matchKey(chatId, reply.messageId, group ? undefined : runtimeBindingId);
      if (deleted.has(key)) continue;
      const matches = originals.get(key) ?? [];
      const original = matches.find(row => row.runtimeBindingId === runtimeBindingId && row.waMsgId === reply.messageId)
        ?? (group ? matches.find(row => row.runtimeBindingId === runtimeBindingId &&
          parseSerializedWhatsAppMessageId(row.waMsgId)?.fromMe === parseSerializedWhatsAppMessageId(reply.messageId)?.fromMe)
          ?? matches.find(row => row.runtimeBindingId !== runtimeBindingId) : undefined);
      if (!original?.searchDocument) continue;
      reply.bodyText ??= original.searchDocument.bodyText;
      reply.authorWid ??= original.authorWid;
      reply.messageType ??= original.messageType;
      reply.hasMedia ??= original.hasMedia;
    }
  }

  private async fillAlbumQuotes(rows: ArchiveRow[], results: ChatArchiveSearchResult[], visibility: ArchiveAlbumVisibility) {
    const linkedItems = rows.flatMap(({ runtimeBindingId, chatId, message, waMessageId }, index) =>
      message.albumParentStanzaId && !results[index]!.replyTo
        ? [{ runtimeBindingId, chatId, parentStanzaId: message.albumParentStanzaId, waMessageId, waMsgId: message.waMsgId, index }]
        : []);
    if (!linkedItems.length) return;
    const windows = visibility.albumWindows;
    const quotes = await archiveAlbumQuotes(this.db, linkedItems, {
      now: visibility.now ?? new Date(), includeExpired: visibility.includeExpired, snapshotAt: visibility.snapshotAt,
      windows, owner: windows ? Prisma.empty : archiveOwnerSql(await this.messageOwnerWhere())
    });
    for (const item of linkedItems) {
      const quote = quotes.get(archiveAlbumKey(item));
      if (!quote || (windows
        ? quote.firstItemStanzaId !== archiveMessageKey(item.chatId, item.waMsgId)
        : quote.firstItemId !== item.waMessageId)) continue;
      const { messageId, authorWid, messageType, bodyText, hasMedia } = quote;
      results[item.index]!.replyTo = { messageId, authorWid, messageType, bodyText, hasMedia };
    }
  }

  private async withAuthorIdentities(
    rows: ArchiveRow[],
    objectStateAsOf: Date,
    replyVisibility: (() => Promise<Prisma.WaMessageSearchDocumentWhereInput | null>) | undefined,
    albumVisibility: ArchiveAlbumVisibility,
    explicitView?: { chatId: string; bindingByTarget: ReadonlyMap<string, string> }
  ): Promise<ChatArchiveSearchResult[]> {
    const results = rows.map(toSearchResult);
    await this.fillAlbumQuotes(rows, results, albumVisibility);
    if (replyVisibility) await this.fillReplyCopies(rows, results, replyVisibility);
    // Crew reads obtain the authorized bindings from the lineage, unlike explicit
    // archive views. Reconcile activity on the already selected group messages
    // without broadening the message owner, chat or time window.
    const chatId = rows[0]?.chatId;
    const bindings = this.readBindingFilter();
    const shared = explicitView ?? (chatId?.endsWith('@g.us') && typeof bindings !== 'string' && bindings.in.length > 1
      && rows.every(row => row.chatId === chatId)
      ? { chatId, bindingByTarget: new Map(rows.map(row => [row.message.waMsgId, row.runtimeBindingId])) }
      : undefined);
    const targetMessageIds = uniqueStrings(results.map((result) => result.waMsgId));
    const targetByKey = new Map(targetMessageIds.map(id => [shared ? archiveMessageKey(shared.chatId, id) : id, id]));
    const keys = [...targetByKey.keys()];
    const serializedTargets = shared ? keys.flatMap(key => [
      `true_${shared.chatId}_${key}`, `false_${shared.chatId}_${key}`
    ]) : [];
    const eventTargets = shared ? {
      OR: [
        { targetWaMsgId: { in: uniqueStrings([...targetMessageIds, ...keys, ...serializedTargets]) } },
        ...serializedTargets.map(alias => ({ targetWaMsgId: { startsWith: `${alias}_` } }))
      ]
    } : { targetWaMsgId: { in: targetMessageIds } };
    const [reactionRows, stateRows] = targetMessageIds.length > 0
      ? await Promise.all([
        this.db.waMessageReaction.findMany({
          where: {
            runtimeBindingId: bindings,
            ...eventTargets,
            ...(shared ? { message: { chatId: shared.chatId } } : {}),
            reactedAt: { lte: objectStateAsOf }
          },
          select: {
            targetWaMsgId: true,
            runtimeBindingId: true,
            reactorWid: true,
            emoji: true,
            removed: true,
            reactedAt: true,
            message: {
              select: { waMsgId: true }
            }
          },
          orderBy: [
            { reactedAt: 'asc' },
            { id: 'asc' }
          ]
        }),
        (typeof (this.db as unknown as { waObjectStateEvent?: { findMany?: unknown } }).waObjectStateEvent?.findMany === 'function'
          ? this.db.waObjectStateEvent.findMany({
          where: {
            runtimeBindingId: bindings,
            ...(shared ? { targetMessage: { chatId: shared.chatId } } : {}),
            ...eventTargets,
            occurredAt: { lte: objectStateAsOf }
          },
          select: {
            id: true,
            runtimeBindingId: true,
            sourceWaMsgId: true,
            targetWaMsgId: true,
            eventKind: true,
            actorWid: true,
            payloadJson: true,
            occurredAt: true,
            receivedAt: true,
            receiptOrderingReviewRequired: true,
            removed: true
          },
          orderBy: [
            { occurredAt: 'asc' },
            { id: 'asc' }
          ]
          })
          : Promise.resolve([]))
      ])
      : [[], []];
    let reactions = reactionRows.filter(row => !row.removed && row.emoji !== '');
    let objectStateRows = stateRows;
    if (shared) {
      // Reactions are the latest state of a reactor's slot in each binding.
      // Keep removals until the observers' copies have been reconciled.
      const preferredBinding = (row: typeof reactionRows[number] | typeof stateRows[number]) =>
        shared.bindingByTarget.get(row.targetWaMsgId) === row.runtimeBindingId;
      const bySource = new Map<string, typeof reactionRows[number]>();
      for (const row of reactionRows) {
        const target = targetByKey.get(archiveMessageKey(shared.chatId, row.targetWaMsgId));
        if (!target) continue;
        const key = JSON.stringify([target, archiveMessageKey(shared.chatId, row.message.waMsgId)]);
        const event = { ...row, targetWaMsgId: target };
        if (!bySource.has(key) || preferredBinding(event)) bySource.set(key, event);
      }
      // Keep removals until the identity lookup can join a phone address with its LID.
      reactions = [...bySource.values()];

      const byEvent = new Map<string, typeof stateRows[number]>();
      for (const row of stateRows) {
        const target = targetByKey.get(archiveMessageKey(shared.chatId, row.targetWaMsgId));
        if (!target) continue;
        const key = JSON.stringify([target, archiveMessageKey(shared.chatId, row.sourceWaMsgId)]);
        const event = { ...row, targetWaMsgId: target };
        if (!byEvent.has(key) || preferredBinding(event)) byEvent.set(key, event);
      }
      objectStateRows = [...byEvent.values()].sort((left, right) => left.occurredAt.getTime() - right.occurredAt.getTime());
    }
    const anonymousPollTargets = new Set(results.flatMap((result) =>
      result.payload?.kind === 'poll' && result.payload.poll.hideParticipantName
        ? [result.waMsgId]
        : []
    ));
    const reactionWids = reactions.map((reaction) => reaction.reactorWid);
    const objectStateWids = objectStateRows.flatMap((event) =>
      event.actorWid && !anonymousPollTargets.has(event.targetWaMsgId) ? [event.actorWid] : []
    );
    const identityWids = uniqueStrings(results.flatMap((result) => [
      result.authorWid ?? '',
      result.replyTo?.authorWid ?? '',
      ...result.mentions.map((mention) => mention.wid)
    ]).concat(reactionWids, objectStateWids));
    const identitiesByWid = identityWids.length > 0
      ? await this.authorIdentities(identityWids)
      : new Map<string, ChatArchiveAuthorIdentity>();
    if (shared) {
      const byReactor = new Map<string, typeof reactionRows[number]>();
      for (const row of reactions) {
        const person = identitiesByWid.get(row.reactorWid)?.identityId ?? row.reactorWid;
        const key = JSON.stringify([row.targetWaMsgId, person]);
        const kept = byReactor.get(key);
        const preferred = shared.bindingByTarget.get(row.targetWaMsgId) === row.runtimeBindingId;
        if (!kept || row.reactedAt > kept.reactedAt || (row.reactedAt.getTime() === kept.reactedAt.getTime() && preferred)) {
          byReactor.set(key, row);
        }
      }
      reactions = [...byReactor.values()].filter(row => !row.removed && row.emoji !== '')
        .sort((left, right) => left.reactedAt.getTime() - right.reactedAt.getTime());
    }
    const reactionsChangedAt = new Map<string, Date>();
    for (const row of reactionRows) {
      const target = shared ? targetByKey.get(archiveMessageKey(shared.chatId, row.targetWaMsgId)) : row.targetWaMsgId;
      const latest = target && reactionsChangedAt.get(target);
      if (target && (!latest || row.reactedAt > latest)) reactionsChangedAt.set(target, row.reactedAt);
    }
    const reactionsByTarget = new Map<string, ChatArchiveReaction[]>();
    for (const reaction of reactions) {
      const item: ChatArchiveReaction = {
        sourceMessageId: reaction.message.waMsgId,
        reactorWid: reaction.reactorWid,
        reactorIdentity: requiredAuthorIdentity(identitiesByWid, reaction.reactorWid),
        emoji: reaction.emoji,
        removed: reaction.removed,
        timestamp: reaction.reactedAt
      };
      reactionsByTarget.set(reaction.targetWaMsgId, [
        ...(reactionsByTarget.get(reaction.targetWaMsgId) ?? []),
        item
      ]);
    }
    const objectStateByTarget = new Map<string, ChatArchiveObjectStateEvent[]>();
    for (const row of objectStateRows) {
      if (!isObjectStateEventKind(row.eventKind)) {
        continue;
      }
      let payload: ChatArchiveObjectStatePayload;
      try {
        payload = parseChatArchiveObjectStatePayload(row.payloadJson);
      } catch {
        continue;
      }
      const event: ChatArchiveObjectStateEvent = {
        id: row.id,
        sourceWaMsgId: row.sourceWaMsgId,
        targetWaMsgId: row.targetWaMsgId,
        eventKind: row.eventKind,
        actorWid: row.actorWid,
        ...(row.actorWid && !anonymousPollTargets.has(row.targetWaMsgId)
          ? {
              actorIdentity: requiredAuthorIdentity(identitiesByWid, row.actorWid)
            }
          : {}),
        payload,
        occurredAt: row.occurredAt,
        receivedAt: row.receivedAt,
        receiptOrderingReviewRequired: row.receiptOrderingReviewRequired,
        removed: row.removed
      };
      objectStateByTarget.set(row.targetWaMsgId, [
        ...(objectStateByTarget.get(row.targetWaMsgId) ?? []),
        event
      ]);
    }
    return results.map((result) => {
      const storedObjectStateEvents = objectStateByTarget.get(result.waMsgId) ?? [];
      const hidePollParticipants = result.payload?.kind === 'poll' && result.payload.poll.hideParticipantName;
      const objectStateEvents = hidePollParticipants
        ? anonymizedPollObjectStateEvents(storedObjectStateEvents)
        : storedObjectStateEvents;
      const resolvedPollState = result.payload?.kind === 'poll'
        ? pollStateAt(storedObjectStateEvents, objectStateAsOf, result.payload.poll.options)
        : undefined;
      const pollState = hidePollParticipants && resolvedPollState
        ? anonymizedPollState(resolvedPollState)
        : resolvedPollState;
      const eventResponseState = result.payload?.kind === 'event'
        ? eventResponseStateAt(objectStateEvents, objectStateAsOf)
        : undefined;
      const liveLocationState = result.payload?.kind === 'location' && result.payload.location.live
        ? liveLocationStateAt(objectStateEvents, objectStateAsOf)
        : undefined;
      const objectView = buildChatArchiveObjectView({
        messageType: result.messageType,
        ...(result.payload ? { payload: result.payload } : {}),
        ...(result.media ? { media: result.media } : {}),
        ...(pollState ? { pollState } : {}),
        ...(eventResponseState ? { eventResponseState } : {}),
        ...(liveLocationState ? { liveLocationState } : {})
      });
      return {
        ...result,
        ...(result.authorWid
          ? { authorIdentity: requiredAuthorIdentity(identitiesByWid, result.authorWid) }
          : {}),
        ...(result.replyTo?.authorWid
          ? {
              replyTo: {
                ...result.replyTo,
                authorIdentity: requiredAuthorIdentity(identitiesByWid, result.replyTo.authorWid)
              }
            }
          : {}),
        mentions: result.mentions.map((mention) => ({
          ...mention,
          identity: requiredAuthorIdentity(identitiesByWid, mention.wid)
        })),
        reactions: reactionsByTarget.get(result.waMsgId) ?? [],
        ...(reactionsChangedAt.has(result.waMsgId) ? { reactionsChangedAt: reactionsChangedAt.get(result.waMsgId) } : {}),
        ...(objectStateEvents.length > 0 || result.payload?.kind === 'poll' ? { objectStateEvents } : {}),
        ...(pollState ? { pollState } : {}),
        ...(eventResponseState ? { eventResponseState } : {}),
        ...(liveLocationState ? { liveLocationState } : {}),
        ...(objectView ? { objectView } : {})
      };
    });
  }

  private async authorIdentities(authorWids: string[]): Promise<Map<string, ChatArchiveAuthorIdentity>> {
    const addresses = uniqueStrings(authorWids);
    // Rendering consumes persisted identity evidence. Discovery/alias refresh is
    // owned by capture; doing it here caused hundreds of transactions per page.
    const resolved = (await this.identityAddresses.resolvePersistedStableIdentities(addresses))
      .map(({ wid, resolution }) => ({ authorWid: wid, address: resolution }));
    const contactWids = uniqueStrings(resolved.flatMap(({ address }) =>
      this.identityAddresses.contactLookupAddresses(address)
    ));
    const contacts = this.db.whatsAppAccountContact?.findMany
      ? await this.db.whatsAppAccountContact.findMany({
          where: {
            whatsAppAccountId: this.whatsAppAccountId,
            wid: { in: contactWids },
            active: true
          },
          select: {
            wid: true,
            displayName: true
          }
        }).catch(() => [])
      : [];
    const names = new Map<string, string>();
    for (const contact of contacts) {
      const displayName = cleanDisplayName(contact.displayName);
      if (displayName) {
        names.set(contact.wid, displayName);
      }
    }
    const identitiesByWid = new Map<string, ChatArchiveAuthorIdentity>();
    const resolutionsByIdentityId = new Map<string, typeof resolved>();
    for (const entry of resolved) {
      resolutionsByIdentityId.set(entry.address.identityId, [
        ...(resolutionsByIdentityId.get(entry.address.identityId) ?? []),
        entry
      ]);
    }
    for (const entries of resolutionsByIdentityId.values()) {
      const primary = entries[0];
      if (!primary) continue;
      const displayName = entries
        .map(({ address }) => cleanDisplayName(address.displayName))
        .find(Boolean)
        ?? firstDisplayName(this.identityAddresses.contactLookupAddresses(primary.address), names);
      const identity = authorIdentityFromAddress(primary.address, displayName);
      for (const entry of entries) {
        identitiesByWid.set(entry.authorWid, identity);
      }
    }
    return identitiesByWid;
  }

  private async groupContextFromRecord(group: GroupContextRecord): Promise<ChatArchiveGroupContext> {
    const groupUnitIds = uniqueStrings(group.chatProfiles.map((link) => link.botProfileId));
    const unitIds = groupUnitIds.length > 0 ? await this.resolveEffectiveUnitIds(groupUnitIds) : [];
    const displayName = archiveChatDisplayName(group.displayName, group.chatId);
    return {
      chatId: group.chatId,
      groupId: group.id,
      ...(displayName ? { displayName } : {}),
      enrollmentStatus: group.enrollmentStatus,
      unitIds
    };
  }
}

interface GroupContextRecord {
  id: string;
  chatId: string;
  displayName: string | null;
  enrollmentStatus: EnrollmentStatus;
  communityMetadata?: {
    linkedParentChatId: string | null;
    isCommunity?: boolean | null | undefined;
  } | null | undefined;
  chatProfiles: Array<{ botProfileId: string }>;
}

interface GroupCommunityMetadataShape {
  isCommunity?: boolean | null | undefined;
}

type SearchChatIdFilter =
  | { kind: 'all' }
  | { kind: 'some'; chatIds: string[] }
  | { kind: 'none' };

type ArchiveRow = Prisma.WaMessageSearchDocumentGetPayload<{
  include: ReturnType<typeof archiveRowInclude>;
}>;

type ArchiveMessagePageRow = Prisma.WaMessageSearchDocumentGetPayload<{
  select: ReturnType<typeof archiveMessagePageRowSelect>;
}>;

type ChatArchiveMessagePageOrder = 'asc' | 'desc';
type ChatArchiveMessagePageDirection = 'forward' | 'backward';

interface DecodedChatArchiveMessagePageCursor {
  snapshotAt: Date;
  filterHash: string;
  order: ChatArchiveMessagePageOrder;
  direction: ChatArchiveMessagePageDirection;
  paginationTimestamp: Date;
  id: string;
}

interface ArchiveMediaPlan {
  id: string;
  filename?: string | undefined;
  mimeType?: string | undefined;
  sizeBytes?: number | undefined;
  sha256?: string | undefined;
  retentionClass: 'INDEFINITE' | 'METADATA_ONLY';
  expiresAt?: Date | undefined;
  storedAt?: Date | undefined;
  buffer?: Buffer | undefined;
}

function mediaPlansFromFiles(
  timestamp: Date,
  files: NonNullable<DownloadedMedia['files']>
): ArchiveMediaPlan[] | null {
  const plans: ArchiveMediaPlan[] = [];
  const seen = new Set<string>();
  const base = Date.now();
  for (const file of files) {
    if (!file.buffer || file.buffer.length === 0) {
      continue;
    }
    const filename = file.filename ? sanitizeFilename(file.filename) : undefined;
    if (filename && seen.has(filename)) {
      continue;
    }
    if (filename) {
      seen.add(filename);
    }
    const storedAt = new Date(base + plans.length);
    if (file.buffer.length > MAX_STORED_MEDIA_BYTES) {
      plans.push({
        id: randomUUID(),
        ...(filename ? { filename } : {}),
        mimeType: file.mimeType,
        sizeBytes: file.buffer.length,
        retentionClass: 'METADATA_ONLY',
        storedAt
      });
      continue;
    }
    plans.push({
      id: randomUUID(),
      ...(filename ? { filename } : {}),
      mimeType: file.mimeType,
      sizeBytes: file.buffer.length,
      sha256: createHash('sha256').update(file.buffer).digest('hex'),
      retentionClass: 'INDEFINITE',
      storedAt,
      buffer: file.buffer
    });
  }
  return plans.length > 0 ? plans : null;
}

async function rememberChat(
  tx: Prisma.TransactionClient,
  input: {
    runtimeBindingId: string;
    chatId: string;
    context: PrismaChatContext;
    timestamp: Date;
    groupId?: string | undefined;
    displayName?: string | undefined;
  }
): Promise<void> {
  const displayName = archiveChatDisplayName(input.displayName, input.chatId);
  await tx.waChat.upsert({
    where: {
      runtimeBindingId_chatId: {
        runtimeBindingId: input.runtimeBindingId,
        chatId: input.chatId
      }
    },
    create: {
      runtimeBindingId: input.runtimeBindingId,
      chatId: input.chatId,
      context: input.context,
      firstSeenAt: input.timestamp,
      lastMessageAt: input.timestamp,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(displayName ? { displayName } : {})
    },
    update: {
      context: input.context,
      lastMessageAt: input.timestamp,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(displayName ? { displayName } : {})
    }
  });
}

function archiveChatDisplayName(displayName: string | null | undefined, chatId: string): string | undefined {
  const normalized = displayName?.trim();
  if (!normalized || normalized === chatId || normalized.toLowerCase() === chatId.toLowerCase()) {
    return undefined;
  }
  return normalized;
}

function privateChatDisplayName(message: NormalizedMessage): string | undefined {
  if (message.context !== 'private' || message.fromMe) {
    return undefined;
  }
  return archiveChatDisplayName(message.senderDisplayName, message.chatId);
}

function isCommunityRootMetadata(metadata?: GroupCommunityMetadataShape | null | undefined): boolean {
  return metadata?.isCommunity === true;
}

function searchPredicate(query: string, mode: ChatArchiveSearchMode): Prisma.WaMessageSearchDocumentWhereInput {
  if (mode === 'tokens') {
    const tokens = uniqueStrings(query.split(/\s+/).filter(Boolean));
    return {
      AND: tokens.map((token) => ({
        searchText: {
          contains: token,
          mode: 'insensitive'
        }
      }))
    };
  }
  return {
    searchText: {
      contains: query,
      mode: 'insensitive'
    }
  };
}

function archiveRowInclude() {
  return {
    chat: {
      select: {
        displayName: true,
        groupId: true
      }
    },
    message: {
      select: {
        waMsgId: true,
        albumParentStanzaId: true,
        messageType: true,
        archiveDisposition: true,
        archiveViewOnce: true,
        archiveContentJson: true,
        archiveDisappearing: true,
        archiveDiagnosticType: true,
        transportProviderId: true,
        archiveObservationKind: true,
        archiveSourceEventId: true,
        archiveDetectedObjectTypes: true,
        hasMedia: true,
        payloadJson: true,
        reply: {
          select: {
            targetWaMsgId: true,
            targetAuthorWid: true,
            targetMessageType: true,
            targetBodyText: true,
            targetHasMedia: true
          }
        },
        media: {
          select: {
            id: true,
            filename: true,
            mimeType: true,
            sizeBytes: true,
            sha256: true,
            storageKey: true,
            retentionClass: true,
            expiresAt: true,
            storedAt: true,
            redactedAt: true
          },
          where: {
            redactedAt: null
          },
          orderBy: {
            storedAt: 'asc'
          }
        }
      }
    },
    mentions: {
      select: {
        mentionedWid: true,
        token: true,
        startOffset: true,
        length: true,
        ordinal: true
      },
      orderBy: {
        ordinal: 'asc'
      }
    }
  } satisfies Prisma.WaMessageSearchDocumentInclude;
}

function archiveMessagePageRowSelect() {
  return {
    id: true,
    waMessageId: true,
    chatId: true,
    authorWid: true,
    fromMe: true,
    timestamp: true,
    paginationTimestamp: true,
    messageType: true,
    bodyText: true,
    nativeContentJson: true,
    bodyLength: true,
    chat: {
      select: {
        displayName: true,
        groupId: true
      }
    },
    message: {
      select: {
        waMsgId: true,
        messageType: true,
        archiveDisposition: true,
        archiveDiagnosticType: true,
        transportProviderId: true,
        archiveObservationKind: true,
        archiveSourceEventId: true,
        archiveDetectedObjectTypes: true,
        hasMedia: true,
        media: {
          select: {
            id: true,
            filename: true,
            mimeType: true,
            sizeBytes: true,
            sha256: true,
            storageKey: true,
            retentionClass: true,
            expiresAt: true,
            storedAt: true
          },
          where: {
            redactedAt: null
          },
          orderBy: {
            storedAt: 'asc'
          }
        }
      }
    }
  } satisfies Prisma.WaMessageSearchDocumentSelect;
}

function toSearchResult(row: ArchiveRow): ChatArchiveSearchResult {
  const native=nativeContentSchema.safeParse(row.nativeContentJson);
  const parsedPayload = normalizedMessagePayloadSchema.safeParse(row.message.payloadJson);
  const payload = parsedPayload.success ? parsedPayload.data as NormalizedMessagePayload : undefined;
  const archiveContent = archiveMessageContentSchema.safeParse(row.message.archiveContentJson).data;
  const media = (row.message.media ?? []).map(toMediaSummary);
  const archiveDisposition = parseArchiveDisposition(row.message.archiveDisposition);
  const archiveDetectedObjectTypes = parseArchiveDetectedObjectTypes(row.message.archiveDetectedObjectTypes);
  return {
    searchDocumentId: row.id,
    waMessageId: row.waMessageId,
    waMsgId: row.message.waMsgId,
    chatId: row.chatId,
    chatDisplayName: row.chat.displayName,
    groupId: row.chat.groupId,
    authorWid: row.authorWid,
    fromMe: row.fromMe,
    timestamp: row.timestamp,
    ...(archiveContent ? { archiveContent } : {}),
    archiveViewOnce: row.message.archiveViewOnce ?? undefined,
    archiveDisappearing: row.message.archiveDisappearing ?? undefined,
    messageType: row.message.messageType || row.messageType,
    ...(archiveDisposition !== 'user_content' ? { archiveDisposition } : {}),
    ...(row.message.archiveDiagnosticType
      ? { archiveDiagnosticType: row.message.archiveDiagnosticType }
      : {}),
    ...(row.message.transportProviderId ? { transportProviderId: row.message.transportProviderId } : {}),
    ...(row.message.archiveObservationKind ? { archiveObservationKind: row.message.archiveObservationKind } : {}),
    ...(row.message.archiveSourceEventId ? { archiveSourceEventId: row.message.archiveSourceEventId } : {}),
    ...(archiveDetectedObjectTypes.length > 0 ? { archiveDetectedObjectTypes } : {}),
    bodyText: row.bodyText,
    ...(native.success ? {nativeContent:native.data} : {}),
    mentions: row.mentions.map((mention) => ({
      wid: mention.mentionedWid,
      token: mention.token,
      start: mention.startOffset,
      length: mention.length
    })),
    ...(row.message.reply
      ? {
          replyTo: {
            messageId: row.message.reply.targetWaMsgId,
            authorWid: row.message.reply.targetAuthorWid,
            messageType: row.message.reply.targetMessageType,
            bodyText: row.message.reply.targetBodyText,
            hasMedia: row.message.reply.targetHasMedia
          }
        }
      : {}),
    reactions: [],
    hasMedia: row.message.hasMedia,
    ...(payload ? { payload } : {}),
    ...(media.length > 0 ? { media } : {})
  };
}

function toMessagePageItem(
  row: ArchiveMessagePageRow,
  bodyPreviewCharacters: number
): ChatArchiveMessagePageItem {
  const bodyCharacters = Array.from(row.bodyText);
  const previewCharacters = bodyCharacters.slice(0, bodyPreviewCharacters);
  const bodyPreview = previewCharacters.join('');
  const media = (row.message.media ?? []).map(toMediaSummary);
  const archiveDisposition = parseArchiveDisposition(row.message.archiveDisposition);
  const archiveDetectedObjectTypes = parseArchiveDetectedObjectTypes(row.message.archiveDetectedObjectTypes);
  return {
    searchDocumentId: row.id,
    waMessageId: row.waMessageId,
    waMsgId: row.message.waMsgId,
    chatId: row.chatId,
    chatDisplayName: row.chat.displayName,
    groupId: row.chat.groupId,
    authorWid: row.authorWid,
    fromMe: row.fromMe,
    timestamp: row.timestamp,
    messageType: row.message.messageType || row.messageType,
    ...(archiveDisposition !== 'user_content' ? { archiveDisposition } : {}),
    ...(row.message.archiveDiagnosticType
      ? { archiveDiagnosticType: row.message.archiveDiagnosticType }
      : {}),
    ...(row.message.transportProviderId ? { transportProviderId: row.message.transportProviderId } : {}),
    ...(row.message.archiveObservationKind ? { archiveObservationKind: row.message.archiveObservationKind } : {}),
    ...(row.message.archiveSourceEventId ? { archiveSourceEventId: row.message.archiveSourceEventId } : {}),
    ...(archiveDetectedObjectTypes.length > 0 ? { archiveDetectedObjectTypes } : {}),
    bodyPreview,
    bodyLength: row.bodyLength,
    bodyTruncated: row.bodyLength > previewCharacters.length,
    hasMedia: row.message.hasMedia,
    ...(media.length > 0 ? { media } : {})
  };
}

function toMediaSummary(row: {
  id: string;
  filename: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  storageKey: string | null;
  retentionClass: string;
  expiresAt: Date | null;
  storedAt: Date;
}): ChatArchiveMediaSummary {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    retentionClass: row.retentionClass,
    expiresAt: row.expiresAt,
    storedAt: row.storedAt,
    hasBinary: Boolean(row.storageKey)
  };
}

function expirationPredicate(input: { includeExpired?: boolean | undefined; now?: Date | undefined }): Prisma.WaMessageSearchDocumentWhereInput {
  if (input.includeExpired) {
    return {};
  }
  return {
    OR: [
      { expiresAt: null },
      {
        expiresAt: {
          gt: input.now ?? new Date()
        }
      }
    ]
  };
}

function archiveBodyText(message: Pick<NormalizedMessage, 'body'>): string {
  return message.body;
}

function archiveMessageEditMutation(message: NormalizedMessage): {
  sourceEventId: string;
  occurredAt: Date;
} | undefined {
  const sourceEventId = message.archive?.sourceEventId?.trim();
  const mutation = message.archive?.mutation;
  if (message.isHistoryMessage || !sourceEventId || mutation?.kind !== 'edit') {
    return undefined;
  }
  const occurredAt = new Date(mutation.occurredAt);
  if (!Number.isFinite(occurredAt.getTime())) {
    return undefined;
  }
  return { sourceEventId, occurredAt };
}

interface ResolvedArchiveMetadata {
  disposition: ChatArchiveDisposition;
  diagnosticType?: string | null | undefined;
  providerId?: string | null | undefined;
  observationKind?: string | null | undefined;
  sourceEventId?: string | null | undefined;
  detectedObjectTypes: string[];
  providerDeclared: boolean;
}

function archiveMetadataForMessage(
  message: NormalizedMessage,
  bodyText: string
): ResolvedArchiveMetadata {
  const providerArchive = message.archive;
  const classification = message.reaction
    ? { disposition: 'semantic_system' as const }
    : classifyChatArchiveRow({
        messageType: message.type,
        bodyText,
        hasMedia: message.hasMedia,
        ...(message.media ? { media: message.media } : {}),
        ...(message.payload ? { payload: message.payload } : {}),
        ...(providerArchive
          ? {
              archiveDisposition: providerArchive.disposition,
              archiveDiagnosticType: providerArchive.reason
            }
          : {})
      });
  return {
    disposition: classification.disposition,
    diagnosticType: providerArchive?.reason ?? fallbackArchiveDiagnosticType(classification, message.type),
    providerId: providerArchive?.providerId ?? null,
    observationKind: providerArchive?.observationKind ?? null,
    sourceEventId: providerArchive?.sourceEventId ?? null,
    detectedObjectTypes: normalizeArchiveDetectedObjectTypes(providerArchive?.detectedObjectTypes),
    providerDeclared: providerArchive !== undefined
  };
}

function mergeArchiveMetadata(input: {
  incoming: ResolvedArchiveMetadata;
  existing?: Omit<ResolvedArchiveMetadata, 'providerDeclared'> & { hasVisibleProjection: boolean } | undefined;
  merged: ChatArchiveRowDisposition;
}): ResolvedArchiveMetadata {
  if (
    input.existing?.hasVisibleProjection
    && isVisibleArchiveDisposition(input.existing.disposition)
    && !isVisibleArchiveDisposition(input.incoming.disposition)
    && isVisibleArchiveDisposition(input.merged.disposition)
  ) {
    return {
      disposition: input.existing.disposition,
      diagnosticType: input.existing.diagnosticType,
      providerId: input.existing.providerId,
      observationKind: input.existing.observationKind,
      sourceEventId: input.existing.sourceEventId,
      detectedObjectTypes: input.existing.detectedObjectTypes,
      providerDeclared: false
    };
  }
  if (!input.incoming.providerDeclared && input.merged.disposition !== input.incoming.disposition) {
    return {
      ...input.incoming,
      disposition: input.merged.disposition,
      diagnosticType: fallbackArchiveDiagnosticType(input.merged)
    };
  }
  return input.incoming;
}

function fallbackArchiveDiagnosticType(
  classification: ChatArchiveRowDisposition,
  messageType?: string
): string | null {
  if (!classification.reason) {
    return null;
  }
  const normalizedType = messageType?.trim().toLocaleLowerCase();
  if (
    normalizedType
    && ['technical_message_type', 'missing_media', 'incomplete_structured_object'].includes(classification.reason)
  ) {
    return `${classification.reason}:${normalizedType}`;
  }
  return classification.reason;
}

function isVisibleArchiveDisposition(disposition: ChatArchiveDisposition): boolean {
  return disposition === 'user_content' || disposition === 'semantic_system';
}

function parseArchiveDisposition(value: unknown): ChatArchiveDisposition {
  switch (value) {
    case 'semantic_system':
    case 'technical_hidden':
    case 'unsupported_diagnostic':
      return value;
    default:
      return 'user_content';
  }
}

function normalizeArchiveDetectedObjectTypes(value: readonly string[] | undefined): string[] {
  return uniqueStrings((value ?? [])
    .map((entry) => entry.trim())
    .filter(Boolean))
    .slice(0, 32);
}

function parseArchiveDetectedObjectTypes(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return normalizeArchiveDetectedObjectTypes(value.filter((entry): entry is string => typeof entry === 'string'));
}

function archiveDetectedObjectTypesJson(
  value: readonly string[]
): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return value.length > 0 ? [...value] : Prisma.DbNull;
}

function archiveSearchText(message: Pick<NormalizedMessage, 'body' | 'payload'>, bodyText: string): string {
  const payload = message.payload;
  if (!payload) {
    return bodyText;
  }
  switch (payload.kind) {
    case 'poll':
      return joinSearchText([bodyText, payload.poll.question, ...payload.poll.options.map((option) => option.name)]);
    case 'event':
      return joinSearchText([
        bodyText,
        payload.event.title,
        payload.event.description,
        payload.event.startsAt,
        payload.event.endsAt,
        ...locationSearchParts(payload.event.location)
      ]);
    case 'location':
      return joinSearchText([bodyText, ...locationSearchParts(payload.location)]);
    case 'contacts':
      return joinSearchText([
        bodyText,
        ...payload.contacts.flatMap((contact) => [contact.displayName, ...contact.phones])
      ]);
    case 'interactive_response':
      return joinSearchText([
        bodyText,
        payload.response.selectedLabel,
        payload.response.selectedId
      ]);
    case 'sticker_pack':
      return joinSearchText([
        bodyText,
        payload.stickerPack.name,
        payload.stickerPack.publisher,
        payload.stickerPack.description,
        payload.stickerPack.caption
      ]);
    case 'video_note':
      return joinSearchText([bodyText, 'video note']);
    case 'prompt':
      return joinSearchText([
        bodyText,
        payload.prompt.title,
        payload.prompt.text,
        payload.prompt.footer,
        payload.prompt.actionLabel,
        ...promptOptionLabels(payload.prompt.options)
      ]);
    case 'group_invite':
      return joinSearchText([bodyText, payload.groupInvite.groupName, payload.groupInvite.caption]);
    case 'call_log':
      return joinSearchText([bodyText, payload.callLog.callType, payload.callLog.outcome]);
    case 'scheduled_call':
      return joinSearchText([bodyText, payload.scheduledCall.title, payload.scheduledCall.scheduledAt]);
    case 'product':
      return joinSearchText([bodyText, payload.product.title, payload.product.description, payload.product.price]);
    case 'order':
      return joinSearchText([bodyText, payload.order.title, payload.order.message, payload.order.status, payload.order.price]);
  }
}

function locationSearchParts(location: {
  latitude?: number | undefined;
  longitude?: number | undefined;
  name?: string | undefined;
  address?: string | undefined;
  description?: string | undefined;
} | undefined): Array<string | number | undefined> {
  if (!location) {
    return [];
  }
  return [
    location.name,
    location.address,
    location.description,
    location.latitude,
    location.longitude
  ];
}

function joinSearchText(parts: Array<string | number | undefined>): string {
  return [...new Set(parts
    .map((part) => part === undefined ? '' : String(part).trim())
    .filter(Boolean))].join('\n');
}

function richerSearchText(existing: string, incoming: string): string {
  const left = existing.trim();
  const right = incoming.trim();
  if (!left) return right;
  if (!right || left.includes(right)) return left;
  if (right.includes(left)) return right;
  return `${left}\n${right}`;
}

function stateAsOf(until: Date | undefined, now: Date | undefined): Date {
  if (until) {
    return new Date(until.getTime() - 1);
  }
  return now ?? new Date();
}

function objectStateCandidateTime(candidate: Pick<ChatArchiveObjectStateCandidate, 'occurredAt'>): number {
  const timestamp = candidate.occurredAt instanceof Date ? candidate.occurredAt.getTime() : Number.NaN;
  return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
}

function compareObjectStateCandidates(
  left: ChatArchiveObjectStateCandidate,
  right: ChatArchiveObjectStateCandidate
): number {
  return comparePollVoteRevisions({
    interactedAt: left.occurredAt,
    receivedAt: left.receivedAt,
    sourceWaMsgId: left.sourceWaMsgId
  }, {
    interactedAt: right.occurredAt,
    receivedAt: right.receivedAt,
    sourceWaMsgId: right.sourceWaMsgId
  });
}

function normalizePollVoteSelections(vote: PollVoteUpdate): Array<{
  id?: string | undefined;
  name?: string | undefined;
  ordinal?: number | undefined;
}> {
  const maximum = Math.max(
    vote.selectedOptions.length,
    vote.selectedOptionIds.length,
    vote.selectedOptionNames.length,
    vote.selectedOptionNumbers.length
  );
  const selections = Array.from({ length: maximum }, (_, index) => {
    const source = vote.selectedOptions[index];
    const id = source?.id?.trim() || vote.selectedOptionIds[index]?.trim();
    const name = source?.name?.trim() || vote.selectedOptionNames[index]?.trim();
    const ordinal = source?.number ?? vote.selectedOptionNumbers[index];
    return {
      ...(id ? { id } : {}),
      ...(name ? { name } : {}),
      ...(ordinal !== undefined && Number.isInteger(ordinal) && ordinal >= 0 ? { ordinal } : {})
    };
  }).filter((selection) => selection.id || selection.name || selection.ordinal !== undefined);
  const uniqueSelections = new Map<string, typeof selections[number]>();
  for (const selection of selections) {
    uniqueSelections.set(
      selection.id ? `id:${selection.id}` : selection.ordinal !== undefined ? `ordinal:${selection.ordinal}` : `name:${selection.name}`,
      selection
    );
  }
  return [...uniqueSelections.values()];
}

function objectStateKindMatchesPayload(
  eventKind: ChatArchiveObjectStateEventKind,
  payload: ChatArchiveObjectStatePayload
): boolean {
  return (eventKind === 'POLL_VOTE' && payload.kind === 'poll_vote')
    || (eventKind === 'EVENT_RESPONSE' && payload.kind === 'event_response')
    || (eventKind === 'LIVE_LOCATION' && payload.kind === 'live_location')
    || (eventKind === 'MESSAGE_EDIT' && payload.kind === 'message_edit');
}

function archiveTargetSupportsStateKind(
  target: { messageType?: string | null | undefined; payloadJson?: unknown },
  eventKind: ChatArchiveObjectStateEventKind
): boolean {
  const parsed = normalizedMessagePayloadSchema.safeParse(target.payloadJson);
  if (parsed.success) {
    return (eventKind === 'POLL_VOTE' && parsed.data.kind === 'poll')
      || (eventKind === 'EVENT_RESPONSE' && parsed.data.kind === 'event')
      || (
        eventKind === 'LIVE_LOCATION'
        && parsed.data.kind === 'location'
        && parsed.data.location.live
      )
      || eventKind === 'MESSAGE_EDIT';
  }
  const messageType = target.messageType?.trim().toLowerCase();
  if (!messageType) {
    return true;
  }
  return (eventKind === 'POLL_VOTE' && messageType.includes('poll'))
    || (eventKind === 'EVENT_RESPONSE' && messageType.includes('event'))
    || (eventKind === 'LIVE_LOCATION' && messageType.includes('location'))
    || eventKind === 'MESSAGE_EDIT';
}

function isObjectStateEventKind(value: string): value is ChatArchiveObjectStateEventKind {
  return value === 'POLL_VOTE' || value === 'EVENT_RESPONSE' || value === 'LIVE_LOCATION'
    || value === 'MESSAGE_EDIT';
}

function safeParseChatArchiveObjectStatePayload(
  value: unknown
): ChatArchiveObjectStatePayload | undefined {
  try {
    return parseChatArchiveObjectStatePayload(value);
  } catch {
    return undefined;
  }
}

function normalizedPayloadCompleteness(value: unknown): number {
  if (value === null || value === undefined) {
    return 0;
  }
  if (typeof value === 'string') {
    return value.trim().length > 0 ? 2 + value.trim().length : 0;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return 2;
  }
  if (Array.isArray(value)) {
    return value.reduce((score, item) => score + normalizedPayloadCompleteness(item), value.length);
  }
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>)
      .reduce<number>((score, item) => score + 1 + normalizedPayloadCompleteness(item), 0);
  }
  return 0;
}

const LOW_INFORMATION_ARCHIVE_MESSAGE_TYPES = new Set([
  'chat',
  'conversation',
  'extended_text',
  'extendedtextmessage',
  'media',
  'protocol',
  'sticker',
  'text',
  'unknown'
]);

function archiveIdentityAvatarRefs(
  messages: ChatArchiveSearchResult[]
): Array<{ identityId: string; wids: string[] }> {
  const identities = messages.flatMap((message) => [
    message.authorIdentity,
    message.replyTo?.authorIdentity,
    ...message.mentions.map((mention) => mention.identity),
    ...message.reactions.map((reaction) => reaction.reactorIdentity),
    ...(message.objectStateEvents ?? []).map((event) => event.actorIdentity)
  ]).filter((identity): identity is ChatArchiveAuthorIdentity => Boolean(identity));
  const refsByIdentityId = new Map<string, { identityId: string; wids: string[] }>();
  for (const identity of identities) {
    const wids = avatarAddresses([...(refsByIdentityId.get(identity.identityId)?.wids ?? []),
      identity.referenceWid ?? '', identity.canonicalWid ?? '', ...identity.wids, ...identity.lids]);
    if (wids.length) refsByIdentityId.set(identity.identityId, { identityId: identity.identityId, wids });
  }
  return [...refsByIdentityId.values()];
}

function earlierDate(existing: Date | null | undefined, incoming: Date): Date {
  return existing && existing.getTime() <= incoming.getTime() ? existing : incoming;
}

function selectArchiveMessageType(input: {
  existingType?: string | null | undefined;
  incomingType: string;
  existingBodyText: string;
  incomingBodyText: string;
  existingHasMedia: boolean;
  incomingHasMedia: boolean;
  incomingReaction: boolean;
}): string {
  if (!input.existingType) {
    return input.incomingType;
  }
  if (input.incomingBodyText) {
    return input.incomingType;
  }
  if (input.existingBodyText) {
    return input.existingType;
  }
  if (input.incomingReaction || (input.incomingHasMedia && !input.existingHasMedia)) {
    return input.incomingType;
  }
  return archiveMessageTypeRank(input.incomingType) > archiveMessageTypeRank(input.existingType)
    ? input.incomingType
    : input.existingType;
}

function archiveMessageTypeRank(type: string): number {
  const normalized = type.trim().toLowerCase();
  if (LOW_INFORMATION_ARCHIVE_MESSAGE_TYPES.has(normalized)) {
    return 0;
  }
  if (normalized === 'protocol' || normalized === 'e2e_notification') {
    return 1;
  }
  if (normalized === 'reaction') {
    return 3;
  }
  return 2;
}

function selectArchivePayloadJson(
  existing: unknown,
  incoming: NormalizedMessagePayload | undefined
): Prisma.InputJsonValue | typeof Prisma.DbNull {
  const parsedExisting = normalizedMessagePayloadSchema.safeParse(existing);
  const parsedIncoming = normalizedMessagePayloadSchema.safeParse(incoming);
  if (parsedExisting.success && parsedIncoming.success) {
    return mergeNormalizedMessagePayload(parsedExisting.data, parsedIncoming.data) as Prisma.InputJsonValue;
  }
  if (parsedIncoming.success) {
    return parsedIncoming.data as Prisma.InputJsonValue;
  }
  if (parsedExisting.success) {
    return parsedExisting.data as Prisma.InputJsonValue;
  }
  return Prisma.DbNull;
}

export function mergeNormalizedMessagePayload(
  existing: NormalizedMessagePayload,
  incoming: NormalizedMessagePayload
): NormalizedMessagePayload {
  if (existing.kind !== incoming.kind) {
    return normalizedPayloadCompleteness(incoming) > normalizedPayloadCompleteness(existing)
      ? incoming
      : existing;
  }
  switch (existing.kind) {
    case 'poll': {
      const next = incoming as Extract<NormalizedMessagePayload, { kind: 'poll' }>;
      const incomingReplacesLegacyOptions = existing.poll.options.some((option) => option.id.startsWith('legacy:'))
        && next.poll.options.some((option) => !option.id.startsWith('legacy:'));
      const incomingIsRicher = incomingReplacesLegacyOptions
        || normalizedPayloadCompleteness(next.poll) > normalizedPayloadCompleteness(existing.poll);
      const preferred = incomingIsRicher ? next.poll : existing.poll;
      const fallback = incomingIsRicher ? existing.poll : next.poll;
      return {
        version: 1,
        kind: 'poll',
        poll: {
          question: richerArchiveString(existing.poll.question, next.poll.question),
          options: mergeCanonicalPollOptions(existing.poll.options, next.poll.options),
          selectableOptionsCount: preferred.selectableOptionsCount,
          ...(preferred.endsAt || fallback.endsAt ? { endsAt: preferred.endsAt ?? fallback.endsAt } : {}),
          ...(preferred.pollType || fallback.pollType ? { pollType: preferred.pollType ?? fallback.pollType } : {}),
          allowAddOption: existing.poll.allowAddOption || next.poll.allowAddOption,
          hideParticipantName: existing.poll.hideParticipantName || next.poll.hideParticipantName
        }
      };
    }
    case 'event': {
      const next = incoming as Extract<NormalizedMessagePayload, { kind: 'event' }>;
      const incomingIsRicher = normalizedPayloadCompleteness(next.event) > normalizedPayloadCompleteness(existing.event);
      const preferred = incomingIsRicher ? next.event : existing.event;
      const fallback = incomingIsRicher ? existing.event : next.event;
      return {
        version: 1,
        kind: 'event',
        event: {
          title: richerArchiveString(existing.event.title, next.event.title),
          ...(existing.event.description || next.event.description
            ? { description: richerArchiveString(existing.event.description ?? '', next.event.description ?? '') }
            : {}),
          ...(preferred.startsAt || fallback.startsAt ? { startsAt: preferred.startsAt ?? fallback.startsAt } : {}),
          ...(preferred.endsAt || fallback.endsAt ? { endsAt: preferred.endsAt ?? fallback.endsAt } : {}),
          ...(existing.event.location || next.event.location
            ? { location: mergeArchiveLocation(existing.event.location, next.event.location) }
            : {}),
          ...(preferred.joinLink || fallback.joinLink ? { joinLink: preferred.joinLink ?? fallback.joinLink } : {}),
          cancelled: existing.event.cancelled || next.event.cancelled,
          extraGuestsAllowed: existing.event.extraGuestsAllowed || next.event.extraGuestsAllowed,
          ...(preferred.reminderOffsetSeconds !== undefined || fallback.reminderOffsetSeconds !== undefined
            ? { reminderOffsetSeconds: preferred.reminderOffsetSeconds ?? fallback.reminderOffsetSeconds }
            : {})
        }
      };
    }
    case 'location': {
      const next = incoming as Extract<NormalizedMessagePayload, { kind: 'location' }>;
      return {
        version: 1,
        kind: 'location',
        location: {
          ...mergeArchiveLocation(existing.location, next.location),
          live: existing.location.live || next.location.live,
          ...(existing.location.sequenceNumber !== undefined || next.location.sequenceNumber !== undefined
            ? { sequenceNumber: Math.max(existing.location.sequenceNumber ?? -1, next.location.sequenceNumber ?? -1) }
            : {})
        }
      };
    }
    case 'contacts': {
      const next = incoming as Extract<NormalizedMessagePayload, { kind: 'contacts' }>;
      return {
        version: 1,
        kind: 'contacts',
        contacts: mergeCanonicalContacts(existing.contacts, next.contacts)
      };
    }
    case 'interactive_response': {
      const next = incoming as Extract<NormalizedMessagePayload, { kind: 'interactive_response' }>;
      const incomingIsRicher = normalizedPayloadCompleteness(next.response) > normalizedPayloadCompleteness(existing.response);
      const preferred = incomingIsRicher ? next.response : existing.response;
      const fallback = incomingIsRicher ? existing.response : next.response;
      return {
        version: 1,
        kind: 'interactive_response',
        response: {
          controlType: preferred.controlType,
          ...(preferred.selectedId || fallback.selectedId
            ? { selectedId: preferred.selectedId ?? fallback.selectedId }
            : {}),
          ...(existing.response.selectedLabel || next.response.selectedLabel
            ? { selectedLabel: richerArchiveString(existing.response.selectedLabel ?? '', next.response.selectedLabel ?? '') }
            : {}),
          ...(preferred.selectedIndex !== undefined || fallback.selectedIndex !== undefined
            ? { selectedIndex: preferred.selectedIndex ?? fallback.selectedIndex }
            : {})
        }
      };
    }
    default:
      return normalizedPayloadCompleteness(incoming) >= normalizedPayloadCompleteness(existing)
        ? incoming
        : existing;
  }
}

function mergeCanonicalPollOptions(
  existing: Extract<NormalizedMessagePayload, { kind: 'poll' }>['poll']['options'],
  incoming: Extract<NormalizedMessagePayload, { kind: 'poll' }>['poll']['options']
): Extract<NormalizedMessagePayload, { kind: 'poll' }>['poll']['options'] {
  const merged = [...existing];
  for (const option of incoming) {
    const index = merged.findIndex((candidate) =>
      candidate.id === option.id
      || candidate.ordinal === option.ordinal
      || candidate.name.trim().toLocaleLowerCase() === option.name.trim().toLocaleLowerCase()
    );
    if (index < 0) {
      merged.push(option);
    } else {
      const current = merged[index]!;
      merged[index] = {
        id: current.id.startsWith('legacy:') && !option.id.startsWith('legacy:')
          ? option.id
          : current.id || option.id,
        name: richerArchiveString(current.name, option.name),
        ordinal: current.ordinal || option.ordinal
      };
    }
  }
  return merged.sort((left, right) => left.ordinal - right.ordinal);
}

function mergeCanonicalContacts(
  existing: Extract<NormalizedMessagePayload, { kind: 'contacts' }>['contacts'],
  incoming: Extract<NormalizedMessagePayload, { kind: 'contacts' }>['contacts']
): Extract<NormalizedMessagePayload, { kind: 'contacts' }>['contacts'] {
  const merged = [...existing];
  for (const contact of incoming) {
    const index = merged.findIndex((candidate) =>
      candidate.phones.some((phone) => contact.phones.includes(phone))
      || Boolean(
        candidate.vcard?.trim()
        && contact.vcard?.trim()
        && candidate.vcard.trim() === contact.vcard.trim()
      )
    );
    if (index < 0) {
      merged.push(contact);
      continue;
    }
    const current = merged[index]!;
    merged[index] = {
      ...(current.displayName || contact.displayName
        ? { displayName: richerArchiveString(current.displayName ?? '', contact.displayName ?? '') }
        : {}),
      phones: uniqueStrings([...current.phones, ...contact.phones]),
      ...(current.vcard || contact.vcard
        ? { vcard: richerArchiveString(current.vcard ?? '', contact.vcard ?? '') }
        : {}),
      selfContact: current.selfContact || contact.selfContact
    };
  }
  return merged;
}

function mergeArchiveLocation(
  existing: NormalizedLocation | undefined,
  incoming: NormalizedLocation | undefined
): NormalizedLocation {
  const left = existing ?? {};
  const right = incoming ?? {};
  const incomingIsRicher = normalizedPayloadCompleteness(right) > normalizedPayloadCompleteness(left);
  const preferred = incomingIsRicher ? right : left;
  const fallback = incomingIsRicher ? left : right;
  return {
    ...fallback,
    ...preferred,
    ...(left.name || right.name ? { name: richerArchiveString(left.name ?? '', right.name ?? '') } : {}),
    ...(left.address || right.address ? { address: richerArchiveString(left.address ?? '', right.address ?? '') } : {}),
    ...(left.description || right.description
      ? { description: richerArchiveString(left.description ?? '', right.description ?? '') }
      : {})
  };
}

function richerArchiveString(existing: string, incoming: string): string {
  const left = existing.trim();
  const right = incoming.trim();
  if (!left) return right;
  if (!right) return left;
  return right.length > left.length ? right : left;
}

async function runSerializableArchiveTransaction<T>(
  db: PrismaClient,
  operation: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await db.$transaction(operation, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable
      });
    } catch (error) {
      if (!isArchiveTransactionConflict(error) || attempt === maxAttempts) {
        throw error;
      }
    }
  }
  throw new Error('Chat archive transaction retry exhausted.');
}

function isArchiveTransactionConflict(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034';
}

function normalizedArchiveMentions(mentions: readonly NormalizedMessageMention[]): NormalizedMessageMention[] {
  const normalized: NormalizedMessageMention[] = [];
  const seen = new Set<string>();
  for (const mention of mentions) {
    const wid = mention.wid.trim();
    const token = mention.token.trim();
    const occurrenceKey = `${wid}\u0000${token}\u0000${mention.start ?? ''}\u0000${mention.length ?? ''}`;
    if (!wid || !token || seen.has(occurrenceKey)) {
      continue;
    }
    seen.add(occurrenceKey);
    normalized.push({
      wid,
      token,
      ...(mention.start !== undefined ? { start: mention.start } : {}),
      ...(mention.length !== undefined ? { length: mention.length } : {})
    });
  }
  return normalized;
}

function metadataOnlyMediaPlan(metadata: NonNullable<NormalizedMessage['media']>): ArchiveMediaPlan {
  return {
    id: randomUUID(),
    ...(metadata.filename ? { filename: sanitizeFilename(metadata.filename) } : {}),
    ...(metadata.mimeType ? { mimeType: metadata.mimeType } : {}),
    ...(metadata.sizeBytes !== undefined ? { sizeBytes: metadata.sizeBytes } : {}),
    retentionClass: 'METADATA_ONLY'
  };
}

function sanitizeFilename(value: string): string {
  return value.trim().replace(/[/\\\0]+/g, '_').replace(/^\.+/, '') || 'media.bin';
}

export function chatArchiveMessageTypeLabel(type: string): string {
  switch (type) {
    case 'ptt': return 'voice';
    case 'vcard': return 'contact';
    case 'multi_vcard': return 'contacts';
    case 'groups_v4_invite': return 'group invite';
    case 'poll_creation': return 'poll';
    case 'scheduled_event_creation': return 'event';
    case 'call_log': return 'call log';
    case 'group_notification': return 'group update';
    case 'buttons_response': return 'button response';
    case 'list_response': return 'list response';
    case 'template_button_reply': return 'template button response';
    default: return type.replace(/_/g, ' ');
  }
}

function normalizeBodyText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function cleanDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.replace(/"/g, "'") : undefined;
}

function firstDisplayName(wids: string[], names: Map<string, string>): string | undefined {
  for (const wid of wids) {
    const displayName = names.get(wid);
    if (displayName) {
      return displayName;
    }
  }
  return undefined;
}

function authorIdentityFromAddress(
  address: StableIdentityAddressResolution,
  displayName?: string | undefined
): ChatArchiveAuthorIdentity {
  return {
    identityId: address.identityId,
    ...(displayName ? { displayName } : {}),
    canonicalWid: address.canonicalWid,
    referenceWid: address.addressBookWid,
    ...(address.phoneNumber ? { phoneNumber: address.phoneNumber } : {}),
    wids: address.phoneWids,
    lids: address.lidWids,
    aliases: address.aliases
  };
}

function requiredAuthorIdentity(
  identitiesByWid: Map<string, ChatArchiveAuthorIdentity>,
  wid: string
): ChatArchiveAuthorIdentity {
  const identity = identitiesByWid.get(wid);
  if (!identity) {
    throw new Error(`Authoritative identity address was not resolved for archived author ${wid}.`);
  }
  return identity;
}

export function formatChatArchiveAuthor(message: Pick<ChatArchiveSearchResult, 'authorWid' | 'fromMe' | 'authorIdentity'>): string {
  const identity = message.authorIdentity;
  const displayName = cleanDisplayName(identity?.displayName);
  if (displayName) {
    return displayName;
  }
  if (identity?.phoneNumber) {
    return `+${identity.phoneNumber}`;
  }
  if (message.fromMe) {
    return 'You';
  }
  return 'Unknown participant';
}

function anonymizedPollObjectStateEvents(
  events: readonly ChatArchiveObjectStateEvent[]
): ChatArchiveObjectStateEvent[] {
  return events.map((event) => {
    const publicEventId = `anonymous:${hashBody(`${event.id}\0${event.sourceWaMsgId}`)}`;
    return {
      id: publicEventId,
      sourceWaMsgId: publicEventId,
      targetWaMsgId: event.targetWaMsgId,
      eventKind: event.eventKind,
      actorWid: null,
      payload: event.payload,
      occurredAt: event.occurredAt,
      receivedAt: event.receivedAt,
      receiptOrderingReviewRequired: event.receiptOrderingReviewRequired,
      removed: event.removed
    };
  });
}

function anonymizedPollState(state: ChatArchivePollState): ChatArchivePollState {
  return {
    ...state,
    votes: [],
    options: state.options.map((option) => ({
      ...option,
      voterWids: []
    }))
  };
}

function toPrismaChatContext(context: ChatContext): PrismaChatContext {
  return context === 'group' ? PrismaChatContext.GROUP : PrismaChatContext.PRIVATE;
}

function clampLimit(limit: number | undefined): number {
  return clampPositiveInt(limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
}

function normalizeMessagePageLimit(pageSize: number | undefined): number {
  return clampPositiveInt(pageSize, DEFAULT_MESSAGE_PAGE_LIMIT, MAX_MESSAGE_PAGE_LIMIT);
}

function normalizeMessagePageBodyPreviewCharacters(value: number | undefined): number {
  return Number.isInteger(value) && value !== undefined && value >= 0
    ? Math.min(value, MAX_MESSAGE_PAGE_BODY_PREVIEW_CHARACTERS)
    : DEFAULT_MESSAGE_PAGE_BODY_PREVIEW_CHARACTERS;
}

function normalizeMessagePageMaxResponseBytes(value: number | undefined): number {
  return Number.isInteger(value) && value !== undefined && value > 0
    ? Math.max(MIN_MESSAGE_PAGE_MAX_RESPONSE_BYTES, Math.min(value, MAX_MESSAGE_PAGE_MAX_RESPONSE_BYTES))
    : DEFAULT_MESSAGE_PAGE_MAX_RESPONSE_BYTES;
}

function reversePageOrder(order: ChatArchiveMessagePageOrder): ChatArchiveMessagePageOrder {
  return order === 'asc' ? 'desc' : 'asc';
}

function messagePageSeekPredicate(
  cursor: DecodedChatArchiveMessagePageCursor,
  order: ChatArchiveMessagePageOrder
): Prisma.WaMessageSearchDocumentWhereInput {
  const forward = cursor.direction === 'forward';
  const greaterThan = (order === 'asc') === forward;
  return greaterThan
    ? {
        OR: [
          { paginationTimestamp: { gt: cursor.paginationTimestamp } },
          { paginationTimestamp: cursor.paginationTimestamp, id: { gt: cursor.id } }
        ]
      }
    : {
        OR: [
          { paginationTimestamp: { lt: cursor.paginationTimestamp } },
          { paginationTimestamp: cursor.paginationTimestamp, id: { lt: cursor.id } }
        ]
      };
}

function messagePageFilterHash(
  runtimeBindingId: string,
  input: ChatArchiveMessagePageInput,
  order: ChatArchiveMessagePageOrder
): string {
  const query = normalizeBodyText(input.query ?? '');
  const chatIds = uniqueStrings([
    ...(input.chatId ? [input.chatId] : []),
    ...(input.chatIds ?? [])
  ]).sort();
  return createHash('sha256').update(JSON.stringify({
    version: 2,
    runtimeBindingId,
    chatIds,
    query,
    mode: query ? input.mode ?? 'literal' : null,
    authorWid: input.authorWid?.trim() || null,
    mentionedWid: input.mentionedWid?.trim() || null,
    fromMe: input.fromMe ?? null,
    ...(input.userContentOnly ? { userContentOnly: true } : {}),
    hasText: input.hasText === true,
    ...(input.mediaOnly ? { mediaOnly: true } : {}),
    excludeCommandLike: input.excludeCommandLike === true,
    since: input.since ? validPageDate(input.since, 'since').toISOString() : null,
    until: input.until ? validPageDate(input.until, 'until').toISOString() : null,
    ...(input.includeLiveArrivals ? { includeLiveArrivals: true } : {}),
    includeExpired: input.includeExpired === true,
    includeCommunityRootGroups: input.includeCommunityRootGroups === true,
    order
  })).digest('hex');
}

function encodeMessagePageCursor(
  row: Pick<ArchiveMessagePageRow, 'id' | 'paginationTimestamp'>,
  snapshotAt: Date,
  filterHash: string,
  order: ChatArchiveMessagePageOrder,
  direction: ChatArchiveMessagePageDirection
): string {
  const core = {
    v: 2,
    s: snapshotAt.toISOString(),
    f: filterHash,
    o: order,
    d: direction,
    t: row.paginationTimestamp.toISOString(),
    i: row.id
  } as const;
  const payload = {
    ...core,
    c: messagePageCursorChecksum(core)
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeMessagePageCursor(value: string): DecodedChatArchiveMessagePageCursor {
  try {
    if (!value || value.length > 2_048 || !/^[A-Za-z0-9_-]+$/.test(value)) {
      throw new Error('invalid encoding');
    }
    const decoded = Buffer.from(value, 'base64url');
    if (decoded.toString('base64url') !== value) {
      throw new Error('non-canonical encoding');
    }
    const parsed = JSON.parse(decoded.toString('utf8')) as unknown;
    if (!isMessagePageCursorRecord(parsed)) {
      throw new Error('invalid payload');
    }
    const keys = Object.keys(parsed).sort();
    if (keys.join(',') !== 'c,d,f,i,o,s,t,v') {
      throw new Error('unexpected payload fields');
    }
    if (
      parsed.v !== 2
      || typeof parsed.f !== 'string'
      || !/^[a-f0-9]{64}$/.test(parsed.f)
      || (parsed.o !== 'asc' && parsed.o !== 'desc')
      || (parsed.d !== 'forward' && parsed.d !== 'backward')
      || typeof parsed.i !== 'string'
      || !parsed.i.trim()
      || parsed.i !== parsed.i.trim()
      || parsed.i.length > 256
      || typeof parsed.c !== 'string'
    ) {
      throw new Error('invalid payload values');
    }
    const snapshotAt = parseCanonicalPageDate(parsed.s, 'snapshot');
    const paginationTimestamp = parseCanonicalPageDate(parsed.t, 'position');
    const core = {
      v: 2,
      s: snapshotAt.toISOString(),
      f: parsed.f,
      o: parsed.o,
      d: parsed.d,
      t: paginationTimestamp.toISOString(),
      i: parsed.i
    } as const;
    if (parsed.c !== messagePageCursorChecksum(core)) {
      throw new Error('checksum mismatch');
    }
    return {
      snapshotAt,
      filterHash: parsed.f,
      order: parsed.o,
      direction: parsed.d,
      paginationTimestamp,
      id: parsed.i
    };
  } catch (error) {
    if (error instanceof ChatArchiveMessagePageCursorError) {
      throw error;
    }
    throw new ChatArchiveMessagePageCursorError();
  }
}

function messagePageCursorChecksum(input: {
  v: 2;
  s: string;
  f: string;
  o: ChatArchiveMessagePageOrder;
  d: ChatArchiveMessagePageDirection;
  t: string;
  i: string;
}): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('base64url').slice(0, 24);
}

function isMessagePageCursorRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseCanonicalPageDate(value: unknown, label: string): Date {
  if (typeof value !== 'string') {
    throw new ChatArchiveMessagePageCursorError(`Invalid chat archive cursor ${label}.`);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString() !== value) {
    throw new ChatArchiveMessagePageCursorError(`Invalid chat archive cursor ${label}.`);
  }
  return parsed;
}

function validPageDate(value: Date, label: string): Date {
  if (!(value instanceof Date) || Number.isNaN(value.valueOf())) {
    throw new RangeError(`Chat archive message page ${label} must be a valid date.`);
  }
  return value;
}

function boundMessagePageItems(
  items: ChatArchiveMessagePageItem[],
  maxResponseBytes: number
): ChatArchiveMessagePageItem[] {
  const bounded: ChatArchiveMessagePageItem[] = [];
  let estimatedBytes = MESSAGE_PAGE_RESPONSE_ENVELOPE_BYTES;
  for (const original of items) {
    let item = original;
    let itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
    if (bounded.length === 0 && estimatedBytes + itemBytes > maxResponseBytes && item.bodyPreview) {
      item = {
        ...item,
        bodyPreview: '',
        bodyTruncated: item.bodyLength > 0
      };
      itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
    }
    if (bounded.length > 0 && estimatedBytes + itemBytes > maxResponseBytes) {
      break;
    }
    bounded.push(item);
    estimatedBytes += itemBytes;
  }
  return bounded;
}

function emptyMessagePage(snapshotAt: Date, pageSize: number): ChatArchiveMessagePage {
  return {
    items: [],
    pageInfo: {
      pageSize,
      returnedCount: 0,
      asOf: snapshotAt,
      hasNextPage: false,
      nextCursor: null,
      hasPreviousPage: false,
      previousCursor: null,
      byteLimitReached: false
    }
  };
}

/** View-once and disappearing, once reported. A later observation can add either, never clear one. */
function archivePrivacyFields(
  privacy: NormalizedMessage['privacy'],
  existing: { archiveViewOnce: boolean | null; archiveDisappearing: boolean | null } | null | undefined
): { archiveViewOnce?: boolean; archiveDisappearing?: boolean } {
  if (!privacy) return {};
  return {
    archiveViewOnce: existing?.archiveViewOnce === true || privacy.viewOnce,
    ...(typeof privacy.disappearing === 'boolean'
      ? { archiveDisappearing: existing?.archiveDisappearing === true || privacy.disappearing } : {})
  };
}

/** The stanza ID of a serialized message ID (`fromMe_chat_stanza_participant`), or the value itself. */
function archivedStanzaId(waMsgId: string, chatId: string): string {
  const prefix = /^(true|false)_/.exec(waMsgId)?.[0];
  if (!prefix || !waMsgId.startsWith(prefix + chatId + '_')) return waMsgId;
  return waMsgId.slice(prefix.length + chatId.length + 1).split('_')[0] || waMsgId;
}

function clampMessageListLimit(limit: number | undefined): number {
  return clampPositiveInt(limit, MAX_MESSAGE_LIST_LIMIT, MAX_MESSAGE_LIST_LIMIT);
}

function normalizeReplayLimit(limit: number | undefined): number {
  return clampPositiveInt(limit, DEFAULT_REPLAY_LIMIT, MAX_REPLAY_LIMIT);
}

function replayHistorySyncPageSize(remaining: number): number {
  return Math.max(1, Math.min(HISTORY_SYNC_PAGE_SIZE, Math.floor(remaining)));
}

function replayHistorySyncRoundLimit(limit: number): number {
  return Math.max(1, Math.min(MAX_REPLAY_LIMIT / HISTORY_SYNC_PAGE_SIZE, Math.ceil(limit / HISTORY_SYNC_PAGE_SIZE) + 1));
}

function replayHistoryProgress(messages: NormalizedMessage[]): { count: number; oldestMs?: number | undefined; oldestId?: string | undefined } {
  let oldest: NormalizedMessage | undefined;
  for (const message of messages) {
    if (!oldest || message.timestamp.getTime() < oldest.timestamp.getTime()) {
      oldest = message;
    }
  }
  return {
    count: messages.length,
    ...(oldest ? { oldestMs: oldest.timestamp.getTime(), oldestId: oldest.id } : {})
  };
}

function replayHistoryProgressed(
  previous: ReturnType<typeof replayHistoryProgress>,
  next: ReturnType<typeof replayHistoryProgress>
): boolean {
  if (next.count > previous.count) {
    return true;
  }
  if (previous.oldestMs === undefined) {
    return next.oldestMs !== undefined;
  }
  if (next.oldestMs === undefined) {
    return false;
  }
  return next.oldestMs < previous.oldestMs ||
    (next.oldestMs === previous.oldestMs && next.oldestId !== previous.oldestId);
}

function clampPositiveInt(value: number | undefined, fallback: number, max: number): number {
  return Number.isInteger(value) && value !== undefined && value > 0
    ? Math.min(value, max)
    : fallback;
}

function archiveStateActivityKey(sourceWaMsgId: string): string {
  return /^[A-Za-z0-9_-]{1,160}$/u.test(sourceWaMsgId)
    ? `state:${sourceWaMsgId}`
    : `state:${createHash('sha256').update(sourceWaMsgId).digest('hex').slice(0, 32)}`;
}

function uniqueStrings(values: unknown[]): string[] {
  return [...new Set(values.flatMap((value) => {
    if (typeof value !== 'string') {
      return [];
    }
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }))];
}

function orderedIntersection(values: string[], selectedValues: string[]): string[] {
  const selected = new Set(selectedValues);
  return uniqueStrings(values.filter((value) => selected.has(value)));
}

function hashBody(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

function skipped(
  message: NormalizedMessage,
  reason: ChatArchiveSkipReason
): Extract<ChatArchiveWriteResult, { archived: false }> {
  return {
    archived: false,
    reason,
    chatId: message.chatId
  };
}
