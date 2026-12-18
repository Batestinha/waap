export type ChatArchiveExportFormat = 'html' | 'txt' | 'json' | 'pdf';
export type ChatArchiveExportOverflowStrategy = 'reject' | 'truncate_oldest' | 'truncate_newest';
export type ChatArchiveExportCompleteness = 'complete' | 'partial';

const SYSTEM_MESSAGE_TYPES = new Set([
  'call_log',
  'ciphertext',
  'debug',
  'gp2',
  'keep_in_chat',
  'keep_in_chat_message',
  'message_history_bundle',
  'multi_device_sync',
  'notification',
  'pin_in_chat',
  'pin_in_chat_message',
  'protocol',
  'protocol_message',
  'revoked',
  'sender_key_distribution',
  'sender_key_distribution_message',
  'system'
]);

export function isGroupHistorySystemMessageType(messageType: string): boolean {
  const normalizedType = messageType.trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toLowerCase();
  return normalizedType.endsWith('_notification') || SYSTEM_MESSAGE_TYPES.has(normalizedType);
}

export interface ChatArchiveExportMessageRange {
  firstMessageAt: Date;
  lastMessageAt: Date;
}

export interface ChatArchiveExportCoverage {
  completeness: ChatArchiveExportCompleteness;
  totalMessageCount: number;
  includedMessageCount: number;
  omittedMessageCount: number;
  includedRange: ChatArchiveExportMessageRange | null;
  omittedRange: ChatArchiveExportMessageRange | null;
  overflowStrategy: Exclude<ChatArchiveExportOverflowStrategy, 'reject'> | null;
}

export interface ChatArchiveExportDocument {
  /** Group navigation link; opening it still requires archive authorization. */
  archiveUrl?: string | undefined;
  filename: string;
  mimeType: string;
  buffer: Buffer;
  messageCount: number;
  messageTypeCounts?: Record<string, number> | undefined;
  placeholderMessageTypeCounts?: Record<string, number> | undefined;
  chatTitle: string;
  format: ChatArchiveExportFormat;
  /** Oldest included message other than system messages and diagnostic placeholders. */
  oldestSendableMessageAt?: Date | null | undefined;
  /** Present on documents produced by ChatArchiveExportService. Optional for legacy adapters. */
  coverage?: ChatArchiveExportCoverage | undefined;
  /** @deprecated Retained for document sets returned by legacy exporters. */
  part?: ChatArchiveExportDocumentPart | undefined;
}

export interface ChatArchiveExportDocumentPart {
  partNumber: number;
  partCount: number;
  firstMessageAt: Date | null;
  lastMessageAt: Date | null;
}

export interface ChatArchiveExportDocumentSet {
  format: ChatArchiveExportFormat;
  documents: ChatArchiveExportDocument[];
  messageCount: number;
  messageTypeCounts?: Record<string, number> | undefined;
  placeholderMessageTypeCounts?: Record<string, number> | undefined;
  chatTitle: string;
  coverage?: ChatArchiveExportCoverage | undefined;
  generatedAt?: Date | undefined;
  timelineEntryCount?: number | undefined;
}

export interface ChatArchiveExportSummary {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  messageCount: number;
  chatTitle: string;
  format: ChatArchiveExportFormat;
  coverage?: ChatArchiveExportCoverage | undefined;
}

export interface ChatArchiveExportTooLargeDetails extends ChatArchiveExportSummary {
  maxBytes: number;
}

const tooLargeBrand = Symbol.for('@waaps/plugin-sdk/archive-export-too-large');

export class ChatArchiveExportTooLargeError extends Error {
  readonly [tooLargeBrand] = true;
  readonly code = 'archive_export_too_large' as const;
  readonly statusCode = 413 as const;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly maxBytes: number;
  readonly messageCount: number;
  readonly chatTitle: string;
  readonly format: ChatArchiveExportFormat;
  readonly coverage: ChatArchiveExportCoverage | undefined;

  constructor(details: ChatArchiveExportTooLargeDetails) {
    super(
      `Archive export ${details.filename} is ${details.sizeBytes} bytes and exceeds the ${details.maxBytes}-byte limit.`
    );
    this.name = 'ChatArchiveExportTooLargeError';
    this.filename = details.filename;
    this.mimeType = details.mimeType;
    this.sizeBytes = details.sizeBytes;
    this.maxBytes = details.maxBytes;
    this.messageCount = details.messageCount;
    this.chatTitle = details.chatTitle;
    this.format = details.format;
    this.coverage = details.coverage;
  }
}

export function isChatArchiveExportTooLargeError(error: unknown): error is ChatArchiveExportTooLargeError {
  return error instanceof ChatArchiveExportTooLargeError ||
    (typeof error === 'object' && error !== null && Reflect.get(error, tooLargeBrand) === true);
}


export interface PluginChatArchiveExportInput {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  actorWid: string;
  chatId: string;
  format: ChatArchiveExportFormat;
  since?: Date | undefined;
  until?: Date | undefined;
  /** @deprecated Runtime plugin exports always enforce archive authorization. */
  skipAuthorization?: boolean | undefined;
  maxBytes?: number | undefined;
  overflowStrategy?: ChatArchiveExportOverflowStrategy | undefined;
}

/**
 * Core API 0.3.72: how many archived messages one native WhatsApp history share could carry for a member who joined
 * at `until`. waap counts with the rules the share uses when it reads the archive: plain text and retained files from
 * the share's window, but no deleted or edited messages, no polls, events, locations or contacts, and photos, videos
 * and voice messages only where the archive recorded that they were not view-once.
 */
export interface ChatArchiveNativeHistoryCount {
  /** Messages a share could carry, at most `limit`. */
  messageCount: number;
  /** The most messages one share carries. */
  limit: number;
  /** More messages qualify than one share carries. */
  overLimit: boolean;
  /** Start of the share's window: 14 days before `until`. */
  since: Date;
  until: Date;
}

export interface PluginNativeHistoryCountInput {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  chatId: string;
  /** When the member joined. Default: now. */
  until?: Date | undefined;
}

/**
 * Archived sticker messages a plugin may read for a chat in one of its scopes.
 * The host returns only stored, unredacted, unexpired, user-visible stickers
 * and verifies that the chat belongs to the requested plugin scope.
 */
export interface PluginArchivedSticker {
  /** Archive media id; pass it to `stage`. Results are ordered by this id. */
  mediaId: string;
  /** Serialized WhatsApp message id of the archived sticker message. */
  messageId: string;
  chatId: string;
  timestamp: Date;
  fromMe: boolean;
  mimeType: string;
  sizeBytes?: number | undefined;
  sha256?: string | undefined;
}

export interface PluginArchivedStickerListInput {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  chatId: string;
  /** Return stickers whose mediaId sorts after this one. */
  afterMediaId?: string | undefined;
  /** 1–200, default 100. */
  limit?: number | undefined;
}

export interface PluginArchivedStickerStageInput {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  chatId: string;
  mediaId: string;
  maxBytes?: number | undefined;
}

export interface PluginArchivedStickers {
  list(input: PluginArchivedStickerListInput): Promise<PluginArchivedSticker[]>;
  /** Copies one archived sticker into the plugin media store, like `stageMessage` does for live media. */
  stage(input: PluginArchivedStickerStageInput): Promise<import('./media-store').StagePluginMediaResult>;
}
